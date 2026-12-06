import { describe, expect, it } from "vitest";
import { detectSilences, noiseFloorDb, rmsWindows } from "./silence";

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
  it("finds gaps relative to a -45 dB noise floor", () => {
    const s = build([[1, -10], [0.8, -60], [1, -10]]);
    // add background noise bed at -45 dB under everything except... use segments instead
    const bed = build([[1, -45], [0.8, -45], [1, -45]]);
    const mixed = s.map((v, i) => v + bed[i] * 0.5);
    // gap = bed only at about -51 dB; tone regions ~ -10
    const r = analyse(mixed);
    expect(r).toHaveLength(1);
    expect(Math.abs(r[0].start - 1.0)).toBeLessThanOrEqual(0.02);
    expect(Math.abs(r[0].end - 1.8)).toBeLessThanOrEqual(0.02);
  });
  it("noise at -45 dB with -60 dB gaps finds the gap", () => {
    const r = analyse(build([[1, -45], [0.8, -60], [1, -45]]));
    expect(r).toHaveLength(1);
    expect(Math.abs(r[0].start - 1.0)).toBeLessThanOrEqual(0.02);
    expect(Math.abs(r[0].end - 1.8)).toBeLessThanOrEqual(0.02);
  });
  it("empty input gives []", () => {
    expect(analyse(new Float32Array(0))).toEqual([]);
    expect(detectSilences(new Float32Array(0), WIN, { minPause: 0.5, sensitivity: 0.5 })).toEqual([]);
  });
});
