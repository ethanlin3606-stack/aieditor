import { describe, expect, it } from "vitest";
import { isSilentWindow, mergeWindows, windowOffsets } from "./merge";

const w = (text: string, start: number, end = start + 0.3) => ({ text, start, end });

describe("mergeWindows", () => {
  it("returns [] for no windows", () => {
    expect(mergeWindows([])).toEqual([]);
  });

  it("adds each window's offset to its words", () => {
    const out = mergeWindows([{ offset: 10, words: [w("a", 0, 0.5), w("b", 1, 1.5)] }]);
    expect(out).toEqual([w("a", 10, 10.5), w("b", 11, 11.5)]);
  });

  it("de-duplicates the overlap at its midpoint", () => {
    // window 2 starts at 29; overlap 1 -> midpoint 29.5
    const a = { offset: 0, words: [w("x", 28.2), w("hello", 29.1), w("world", 29.6)] };
    const b = { offset: 29, words: [w("hello", 0.1), w("world", 0.55), w("again", 1.5)] };
    const out = mergeWindows([a, b]);
    expect(out.map((x) => x.text)).toEqual(["x", "hello", "world", "again"]);
    expect(out[1].start).toBeCloseTo(29.1); // from the earlier window (start < 29.5)
    expect(out[2].start).toBeCloseTo(29.55); // from the later window (start >= 29.5)
  });

  it("boundary: later window owns start == midpoint", () => {
    const a = { offset: 0, words: [w("e", 29.5)] };
    const b = { offset: 29, words: [w("l", 0.5)] };
    expect(mergeWindows([a, b]).map((x) => x.text)).toEqual(["l"]);
  });

  it("sorts by start, trims text and drops empty words", () => {
    const out = mergeWindows([{ offset: 0, words: [w(" b ", 2), w("  ", 1), w("a", 0.5), w("", 3)] }]);
    expect(out.map((x) => x.text)).toEqual(["a", "b"]);
  });

  it("handles three windows and a custom overlap", () => {
    const a = { offset: 0, words: [w("a", 1), w("b", 28.5)] };
    const b = { offset: 28, words: [w("b", 0.5), w("c", 10), w("d", 27.5)] };
    const c = { offset: 56, words: [w("d", 0), w("e", 3)] };
    const out = mergeWindows([a, b, c], 2);
    // a/b midpoint 29: a keeps start<29 (a,b@28.5), b keeps >=29 (c@38, d@55.5 but < 57 mid)
    expect(out.map((x) => x.text)).toEqual(["a", "b", "c", "d", "e"]);
  });
});

describe("windowOffsets", () => {
  it("always has a first window", () => {
    expect(windowOffsets(0)).toEqual([0]);
    expect(windowOffsets(12)).toEqual([0]);
    expect(windowOffsets(30)).toEqual([0]);
  });
  it("steps by 29 s and skips a window that adds nothing", () => {
    expect(windowOffsets(30.5)).toEqual([0, 29]); // 0.5 s of new audio past 30 s
    expect(windowOffsets(59)).toEqual([0, 29]); // second window ends at 59: nothing left for a third
    expect(windowOffsets(100)).toEqual([0, 29, 58, 87]);
  });
});

describe("isSilentWindow", () => {
  // A sine of amplitude a has RMS a/sqrt(2); pick a so the RMS is exactly `db` dBFS.
  const tone = (db: number) => {
    const a = Math.SQRT2 * 10 ** (db / 20);
    return Float32Array.from({ length: 16000 }, (_, i) => a * Math.sin((2 * Math.PI * 440 * i) / 16000));
  };
  it("treats zeros and empty input as silent", () => {
    expect(isSilentWindow(new Float32Array(16000))).toBe(true);
    expect(isSilentWindow(new Float32Array(0))).toBe(true);
  });
  it("is silent for a -60 dB tone, not for a -20 dB tone", () => {
    expect(isSilentWindow(tone(-60))).toBe(true);
    expect(isSilentWindow(tone(-20))).toBe(false);
  });
});
