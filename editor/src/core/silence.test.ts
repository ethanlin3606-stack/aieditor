import { describe, expect, it, vi } from "vitest";
import { proposeCuts } from "./cuts";
import {
  backgroundRanges,
  detectSilences,
  isBackgroundDb,
  mainLevelDb,
  noiseFloorDb,
  quietRanges,
  rmsWindows,
  silenceAnalysis,
  silenceThresholdDb,
  spanDb,
  withLoudness,
  talkerLevels,
} from "./silence";

const SR = 16000;
const WIN = 0.01;

function amp(db: number) {
  return Math.pow(10, db / 20);
}

/** Build a signal from segments of [seconds, dB]. Tones are sine waves with RMS = dB. */
function build(segs: [number, number][]): Float32Array {
  const total = segs.reduce((a, [s]) => a + Math.round(s * SR), 0);
  const out = new Float32Array(total);
  let i = 0;
  for (const [sec, db] of segs) {
    const n = Math.round(sec * SR);
    const a = amp(db) * Math.SQRT2;
    for (let k = 0; k < n; k++, i++) {
      out[i] = a * Math.sin((2 * Math.PI * 440 * i) / SR);
    }
  }
  return out;
}

/** Deterministic uniform white noise (mulberry32) with RMS = dB per segment. */
function noise(segs: [number, number][], seed: number): Float32Array {
  let t = seed >>> 0;
  const rand = () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let x = t;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
  const total = segs.reduce((a, [s]) => a + Math.round(s * SR), 0);
  const out = new Float32Array(total);
  let i = 0;
  for (const [sec, db] of segs) {
    const a = amp(db) * Math.sqrt(3); // uniform [-a, a] has RMS a / sqrt(3)
    for (let k = 0, n = Math.round(sec * SR); k < n; k++, i++) out[i] = a * (2 * rand() - 1);
  }
  return out;
}

function analyse(samples: Float32Array, minPause = 0.5, sensitivity = 0.5) {
  const db = rmsWindows(samples, SR);
  return detectSilences(db, WIN, { minPause, sensitivity });
}

describe("rmsWindows", () => {
  it("returns dBFS per 10 ms window", () => {
    const db = rmsWindows(build([[0.1, -20]]), SR);
    expect(db.length).toBe(10);
    expect(db[3]).toBeCloseTo(-20, 0);
  });
  it("floors digital silence at -100", () => {
    const db = rmsWindows(new Float32Array(1600), SR);
    expect(Array.from(db).every((v) => v === -100)).toBe(true);
  });
  it("handles empty input", () => {
    expect(rmsWindows(new Float32Array(0), SR).length).toBe(0);
  });
});

describe("noiseFloorDb", () => {
  it("is the 10th percentile", () => {
    const db = Float32Array.from({ length: 100 }, (_, i) => -100 + i);
    expect(noiseFloorDb(db)).toBeCloseTo(-90, 0);
  });
  it("returns -100 for empty", () => {
    expect(noiseFloorDb(new Float32Array(0))).toBe(-100);
  });
});

describe("detectSilences", () => {
  it("finds the long pause but not the short one", () => {
    const s = build([[1, -10], [0.8, -60], [1, -10], [0.3, -60], [1, -10]]);
    const r = analyse(s);
    expect(r).toHaveLength(1);
    expect(Math.abs(r[0].start - 1.0)).toBeLessThanOrEqual(0.02);
    expect(Math.abs(r[0].end - 1.8)).toBeLessThanOrEqual(0.02);
  });
  it("all silence gives one range covering everything", () => {
    const r = analyse(build([[2, -80]]));
    expect(r).toHaveLength(1);
    expect(r[0].start).toBeCloseTo(0, 5);
    expect(r[0].end).toBeCloseTo(2, 5);
  });
  it("all tone gives []", () => {
    expect(analyse(build([[3, -10]]))).toEqual([]);
  });
  it("tone over a -51 dB background bed still finds the pause (relative floor)", () => {
    const tone = build([[1, -10], [0.8, -90], [1, -10]]);
    const bed = noise([[2.8, -51]], 1);
    const r = analyse(tone.map((v, i) => v + bed[i]));
    expect(r).toHaveLength(1);
    expect(Math.abs(r[0].start - 1.0)).toBeLessThanOrEqual(0.02);
    expect(Math.abs(r[0].end - 1.8)).toBeLessThanOrEqual(0.02);
  });
  it("noise at -40 dB with -60 dB gaps finds the gap", () => {
    const r = analyse(noise([[1, -40], [0.8, -60], [1, -40]], 42));
    expect(r).toHaveLength(1);
    expect(Math.abs(r[0].start - 1.0)).toBeLessThanOrEqual(0.02);
    expect(Math.abs(r[0].end - 1.8)).toBeLessThanOrEqual(0.02);
  });
  it("empty input gives []", () => {
    expect(analyse(new Float32Array(0))).toEqual([]);
    expect(detectSilences(new Float32Array(0), WIN, { minPause: 0.5, sensitivity: 0.5 })).toEqual([]);
  });
});

describe("silenceAnalysis (cached noise floor)", () => {
  const db = Float32Array.from({ length: 5000 }, (_, i) => (i % 500 < 100 ? -70 : -20));

  it("computes the noise floor once, however often silences are re-detected", () => {
    const sort = vi.spyOn(Float32Array.prototype, "sort");
    try {
      const a = silenceAnalysis(db, WIN);
      for (const minPause of [0.2, 0.5, 0.8, 1.0]) {
        for (const sensitivity of [0, 0.5, 1]) detectSilences(a.db, a.windowSec, { minPause, sensitivity, floorDb: a.floorDb });
      }
      expect(sort).toHaveBeenCalledTimes(1);
    } finally {
      sort.mockRestore();
    }
  });

  it("gives the same silences as computing the floor each time", () => {
    const a = silenceAnalysis(db, WIN);
    expect(a.floorDb).toBe(noiseFloorDb(db));
    for (const sensitivity of [0, 0.5, 1]) {
      expect(detectSilences(db, WIN, { minPause: 0.5, sensitivity, floorDb: a.floorDb })).toEqual(
        detectSilences(db, WIN, { minPause: 0.5, sensitivity }),
      );
    }
  });
});

/** 10 ms windows from segments of [seconds, dB] (each window exactly at its segment's level). */
function windows(segs: [number, number][]): Float32Array {
  const out: number[] = [];
  for (const [sec, db] of segs) for (let k = 0; k < Math.round(sec / WIN); k++) out.push(db);
  return Float32Array.from(out);
}

describe("main talker level", () => {
  it("is a high percentile of the windows above the silence threshold", () => {
    // 6 s loud (main), 2 s quiet (background), 2 s silent.
    const a = silenceAnalysis(windows([[3, -10], [2, -30], [3, -10], [2, -90]]), WIN);
    expect(mainLevelDb(a, -60)).toBeCloseTo(-10, 1);
  });
  it("is the only voice's level when there is no louder talker", () => {
    const a = silenceAnalysis(windows([[4, -30], [2, -90]]), WIN);
    expect(mainLevelDb(a, -60)).toBeCloseTo(-30, 1);
  });
  it("is null when nothing is above the silence threshold", () => {
    expect(mainLevelDb(silenceAnalysis(windows([[2, -90]]), WIN), -60)).toBeNull();
    expect(mainLevelDb(silenceAnalysis(new Float32Array(0), WIN), -60)).toBeNull();
  });
  it("needs no sorting beyond the cached floor, whatever the sensitivity (fast sliders)", () => {
    const db = windows([[30, -10], [10, -30], [10, -90]]);
    const sort = vi.spyOn(Float32Array.prototype, "sort");
    try {
      const a = silenceAnalysis(db, WIN);
      for (const sensitivity of [0, 0.25, 0.5, 0.75, 1]) {
        for (const background of [6, 12, 30, null]) quietRanges(a, { minPause: 3, sensitivity, background });
      }
      expect(sort).toHaveBeenCalledTimes(1);
    } finally {
      sort.mockRestore();
    }
  });
});

describe("background classification", () => {
  const a = silenceAnalysis(windows([[3, -10], [2, -30], [3, -10], [2, -90]]), WIN);

  it("is below the main level minus the setting and above the silence threshold", () => {
    const l = talkerLevels(a, 0.5, 12);
    expect(l.silenceDb).toBe(silenceThresholdDb(a.floorDb, 0.5));
    expect(l.mainDb).toBeCloseTo(-10, 1);
    expect(l.backgroundBelowDb).toBeCloseTo(-22, 1);
    const below = l.backgroundBelowDb!;
    expect(isBackgroundDb(below - 0.01, l)).toBe(true);
    expect(isBackgroundDb(below, l)).toBe(false); // at the threshold it is the main talker
    expect(isBackgroundDb(-10, l)).toBe(false);
    expect(isBackgroundDb(l.silenceDb, l)).toBe(true); // at the silence threshold it is sound
    expect(isBackgroundDb(l.silenceDb - 0.01, l)).toBe(false); // below it is silence
  });
  it("follows the setting: 6 dB marks more as background, 30 dB less", () => {
    expect(isBackgroundDb(-17, talkerLevels(a, 0.5, 6))).toBe(true);
    expect(isBackgroundDb(-17, talkerLevels(a, 0.5, 12))).toBe(false);
    expect(isBackgroundDb(-30, talkerLevels(a, 0.5, 12))).toBe(true);
    expect(isBackgroundDb(-30, talkerLevels(a, 0.5, 30))).toBe(false);
  });
  it("Off (null) marks nothing as background", () => {
    const l = talkerLevels(a, 0.5, null);
    expect(l.backgroundBelowDb).toBeNull();
    expect(isBackgroundDb(-30, l)).toBe(false);
    expect(backgroundRanges(a, l)).toEqual([]);
  });
  it("finds the background stretches", () => {
    const r = backgroundRanges(a, talkerLevels(a, 0.5, 12));
    expect(r).toHaveLength(1);
    expect(r[0].start).toBeCloseTo(3, 5);
    expect(r[0].end).toBeCloseTo(5, 5);
  });
});

describe("quietRanges (proposals with background voices)", () => {
  // Main talker, a voice behind for 4 s, the main talker again, then 2 s of silence (under the min pause).
  const quiet = silenceAnalysis(windows([[2, -10], [4, -25], [2, -10], [2, -90]]), WIN);
  const loud = silenceAnalysis(windows([[2, -10], [4, -14], [2, -10], [2, -90]]), WIN);
  const s = { minPause: 3, sensitivity: 0.5 };

  it("a ≥ 3 s quiet-voice stretch becomes a proposed cut (min pause and padding unchanged)", () => {
    const r = quietRanges(quiet, { ...s, background: 12 });
    expect(r).toHaveLength(1);
    expect(r[0].start).toBeCloseTo(2, 5);
    expect(r[0].end).toBeCloseTo(6, 5);
    const cuts = proposeCuts(r, 10, 0.25);
    expect(cuts).toHaveLength(1);
    expect(cuts[0].start).toBeCloseTo(2.25, 5);
    expect(cuts[0].end).toBeCloseTo(5.75, 5);
  });
  it("a louder voice (within the setting of the main talker) is not cut", () => {
    expect(quietRanges(loud, { ...s, background: 12 })).toEqual([]);
  });
  it("a quiet stretch shorter than the min pause is not cut", () => {
    expect(quietRanges(quiet, { ...s, minPause: 4.5, background: 12 })).toEqual([]);
  });
  it("Off gives the plain silences", () => {
    expect(quietRanges(quiet, { ...s, background: null })).toEqual([]);
    const a = silenceAnalysis(windows([[2, -10], [4, -90], [2, -10]]), WIN);
    expect(quietRanges(a, { ...s, background: null })).toEqual(detectSilences(a.db, WIN, { ...s, floorDb: a.floorDb }));
  });
});

describe("spanDb (a word's loudness)", () => {
  const a = silenceAnalysis(windows([[1, -10], [1, -100], [1, -30]]), WIN);
  it("is the loudness over the span", () => {
    expect(spanDb(a, 0.2, 0.6)).toBeCloseTo(-10, 5);
    expect(spanDb(a, 2.2, 2.6)).toBeCloseTo(-30, 5);
  });
  it("averages power, so a word spilling into a pause keeps nearly its level", () => {
    expect(spanDb(a, 0.5, 1.5)).toBeCloseTo(-10 - 10 * Math.log10(2), 1);
  });
  it("uses the window at the start for a zero-length span, and clamps to the recording", () => {
    expect(spanDb(a, 2.5, 2.5)).toBeCloseTo(-30, 5);
    expect(spanDb(a, 2.9, 9)).toBeCloseTo(-30, 5);
  });
});

describe("withLoudness (words get their own loudness from the analysis already in memory)", () => {
  it("adds each span's loudness and keeps the rest of the word", () => {
    const a = silenceAnalysis(windows([[1, -10], [1, -30]]), WIN);
    const out = withLoudness(a, [{ text: "a", start: 0.1, end: 0.5 }, { text: "b", start: 1.2, end: 1.6, db: 0 }]);
    expect(out.map((w) => w.text)).toEqual(["a", "b"]);
    expect(out[0].db).toBeCloseTo(-10, 5);
    expect(out[1].db).toBeCloseTo(-30, 5);
  });
});
