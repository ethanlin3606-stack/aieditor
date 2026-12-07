import { describe, expect, it, vi } from "vitest";
import { detectSilences, noiseFloorDb, rmsWindows, silenceAnalysis } from "./silence";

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
