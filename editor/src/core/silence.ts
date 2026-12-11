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

/** Histogram resolution for the main-talker level: 0.1 dB bins from -100 to 0 dBFS. */
const BINS_PER_DB = 10;
const BIN_COUNT = -DB_FLOOR * BINS_PER_DB + 1;
const binOf = (v: number) => Math.min(BIN_COUNT - 1, Math.max(0, Math.floor((v - DB_FLOOR) * BINS_PER_DB + 1e-6)));

/**
 * One analysis' loudness with its noise floor and a loudness histogram computed once (sorting every
 * window is the slow part), so slider changes never sort or re-scan more than one pass.
 */
export type SilenceAnalysis = { db: Float32Array; windowSec: number; floorDb: number; hist: Uint32Array };

export function silenceAnalysis(db: Float32Array, windowSec: number): SilenceAnalysis {
  const hist = new Uint32Array(BIN_COUNT);
  for (let i = 0; i < db.length; i++) hist[binOf(db[i])]++;
  return { db, windowSec, floorDb: noiseFloorDb(db), hist };
}

/** The silence threshold: adaptive above the noise floor, never above -20 dBFS. */
export function silenceThresholdDb(floorDb: number, sensitivity = 0.5): number {
  return Math.min(floorDb + 6 + sensitivity * 18, MAX_THRESHOLD_DB);
}

const MAIN_PERCENTILE = 0.9;

/**
 * The main talker's speaking level: the 90th percentile (to 0.1 dB) of the windows at or above the
 * silence threshold. The main talker is closest to the mic, so the loudest. Null when nothing is above.
 */
export function mainLevelDb(a: SilenceAnalysis, thresholdDb: number): number | null {
  const from = binOf(thresholdDb);
  let total = 0;
  for (let b = from; b < BIN_COUNT; b++) total += a.hist[b];
  if (!total) return null;
  const rank = Math.floor(MAIN_PERCENTILE * (total - 1));
  let seen = 0;
  for (let b = from; b < BIN_COUNT; b++) {
    seen += a.hist[b];
    if (seen > rank) return DB_FLOOR + b / BINS_PER_DB;
  }
  return null;
}

/**
 * The levels one setting gives: sound starts at `silenceDb`; sound below `backgroundBelowDb` (the main
 * talker's level minus the "Background voices" setting) is background. `background` null is Off.
 */
export type Levels = { silenceDb: number; mainDb: number | null; backgroundBelowDb: number | null };

export function talkerLevels(a: SilenceAnalysis, sensitivity: number, background: number | null): Levels {
  const silenceDb = silenceThresholdDb(a.floorDb, sensitivity);
  const mainDb = mainLevelDb(a, silenceDb);
  const backgroundBelowDb = mainDb === null || background === null ? null : mainDb - background;
  return { silenceDb, mainDb, backgroundBelowDb };
}

/** A window (or word) loudness that is sound, but well below the main talker. */
export function isBackgroundDb(v: number, l: Levels): boolean {
  return l.backgroundBelowDb !== null && v >= l.silenceDb && v < l.backgroundBelowDb;
}

/**
 * Where cuts are proposed: runs of at least `minPause` that are silent or background voices only
 * (background counts as quiet). With `background` null (Off) these are the plain silences.
 */
export function quietRanges(
  a: SilenceAnalysis,
  s: { minPause: number; sensitivity: number; background: number | null },
): Range[] {
  const l = talkerLevels(a, s.sensitivity, s.background);
  return detectSilences(a.db, a.windowSec, { minPause: s.minPause, sensitivity: s.sensitivity, floorDb: a.floorDb, quietBelowDb: l.backgroundBelowDb });
}

/**
 * Stretches of background voices, for drawing: runs of windows below the background level (silence
 * between background syllables included), trimmed to their first and last background window, at least
 * `minLen` seconds long.
 */
export function backgroundRanges(a: SilenceAnalysis, l: Levels, minLen = 0.25): Range[] {
  const below = l.backgroundBelowDb;
  if (below === null) return [];
  const out: Range[] = [];
  let first = -1;
  let last = -1;
  const close = () => {
    if (first >= 0 && (last + 1 - first) * a.windowSec >= minLen - 1e-9) out.push({ start: first * a.windowSec, end: (last + 1) * a.windowSec });
    first = last = -1;
  };
  for (let i = 0; i < a.db.length; i++) {
    const v = a.db[i];
    if (v >= below) close();
    else if (v >= l.silenceDb) {
      if (first < 0) first = i;
      last = i;
    }
  }
  close();
  return out;
}

/**
 * Loudness of [start, end) seconds in dB: the mean power of its windows (a zero-length span uses the
 * window at `start`), so a word spilling a little into a pause keeps nearly its own level.
 */
export function spanDb(a: SilenceAnalysis, start: number, end: number): number {
  const n = a.db.length;
  if (!n) return DB_FLOOR;
  const from = Math.min(n - 1, Math.max(0, Math.floor(start / a.windowSec + 1e-6)));
  const to = Math.min(n, Math.max(from + 1, Math.ceil(end / a.windowSec - 1e-6)));
  let sum = 0;
  for (let i = from; i < to; i++) sum += Math.pow(10, a.db[i] / 10);
  const mean = sum / (to - from);
  return mean > 0 ? Math.max(DB_FLOOR, 10 * Math.log10(mean)) : DB_FLOOR;
}

/**
 * Runs of windows quieter than the adaptive threshold lasting at least `minPause` seconds.
 * Pass `floorDb` (from silenceAnalysis) to skip re-computing the noise floor. With `quietBelowDb`,
 * windows below that level also count as quiet (background voices, see quietRanges).
 */
export function detectSilences(
  db: Float32Array,
  windowSec: number,
  opts: { minPause: number; sensitivity?: number; floorDb?: number; quietBelowDb?: number | null },
): Range[] {
  if (db.length === 0) return [];
  const floor = opts.floorDb ?? noiseFloorDb(db);
  const threshold = Math.max(silenceThresholdDb(floor, opts.sensitivity ?? 0.5), opts.quietBelowDb ?? -Infinity);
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

/** Each span (e.g. a word) with its own loudness `db` (spanDb), measured from windows already in memory. */
export function withLoudness<T extends { start: number; end: number }>(a: SilenceAnalysis, spans: T[]): (T & { db: number })[] {
  return spans.map((w) => ({ ...w, db: Math.round(spanDb(a, w.start, w.end) * 10) / 10 }));
}
