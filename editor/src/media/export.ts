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
import { captionAt, linesForOutput, type CaptionLine } from "../core/captions";
import { keptRanges, type Cut } from "../core/cuts";
import type { CaptionStyle } from "../core/queue";
import type { Range } from "../core/types";
import { loadCaptionFont } from "../ui/captionFont";
import { drawCaption } from "../ui/drawCaption";
import { openInput, readPlanes, throttle, type Progress } from "./analyze";
import { RangeAudio } from "./stream";
import { removeTemp, tempHandle } from "./tempFiles";

export type ExportOpts = { cuts: Cut[]; duration: number; lines: CaptionLine[]; style: CaptionStyle; mode: Mode };
/**
 * file: a file the user picked (full mode). opfs: a temp file in the origin-private file system, so the
 * output streams to disk, not memory (light mode; read back with tempFile()). buffer: built in memory,
 * only where OPFS is missing.
 */
export type ExportTarget = { kind: "file"; handle: FileSystemFileHandle } | { kind: "opfs"; name: string } | { kind: "buffer" };

const FADE_SEC = 0.01;
/** How far (output seconds) audio may run ahead of video, so the muxer never buffers much. */
const AUDIO_LEAD_SEC = 2;
const EPS = 1e-6;

export const NOTHING_TO_EXPORT = "Nothing left to export — every part is cut.";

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

type SyncAccessHandle = {
  write(data: Uint8Array, opts: { at: number }): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
};

/**
 * Streams the output into an OPFS temp file through a sync access handle (workers only; supported by
 * Chrome, Safari and Firefox), so memory stays flat however long the export. Cancel/failure removes it.
 */
class OpfsSink {
  readonly writable: WritableStream<StreamTargetChunk>;
  private open = true;

  private constructor(
    private readonly name: string,
    private readonly access: SyncAccessHandle,
  ) {
    this.writable = new WritableStream<StreamTargetChunk>({
      write: async (chunk) => {
        // Older Safari returned promises from these methods; awaiting a number is harmless.
        const n = await this.access.write(chunk.data, { at: chunk.position });
        if (n !== chunk.data.byteLength) throw new Error("Couldn't write the video to this device's storage (is it full?).");
      },
      close: async () => {
        await this.access.flush();
        await this.close();
      },
      abort: () => this.discard(),
    });
  }

  static async open(name: string): Promise<OpfsSink> {
    const handle = (await tempHandle(name)) as FileSystemFileHandle & { createSyncAccessHandle(): Promise<SyncAccessHandle> };
    const access = await handle.createSyncAccessHandle();
    await access.truncate(0);
    return new OpfsSink(name, access);
  }

  private async close() {
    if (!this.open) return;
    this.open = false;
    await this.access.close();
  }

  async discard() {
    await this.close().catch(() => {});
    await removeTemp(this.name);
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
  const kept = keptRanges(opts.cuts, opts.duration);
  const total = kept.reduce((s, r) => s + r.end - r.start, 0);
  if (total <= EPS) throw new Error(NOTHING_TO_EXPORT);

  const stop = new AbortController(); // stops both loops on cancel or on the first failure
  const onAbort = () => stop.abort();
  signal?.addEventListener("abort", onAbort);

  const input = openInput(file);
  let fileSink: FileSink | null = null;
  let opfsSink: OpfsSink | null = null;
  let output: Output | null = null;
  // The lines that are on screen somewhere in the output (the rest lie wholly inside cuts).
  const captions = linesForOutput(opts.lines, opts.cuts, opts.duration).map((c) => c.line);
  try {
    // Worker contexts don't see the page's fonts: load the caption font here, before the first frame.
    if (captions.length) await loadCaptionFont();
    const videoTrack = await input.getPrimaryVideoTrack();
    if (!videoTrack) throw new Error("The file has no video track.");
    if (!(await videoTrack.canDecode())) throw new Error(`This browser cannot decode the video (${videoTrack.codec}).`);
    let audioTrack = await input.getPrimaryAudioTrack();
    if (audioTrack && !(await audioTrack.canDecode())) audioTrack = null;

    const w = Math.max(2, videoTrack.displayWidth & ~1);
    const h = Math.max(2, videoTrack.displayHeight & ~1);
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("No 2D canvas context.");

    if (target.kind === "file") fileSink = new FileSink(await target.handle.createWritable());
    if (target.kind === "opfs") {
      // Falls back to memory only when OPFS can't be opened here (e.g. some private browsing modes).
      opfsSink = await OpfsSink.open(target.name).catch((err: unknown) => (console.warn("OPFS unavailable; exporting to memory", err), null));
    }
    const sink = fileSink ?? opfsSink;
    const bufferTarget = sink ? null : new BufferTarget();
    output = new Output({
      format: mode.container === "mp4" ? new Mp4OutputFormat() : new WebMOutputFormat(),
      target: bufferTarget ?? new StreamTarget(sink!.writable, { chunked: true }),
    });
    const videoSource = new CanvasSource(canvas, { codec: mode.videoCodec, quality: QUALITY_HIGH });
    output.addVideoTrack(videoSource);
    const audioSource = audioTrack ? new AudioSampleSource({ codec: mode.audioCodec, quality: QUALITY_HIGH }) : null;
    if (audioSource) output.addAudioTrack(audioSource);
    await output.start();

    const report = throttle(onProgress);
    const pacer = new Pacer();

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
          // Same rule as the preview: the line at this frame's source time.
          drawCaption(ctx, w, h, captionAt(captions, fs), opts.style, fs);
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
    if (opfsSink) await opfsSink.discard();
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
  let offset = 0; // output seconds at the end of the current range

  const emit = async (planes: Float32Array[]) => {
    const n = planes[0]?.length ?? 0;
    if (n === 0) return;
    await pacer.until(written / rate - AUDIO_LEAD_SEC);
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

  for (let ri = 0; ri < kept.length; ri++) {
    const r = kept[ri];
    offset += r.end - r.start;
    const startFrames = written;
    // Created on the first sample, once the decoded sample rate is known.
    let range: RangeAudio | null = null;
    const makeRange = () =>
      new RangeAudio(Math.round(offset * rate) - startFrames, Math.round(FADE_SEC * rate), ri > 0, ri < kept.length - 1);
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
        range ??= makeRange();
        let planes = readPlanes(sample);
        const lead = Math.round((expected - sample.timestamp) * rate);
        if (lead > 1) planes = planes.map((p) => p.subarray(Math.min(lead, p.length)));
        else if (lead < -1) for (const piece of range.push(planes.map(() => new Float32Array(-lead)))) await emit(piece);
        expected = Math.max(expected, sample.timestamp + sample.duration);
        for (const piece of range.push(planes)) await emit(piece);
      } finally {
        sample.close();
      }
    }
    signal.throwIfAborted();
    range ??= makeRange();
    await emit(range.finish(channels));
  }
}
