// The windowed transcription loop, without the model or the file: unit-testable.
import type { Word } from "../core/captions";
import type { Range } from "../core/types";
import { readPcmCache } from "../media/audioCache";
import { isSilentWindow, mergeWindows, OVERLAP_SEC, WINDOW_SEC, windowOffsets } from "./merge";
import { WEBGPU_LOAD_ERROR } from "./protocol";

/** Mono 16 kHz PCM of [start, end) source seconds. */
export type ReadWindow = (start: number, end: number) => Promise<Float32Array>;
/** Words (times relative to the window) for one window's PCM. */
export type Recognise = (pcm: Float32Array, win: { index: number; offset: number }) => Promise<Word[]>;

/** Errors that end the whole run instead of skipping a window: a cancel, and WebGPU (retried on wasm). */
const fatal = (err: unknown) => {
  const name = (err as { name?: unknown } | null)?.name;
  return name === "AbortError" || name === WEBGPU_LOAD_ERROR;
};

/**
 * Runs the model over the timeline in 30 s windows (1 s overlap). A window that can't be read or
 * transcribed is skipped: its words are lost, and the time it owned (up to the overlap midpoints) is
 * returned in `skipped`, neighbouring ranges merged. Aborts and WebGPU failures still reject, and so does
 * a run where windows failed and none with sound succeeded (nothing was transcribed: the job fails and
 * can be retried, rather than "succeeding" with no captions).
 */
export async function transcribeWindows(
  duration: number,
  read: ReadWindow,
  recognise: Recognise,
  onProgress?: (value: number) => void,
): Promise<{ words: Word[]; skipped: Range[] }> {
  const offsets = windowOffsets(duration);
  const windows: { offset: number; words: Word[] }[] = [];
  const skipped: Range[] = [];
  let succeeded = 0;
  let lastError: unknown = null;
  onProgress?.(0);
  for (let i = 0; i < offsets.length; i++) {
    const offset = offsets[i];
    let words: Word[] = [];
    try {
      const pcm = await read(offset, Math.min(offset + WINDOW_SEC, duration));
      if (!isSilentWindow(pcm)) {
        words = await recognise(pcm, { index: i, offset });
        succeeded++;
      }
    } catch (err) {
      if (fatal(err)) throw err;
      lastError = err;
      console.warn(`[asr] skipped the window at ${offset} s:`, err);
      const start = i > 0 ? offset + OVERLAP_SEC / 2 : 0;
      const end = i < offsets.length - 1 ? offsets[i + 1] + OVERLAP_SEC / 2 : duration;
      const last = skipped[skipped.length - 1];
      if (last && last.end >= start) last.end = end;
      else skipped.push({ start, end: Math.max(start, end) });
    }
    // An empty entry keeps the neighbours' overlap boundaries where they were.
    windows.push({ offset, words });
    onProgress?.((i + 1) / offsets.length);
  }
  if (lastError !== null && succeeded === 0) throw lastError;
  return { words: mergeWindows(windows, OVERLAP_SEC), skipped };
}

/**
 * Reads windows from the job's audio cache when there is one; only without it does it fall back to
 * `decode` (decoding the video again). `stats` counts which source each window came from.
 */
export function windowReader(cache: Blob | null, decode: ReadWindow) {
  const stats = { cached: 0, decoded: 0 };
  const read: ReadWindow = async (start, end) => {
    if (cache) {
      const pcm = await readPcmCache(cache, start, end);
      if (!pcm) throw new Error("The audio cache is unreadable.");
      stats.cached++;
      return pcm;
    }
    stats.decoded++;
    return decode(start, end);
  };
  return { read, stats };
}
