import type { Range } from "./types";

const DB_FLOOR = -100;
const MAX_THRESHOLD_DB = -20;

/** RMS loudness in dBFS for each consecutive window (default 10 ms), floored at -100. */
export function rmsWindows(samples: Float32Array, sampleRate: number, windowMs = 10): Float32Array {
  const size = Math.max(1, Math.round((sampleRate * windowMs) / 1000));
  const count = Math.ceil(samples.length / size);
  const out = new Float32Array(count);
  for (let w = 0; w < count; w++) {
    const from = w * size;
    const to = Math.min(samples.length, from + size);
    let sum = 0;
    for (let i = from; i < to; i++) sum += samples[i] * samples[i];
    const rms = Math.sqrt(sum / (to - from));
    out[w] = rms > 0 ? Math.max(DB_FLOOR, 20 * Math.log10(rms)) : DB_FLOOR;
  }
  return out;
}

/** The 10th-percentile loudness, used as the estimated noise floor. */
export function noiseFloorDb(db: Float32Array): number {
  if (db.length === 0) return DB_FLOOR;
  const sorted = Float32Array.from(db).sort();
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.1))];
}

/** One analysis' loudness with its noise floor computed once (sorting every window is the slow part). */
export type SilenceAnalysis = { db: Float32Array; windowSec: number; floorDb: number };

export function silenceAnalysis(db: Float32Array, windowSec: number): SilenceAnalysis {
  return { db, windowSec, floorDb: noiseFloorDb(db) };
}

/**
 * Runs of windows quieter than the adaptive threshold lasting at least `minPause` seconds.
 * Pass `floorDb` (from silenceAnalysis) to skip re-computing the noise floor.
 */
export function detectSilences(
  db: Float32Array,
  windowSec: number,
  opts: { minPause: number; sensitivity?: number; floorDb?: number },
): Range[] {
  if (db.length === 0) return [];
  const sensitivity = opts.sensitivity ?? 0.5;
  const floor = opts.floorDb ?? noiseFloorDb(db);
  const threshold = Math.min(floor + 6 + sensitivity * 18, MAX_THRESHOLD_DB);
  const ranges: Range[] = [];
  let runStart = -1;
  const close = (endIdx: number) => {
    if (runStart < 0) return;
    const start = runStart * windowSec;
    const end = endIdx * windowSec;
    if (end - start >= opts.minPause - 1e-9) ranges.push({ start, end });
    runStart = -1;
  };
  for (let i = 0; i < db.length; i++) {
    if (db[i] < threshold) {
      if (runStart < 0) runStart = i;
    } else close(i);
  }
  close(db.length);
  return ranges;
}
