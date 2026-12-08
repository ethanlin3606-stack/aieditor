import { ALL_FORMATS, AudioSampleSink, BlobSource, Input, type AudioSample, type InputAudioTrack } from "mediabunny";
import { PcmCacheWriter } from "./audioCache";
import { downmix, LinearResampler, loudnessSummary, StreamWindower } from "./stream";

export const ANALYSIS_RATE = 16000;
const WINDOW_MS = 10;
const LOUDNESS_BUCKETS = 2000;

export type Analysis = {
  duration: number;
  hasAudio: boolean;
  /** dBFS per 10 ms window of the 16 kHz mono mix. */
  db: Float32Array;
  windowSec: number;
  /** ≤2000 buckets, max dB per bucket (for drawing the waveform). */
  loudness: number[];
};

export type Progress = (p: number) => void;

export function openInput(file: Blob): Input {
  return new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
}

/** Copies an AudioSample out as one Float32Array per channel. */
export function readPlanes(sample: AudioSample): Float32Array[] {
  const planes: Float32Array[] = [];
  for (let c = 0; c < sample.numberOfChannels; c++) {
    const plane = new Float32Array(sample.numberOfFrames);
    sample.copyTo(plane, { planeIndex: c, format: "f32-planar" });
    planes.push(plane);
  }
  return planes;
}

/** Reports progress at most every 0.5 %, plus the final 1. */
export function throttle(onProgress: Progress | undefined): Progress {
  let last = -1;
  return (p) => {
    if (!onProgress) return;
    const v = Math.min(1, Math.max(0, p));
    if (v === 1 || v - last >= 0.005) {
      last = v;
      onProgress(v);
    }
  };
}

async function decodableAudio(input: Input): Promise<InputAudioTrack | null> {
  const track = await input.getPrimaryAudioTrack();
  if (!track) return null;
  if (!(await track.canDecode())) throw new Error(`This browser cannot decode the audio (${track.codec ?? "unknown codec"}).`);
  return track;
}

/**
 * Streams the audio between `start` and `end` (source seconds) as mono 16 kHz chunks, in order.
 * Frames before `start` are dropped and gaps between samples are filled with silence, so chunk
 * k of the stream sits exactly at `start + offset / 16000`. Memory: one decoded sample at a time.
 */
async function streamMono16k(
  track: InputAudioTrack,
  start: number,
  end: number | undefined,
  onChunk: (mono16k: Float32Array, srcT: number) => void,
  signal?: AbortSignal,
): Promise<void> {
  let resampler: LinearResampler | null = null;
  let expected = start; // source time of the next frame we want
  for await (const sample of new AudioSampleSink(track).samples(start, end)) {
    try {
      signal?.throwIfAborted();
      const rate = sample.sampleRate;
      resampler ??= new LinearResampler(rate, ANALYSIS_RATE);
      let mono = downmix(readPlanes(sample));
      // Ignore ±1-frame timestamp jitter; drop overlap, fill real gaps with silence.
      const lead = Math.round((expected - sample.timestamp) * rate);
      if (lead > 1) mono = mono.subarray(Math.min(lead, mono.length));
      else if (lead < -1) onChunk(resampler.push(new Float32Array(-lead)), expected);
      if (end !== undefined) {
        const keep = Math.round((end - Math.max(expected, sample.timestamp)) * rate);
        if (keep < mono.length) mono = mono.subarray(0, Math.max(0, keep));
      }
      if (mono.length) onChunk(resampler.push(mono), sample.timestamp + sample.duration);
      expected = Math.max(expected, sample.timestamp + sample.duration);
    } finally {
      sample.close();
    }
  }
}

/**
 * Loudness analysis of the whole file, streamed: memory stays O(windows). With `cacheName` (in a worker),
 * the same 16 kHz mono stream is written to that audio cache file as it goes (no extra decode); if the
 * cache can't be written, analysis carries on without it.
 */
export async function analyze(file: Blob, onProgress?: Progress, signal?: AbortSignal, cacheName?: string): Promise<Analysis> {
  const input = openInput(file);
  try {
    signal?.throwIfAborted();
    const duration = await input.computeDuration();
    const windowSec = WINDOW_MS / 1000;
    const track = await decodableAudio(input);
    if (!track) {
      onProgress?.(1);
      return { duration, hasAudio: false, db: new Float32Array(0), windowSec, loudness: [] };
    }
    const report = throttle(onProgress);
    const windower = new StreamWindower(ANALYSIS_RATE, WINDOW_MS);
    const cache = cacheName ? await PcmCacheWriter.open(cacheName) : null;
    try {
      await streamMono16k(
        track,
        0,
        undefined,
        (chunk, srcT) => {
          windower.push(chunk);
          cache?.push(chunk);
          if (duration > 0) report(srcT / duration);
        },
        signal,
      );
      await cache?.finish();
    } catch (err) {
      await cache?.abort();
      throw err;
    }
    const db = windower.finish();
    report(1);
    return { duration, hasAudio: true, db, windowSec, loudness: loudnessSummary(db, LOUDNESS_BUCKETS) };
  } finally {
    input.dispose();
  }
}

/** Mono 16 kHz PCM of [start, end) source seconds (exactly round((end-start)*16000) samples), for ASR. */
export async function pcm16k(file: Blob, start: number, end: number, signal?: AbortSignal): Promise<Float32Array> {
  const out = new Float32Array(Math.max(0, Math.round((end - start) * ANALYSIS_RATE)));
  const input = openInput(file);
  try {
    const track = await decodableAudio(input);
    if (!track || out.length === 0) return out;
    let pos = 0;
    await streamMono16k(
      track,
      start,
      end,
      (chunk) => {
        const n = Math.min(chunk.length, out.length - pos);
        if (n > 0) out.set(chunk.subarray(0, n), pos);
        pos += Math.max(0, n);
      },
      signal,
    );
    return out;
  } finally {
    input.dispose();
  }
}
