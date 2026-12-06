import {
  AudioSample,
  AudioSampleSink,
  AudioSampleSource,
  BufferTarget,
  CanvasSink,
  CanvasSource,
  Mp4OutputFormat,
  Output,
  QUALITY_HIGH,
  StreamTarget,
  WebMOutputFormat,
  type StreamTargetChunk,
} from "mediabunny";
import type { Mode } from "../core/capabilities";
import { linesForOutput, type CaptionLine } from "../core/captions";
import { keptRanges, type Cut } from "../core/cuts";
import type { CaptionStyle } from "../core/queue";
import type { Range } from "../core/types";
import { drawCaption } from "../ui/drawCaption";
import { openInput, readPlanes, throttle, type Progress } from "./analyze";
import { fadeEdges } from "./stream";

export type ExportOpts = { cuts: Cut[]; duration: number; lines: CaptionLine[]; style: CaptionStyle; mode: Mode };
export type ExportTarget = { kind: "file"; handle: FileSystemFileHandle } | { kind: "buffer" };

const FADE_SEC = 0.01;
/** How far (output seconds) audio may run ahead of video, so the muxer never buffers much. */
const AUDIO_LEAD_SEC = 2;
const EPS = 1e-6;

export const abortError = () => new DOMException("The export was cancelled.", "AbortError");

/**
 * Wraps a FileSystemWritableFileStream so that cancelling aborts it (discarding the partial file)
 * instead of letting Mediabunny close — and thereby commit — it.
 */
class FileSink {
  aborted = false;
  readonly writable: WritableStream<StreamTargetChunk>;
  private readonly writer: WritableStreamDefaultWriter;

  constructor(fs: FileSystemWritableFileStream) {
    this.writer = fs.getWriter();
    this.writable = new WritableStream<StreamTargetChunk>({
      write: (chunk) => this.writer.write(chunk),
      close: () => (this.aborted ? this.abort() : this.writer.close()),
      abort: () => this.abort(),
    });
  }

  async abort() {
    this.aborted = true;
    await this.writer.abort().catch(() => {});
  }
}

/** Lets the audio loop wait until video has reached a given output time. */
class Pacer {
  private videoT = 0;
  private waiters: { t: number; resolve: () => void }[] = [];

  set(t: number) {
    this.videoT = t;
    this.waiters = this.waiters.filter((w) => (w.t <= t ? (w.resolve(), false) : true));
  }

  until(t: number): Promise<void> {
    return t <= this.videoT ? Promise.resolve() : new Promise((resolve) => this.waiters.push({ t, resolve }));
  }
}

/** Renders the kept ranges (with captions burned in) into a new file in `opts.mode`'s container/codecs. */
export async function exportVideo(
  file: Blob,
  opts: ExportOpts,
  target: ExportTarget,
  onProgress?: Progress,
  signal?: AbortSignal,
): Promise<Blob | void> {
  const { mode } = opts;
  if (mode.kind === "unsupported") throw new Error(mode.reason ?? "This browser cannot export video.");
  if (signal?.aborted) throw abortError();

  const stop = new AbortController(); // stops both loops on cancel or on the first failure
  const onAbort = () => stop.abort();
  signal?.addEventListener("abort", onAbort);

  const input = openInput(file);
  let fileSink: FileSink | null = null;
  let output: Output | null = null;
  try {
    const videoTrack = await input.getPrimaryVideoTrack();
    if (!videoTrack) throw new Error("The file has no video track.");
    if (!(await videoTrack.canDecode())) throw new Error(`This browser cannot decode the video (${videoTrack.codec}).`);
    let audioTrack = await input.getPrimaryAudioTrack();
    if (audioTrack && !(await audioTrack.canDecode())) audioTrack = null;

    const kept = keptRanges(opts.cuts, opts.duration);
    const total = kept.reduce((s, r) => s + r.end - r.start, 0);
    const w = Math.max(2, videoTrack.displayWidth & ~1);
    const h = Math.max(2, videoTrack.displayHeight & ~1);
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("No 2D canvas context.");

    const bufferTarget = target.kind === "buffer" ? new BufferTarget() : null;
    if (target.kind === "file") fileSink = new FileSink(await target.handle.createWritable());
    output = new Output({
      format: mode.container === "mp4" ? new Mp4OutputFormat() : new WebMOutputFormat(),
      target: bufferTarget ?? new StreamTarget(fileSink!.writable, { chunked: true }),
    });
    const videoSource = new CanvasSource(canvas, { codec: mode.videoCodec, quality: QUALITY_HIGH });
    output.addVideoTrack(videoSource);
    const audioSource = audioTrack ? new AudioSampleSource({ codec: mode.audioCodec, quality: QUALITY_HIGH }) : null;
    if (audioSource) output.addAudioTrack(audioSource);
    await output.start();

    const report = throttle(onProgress);
    const pacer = new Pacer();
    const captions = linesForOutput(opts.lines, opts.cuts, opts.duration).sort((a, b) => a.start - b.start);
    let capIdx = 0; // frames arrive in output-time order, so a cursor suffices
    const captionAt = (outT: number) => {
      while (capIdx < captions.length && captions[capIdx].end - EPS <= outT) capIdx++;
      const c = captions[capIdx];
      return c && c.start <= outT + EPS ? c.line : null;
    };

    const videoLoop = async () => {
      const sink = new CanvasSink(videoTrack, { width: w, height: h, fit: "fill", poolSize: 2 });
      let offset = 0;
      for (const r of kept) {
        for await (const frame of sink.canvases(r.start, r.end)) {
          stop.signal.throwIfAborted();
          const fs = Math.max(frame.timestamp, r.start);
          const fe = Math.min(frame.timestamp + frame.duration, r.end);
          if (fe - fs <= EPS) continue;
          const outT = offset + fs - r.start;
          ctx.drawImage(frame.canvas, 0, 0, w, h);
          drawCaption(ctx, w, h, captionAt(outT), opts.style, fs);
          await videoSource.add(outT, fe - fs);
          pacer.set(outT + (fe - fs));
          if (total > 0) report(Math.min(0.999, (outT + fe - fs) / total));
        }
        offset += r.end - r.start;
        pacer.set(offset);
      }
      pacer.set(Infinity);
    };

    const audioLoop = async () => {
      if (!audioTrack || !audioSource) return;
      await exportAudio(new AudioSampleSink(audioTrack), audioTrack.sampleRate, audioTrack.numberOfChannels, kept, audioSource, pacer, stop.signal);
    };

    const results = await Promise.allSettled([
      videoLoop().catch((e) => {
        stop.abort();
        pacer.set(Infinity);
        throw e;
      }),
      audioLoop().catch((e) => {
        stop.abort();
        throw e;
      }),
    ]);
    if (signal?.aborted) throw abortError();
    const failed = results.find((r) => r.status === "rejected");
    if (failed) throw (failed as PromiseRejectedResult).reason;

    await output.finalize();
    report(1);
    if (bufferTarget) return new Blob([bufferTarget.buffer!], { type: output.format.mimeType });
  } catch (e) {
    if (fileSink) await fileSink.abort();
    await output?.cancel().catch(() => {});
    if (target.kind === "file") await removeIfEmpty(target.handle);
    throw signal?.aborted ? abortError() : e;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    input.dispose();
  }
}

/** After an aborted write, Chrome leaves the (empty) file the picker created; remove it if it is empty. */
async function removeIfEmpty(handle: FileSystemFileHandle) {
  try {
    const f = await handle.getFile();
    const removable = handle as FileSystemFileHandle & { remove?: () => Promise<void> };
    if (f.size === 0 && removable.remove) await removable.remove();
  } catch {
    // Best effort only.
  }
}

/**
 * Writes the audio of each kept range back to back with contiguous output timestamps. Each range is
 * trimmed/padded to exactly its length in frames (so A/V stays in sync), with a 10 ms linear fade at joins.
 */
async function exportAudio(
  sink: AudioSampleSink,
  trackRate: number,
  trackChannels: number,
  kept: Range[],
  source: AudioSampleSource,
  pacer: Pacer,
  signal: AbortSignal,
) {
  let rate = trackRate;
  let channels = trackChannels;
  let rateKnown = false;
  let written = 0; // output frames written so far
  let offset = 0; // output seconds at the start of the current range

  const emit = async (planes: Float32Array[]) => {
    const n = planes[0]?.length ?? 0;
    if (n === 0) return;
    const data = new Float32Array(n * planes.length);
    planes.forEach((p, c) => data.set(p, c * n));
    const sample = new AudioSample({ data, format: "f32-planar", numberOfChannels: planes.length, sampleRate: rate, timestamp: written / rate });
    try {
      await source.add(sample);
    } finally {
      sample.close();
    }
    written += n;
  };
  const zeros = (n: number) => Array.from({ length: Math.max(1, channels) }, () => new Float32Array(Math.max(0, n)));
  const concat = (a: Float32Array[], b: Float32Array[]) =>
    a.map((p, c) => {
      const out = new Float32Array(p.length + b[c].length);
      out.set(p);
      out.set(b[c], p.length);
      return out;
    });

  for (let ri = 0; ri < kept.length; ri++) {
    const r = kept[ri];
    const fadeIn = ri > 0;
    const fadeOut = ri < kept.length - 1;
    let held: Float32Array[] | null = null; // the latest piece, held back so the range's end can be faded
    let first = true;
    let expected = r.start;
    for await (const sample of sink.samples(r.start, r.end)) {
      try {
        signal.throwIfAborted();
        if (!rateKnown) {
          // The decoded format can differ from the container's (e.g. HE-AAC); trust the first sample.
          rate = sample.sampleRate;
          channels = sample.numberOfChannels;
          rateKnown = true;
        }
        let planes = readPlanes(sample);
        const lead = Math.round((expected - sample.timestamp) * rate);
        if (lead > 1) planes = planes.map((p) => p.subarray(Math.min(lead, p.length)));
        else if (lead < -1) planes = concat(zeros(-lead), planes);
        // `planes` now starts at `expected` (front trimmed or padded).
        const keep = Math.round((r.end - expected) * rate);
        if (keep < planes[0].length) planes = planes.map((p) => p.subarray(0, Math.max(0, keep)));
        expected = Math.max(expected, sample.timestamp + sample.duration);
        if (!planes[0].length) continue;
        planes = planes.map((p) => Float32Array.from(p));
        if (first && fadeIn) fadeEdges(planes, Math.round(FADE_SEC * rate), true, false);
        first = false;
        if (held) {
          await pacer.until(written / rate - AUDIO_LEAD_SEC);
          await emit(held);
        }
        held = planes;
      } finally {
        sample.close();
      }
    }
    signal.throwIfAborted();
    // Make the range exactly its length in frames, then fade its end.
    offset += r.end - r.start;
    const need = Math.round(offset * rate) - written;
    let last: Float32Array[] = held ?? zeros(0);
    if (last[0].length > need) last = last.map((p) => p.subarray(0, Math.max(0, need)));
    if (fadeOut) fadeEdges(last, Math.round(FADE_SEC * rate), false, true);
    if (last[0].length < need) last = concat(last, zeros(need - last[0].length));
    await pacer.until(written / rate - AUDIO_LEAD_SEC);
    await emit(last);
  }
}
