import { describe, expect, it } from "vitest";
import { rmsWindows } from "../core/silence";
import { downmix, LinearResampler, loudnessSummary, RangeAudio, StreamWindower } from "./stream";

describe("downmix", () => {
  it("averages planes", () => {
    const out = downmix([Float32Array.from([1, 0, 0.5]), Float32Array.from([0, 0, -0.5])]);
    expect(Array.from(out)).toEqual([0.5, 0, 0]);
  });
  it("returns the single plane as-is", () => {
    const a = Float32Array.from([0.1, 0.2]);
    expect(downmix([a])).toBe(a);
  });
});

describe("LinearResampler", () => {
  const ramp = (n: number, from = 0) => Float32Array.from({ length: n }, (_, i) => from + i);

  it("passes through at equal rates", () => {
    const r = new LinearResampler(16000, 16000);
    expect(Array.from(r.push(ramp(5)))).toEqual([0, 1, 2, 3, 4]);
  });

  it("interpolates linearly across chunk boundaries like one continuous signal", () => {
    const whole = new LinearResampler(48000, 16000).push(ramp(48));
    const r = new LinearResampler(48000, 16000);
    const parts = [r.push(ramp(7)), r.push(ramp(20, 7)), r.push(ramp(21, 27))];
    const joined = parts.flatMap((p) => Array.from(p));
    expect(joined).toEqual(Array.from(whole));
    expect(joined).toEqual([0, 3, 6, 9, 12, 15, 18, 21, 24, 27, 30, 33, 36, 39, 42, 45]);
  });

  it("upsamples with interpolation", () => {
    const r = new LinearResampler(8000, 16000);
    const out = [...Array.from(r.push(Float32Array.from([0, 2]))), ...Array.from(r.push(Float32Array.from([4])))];
    expect(out).toEqual([0, 1, 2, 3, 4]);
  });

  it("yields rate-converted counts for non-integer ratios", () => {
    const r = new LinearResampler(44100, 16000);
    let n = 0;
    for (let i = 0; i < 100; i++) n += r.push(new Float32Array(441)).length;
    expect(Math.abs(n - 16000)).toBeLessThanOrEqual(1);
  });
});

describe("StreamWindower", () => {
  it("matches rmsWindows on the whole signal regardless of chunking", () => {
    const signal = Float32Array.from({ length: 16000 * 2 + 77 }, (_, i) => Math.sin(i / 7) * (i % 5000 < 2500 ? 0.5 : 0.001));
    const expected = rmsWindows(signal, 16000, 10);
    const w = new StreamWindower(16000, 10);
    let pos = 0;
    for (const size of [1, 159, 160, 161, 999, 4000]) {
      w.push(signal.subarray(pos, pos + size));
      pos += size;
    }
    w.push(signal.subarray(pos));
    const got = w.finish();
    expect(got.length).toBe(expected.length);
    for (let i = 0; i < got.length; i++) expect(got[i]).toBeCloseTo(expected[i], 4);
  });

  it("returns an empty array for no input", () => {
    expect(new StreamWindower(16000, 10).finish().length).toBe(0);
  });
});

describe("loudnessSummary", () => {
  it("keeps short inputs per window", () => {
    expect(loudnessSummary(Float32Array.from([-10, -20]), 2000)).toEqual([-10, -20]);
  });
  it("buckets to at most maxBuckets, taking the max", () => {
    const db = Float32Array.from({ length: 4001 }, (_, i) => (i === 2 ? -1 : -50));
    const out = loudnessSummary(db, 2000);
    expect(out.length).toBeLessThanOrEqual(2000);
    expect(out[0]).toBe(-1);
    expect(out[1]).toBe(-50);
  });
  it("is empty for empty input", () => {
    expect(loudnessSummary(new Float32Array(0), 2000)).toEqual([]);
  });
});

describe("RangeAudio", () => {
  const ones = (n: number, ch = 1) => Array.from({ length: ch }, () => new Float32Array(n).fill(1));
  const run = (ra: RangeAudio, pieces: Float32Array[][], ch = 1) => {
    const out: Float32Array[][] = [];
    for (const p of pieces) out.push(...ra.push(p));
    out.push(ra.finish(ch));
    return Array.from({ length: ch }, (_, c) => out.flatMap((o) => Array.from(o[c] ?? [])));
  };

  it("applies the full fade at both ends even when the edge pieces are tiny (5, 1024, 7 frames)", () => {
    const fade = 480; // 10 ms at 48 kHz
    const ra = new RangeAudio(1036, fade, true, true);
    const [out] = run(ra, [ones(5), ones(1024), ones(7)]);
    expect(out.length).toBe(1036);
    for (let g = 0; g < fade; g++) expect(out[g]).toBeCloseTo(g / fade, 6);
    for (let i = 0; i < fade; i++) expect(out[1035 - i]).toBeCloseTo(i / fade, 6);
    for (let g = fade; g < 1036 - fade; g++) expect(out[g]).toBe(1);
  });

  it("never releases the last fade-length frames before finish", () => {
    const ra = new RangeAudio(2000, 480, false, true);
    const released = [ones(300), ones(300), ones(7)].flatMap((p) => ra.push(p)).reduce((n, o) => n + o[0].length, 0);
    expect(released).toBe(607 - 480);
  });

  it("leaves unfaded edges alone and handles every channel", () => {
    const out = run(new RangeAudio(10, 4, false, false), [ones(3, 2), ones(7, 2)], 2);
    expect(out[0]).toEqual(new Array(10).fill(1));
    expect(out[1]).toEqual(new Array(10).fill(1));
  });

  it("trims extra frames and pads missing ones with silence, fading the real audio end", () => {
    const [long] = run(new RangeAudio(6, 2, false, true), [ones(4), ones(4)]);
    expect(long).toEqual([1, 1, 1, 1, 0.5, 0]);
    const [short] = run(new RangeAudio(6, 2, false, true), [ones(3)]);
    expect(short).toEqual([1, 0.5, 0, 0, 0, 0]);
    const [none] = run(new RangeAudio(3, 2, true, true), []);
    expect(none).toEqual([0, 0, 0]);
  });
});
