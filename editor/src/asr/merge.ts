import type { Word } from "../core/captions";

/**
 * Stitches per-window ASR words (times relative to each window's `offset`) into one source-time list.
 * Windows overlap by `overlap` seconds; inside an overlap the boundary is its midpoint
 * (next.offset + overlap/2): the earlier window owns words starting before it, the later one the rest.
 */
export function mergeWindows(windows: { offset: number; words: Word[] }[], overlap = 1): Word[] {
  const out: Word[] = [];
  windows.forEach((win, i) => {
    const lo = i > 0 ? win.offset + overlap / 2 : -Infinity;
    const hi = i < windows.length - 1 ? windows[i + 1].offset + overlap / 2 : Infinity;
    for (const w of win.words) {
      const text = w.text.trim();
      const start = w.start + win.offset;
      if (!text || start < lo || start >= hi) continue;
      out.push({ text, start, end: w.end + win.offset });
    }
  });
  return out.sort((a, b) => a.start - b.start);
}

export const WINDOW_SEC = 30;
export const OVERLAP_SEC = 1;

/** Start offsets of the 30 s windows (1 s overlap) needed to cover `duration` seconds; always at least one. */
export function windowOffsets(duration: number, windowSec = WINDOW_SEC, overlap = OVERLAP_SEC): number[] {
  const step = windowSec - overlap;
  const out = [0];
  // A further window is only worth running if it adds audio beyond the previous window's end.
  for (let o = step; o + overlap < duration; o += step) out.push(o);
  return out;
}

/** True when the window's RMS level is below `thresholdDb` dBFS (or it is empty): not worth sending to Whisper, which hallucinates on silence. */
export function isSilentWindow(pcm: Float32Array, thresholdDb = -50): boolean {
  if (pcm.length === 0) return true;
  let sum = 0;
  for (const v of pcm) sum += v * v;
  const rms = Math.sqrt(sum / pcm.length);
  return rms === 0 || 20 * Math.log10(rms) < thresholdDb;
}
