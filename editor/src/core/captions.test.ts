import { describe, expect, it } from "vitest";
import type { Cut } from "./cuts";
import {
  activeWordIndex,
  canMerge,
  editText,
  groupWords,
  linesForOutput,
  mergeWithNext,
  nudge,
  splitLine,
  type Word,
} from "./captions";

const w = (text: string, start: number, end: number): Word => ({ text, start, end });
const cut = (start: number, end: number, state: Cut["state"] = "approved"): Cut => ({
  id: `c${start}`,
  start,
  end,
  state,
  edited: false,
});
const seven = Array.from({ length: 7 }, (_, i) => w(`w${i}`, i * 0.3, i * 0.3 + 0.25));

describe("groupWords", () => {
  it("groups 7 words as 3+3+1", () => {
    const lines = groupWords(seven, []);
    expect(lines.map((l) => l.words.length)).toEqual([3, 3, 1]);
    expect(lines[0].text).toBe("w0 w1 w2");
    expect(lines[0].start).toBe(0);
    expect(lines[0].end).toBeCloseTo(0.85);
  });
  it("ids are deterministic and unique", () => {
    const a = groupWords(seven, []);
    expect(a.map((l) => l.id)).toEqual(groupWords(seven, []).map((l) => l.id));
    expect(new Set(a.map((l) => l.id)).size).toBe(3);
  });
  it("splits on a gap > 0.6s", () => {
    const lines = groupWords([w("a", 0, 0.2), w("b", 1.0, 1.2)], []);
    expect(lines).toHaveLength(2);
  });
  it("splits at maxDur", () => {
    const lines = groupWords([w("a", 0, 0.5), w("b", 0.5, 1.0), w("c", 1.0, 1.5)], [], { maxWords: 5, maxDur: 1.2 });
    expect(lines.map((l) => l.words.length)).toEqual([2, 1]);
  });
  it("splits where an approved cut lies between words, not for pending", () => {
    const words = [w("a", 0, 0.2), w("b", 0.3, 0.5), w("c", 1.5, 1.7)];
    expect(groupWords(words, [cut(0.55, 1.4)]).map((l) => l.words.length)).toEqual([2, 1]);
    expect(groupWords([w("a", 0, 0.2), w("b", 0.3, 0.5)], [cut(0.22, 0.28)]).map((l) => l.words.length)).toEqual([1, 1]);
    expect(groupWords([w("a", 0, 0.2), w("b", 0.3, 0.5)], [cut(0.22, 0.28, "pending")])).toHaveLength(1);
  });
  it("returns [] for no words", () => {
    expect(groupWords([], [])).toEqual([]);
  });
});

describe("edit functions", () => {
  const lines = groupWords(seven, []);
  it("editText keeps word timing, changes text, immutably", () => {
    const out = editText(lines, lines[0].id, "hello there");
    expect(out[0].text).toBe("hello there");
    expect(out[0].words).toEqual(lines[0].words);
    expect(lines[0].text).toBe("w0 w1 w2");
    expect(out[1]).toBe(lines[1]);
  });
  it("splitLine splits at word index", () => {
    const out = splitLine(lines, lines[0].id, 1);
    expect(out).toHaveLength(4);
    expect(out[0].text).toBe("w0");
    expect(out[1].text).toBe("w1 w2");
    expect(out[1].start).toBe(0.3);
    expect(new Set(out.map((l) => l.id)).size).toBe(4);
    expect(lines).toHaveLength(3);
  });
  it("splitLine keeps edited text (same word count)", () => {
    const edited = editText(lines, lines[0].id, "Hello big world");
    const out = splitLine(edited, lines[0].id, 1);
    expect(out[0].text).toBe("Hello");
    expect(out[1].text).toBe("big world");
    expect(out[1].words.map((x) => x.text)).toEqual(["w1", "w2"]);
  });
  it("splitLine after edit with different word count keeps all edited text on the first half", () => {
    const edited = editText(lines, lines[0].id, "Hello there");
    const out = splitLine(edited, lines[0].id, 2);
    expect(out[0].text).toBe("Hello there");
    expect(out[1].text).toBe("w2");
  });
  it("splitLine ignores out-of-range index", () => {
    expect(splitLine(lines, lines[0].id, 0)).toBe(lines);
    expect(splitLine(lines, lines[0].id, 3)).toBe(lines);
  });
  it("mergeWithNext joins two lines", () => {
    const out = mergeWithNext(lines, lines[0].id);
    expect(out).toHaveLength(2);
    expect(out[0].words).toHaveLength(6);
    expect(out[0].text).toBe("w0 w1 w2 w3 w4 w5");
    expect(out[0].end).toBe(lines[1].end);
    expect(new Set(out.map((l) => l.id)).size).toBe(2);
  });
  it("mergeWithNext on last line is a no-op", () => {
    expect(mergeWithNext(lines, lines[2].id)).toBe(lines);
  });
  it("nudge shifts start/end", () => {
    const out = nudge(lines, lines[0].id, -0.1, 0.2);
    expect(out[0].start).toBeCloseTo(-0.1);
    expect(out[0].end).toBeCloseTo(1.05);
    expect(lines[0].start).toBe(0);
  });
  it("nudge never inverts the line", () => {
    const out = nudge(lines, lines[0].id, 5, 0);
    expect(out[0].end).toBeGreaterThanOrEqual(out[0].start);
  });
});

describe("linesForOutput", () => {
  const line = (a: number, b: number) => groupWords([w("x", a, b)], [])[0];
  it("passes through when there are no cuts", () => {
    const r = linesForOutput([line(1, 2)], [], 10);
    expect(r[0].start).toBe(1);
    expect(r[0].end).toBe(2);
  });
  it("shifts after a cut", () => {
    const r = linesForOutput([line(5, 6)], [cut(1, 3)], 10);
    expect(r[0].start).toBeCloseTo(3);
    expect(r[0].end).toBeCloseTo(4);
  });
  it("drops lines fully inside a cut", () => {
    expect(linesForOutput([line(2, 2.5)], [cut(1, 3)], 10)).toEqual([]);
  });
  it("ignores non-approved cuts", () => {
    expect(linesForOutput([line(2, 2.5)], [cut(1, 3, "pending")], 10)).toHaveLength(1);
  });
  it("clips a line straddling the start of a cut", () => {
    const r = linesForOutput([line(0.5, 2)], [cut(1, 3)], 10);
    expect(r[0].start).toBeCloseTo(0.5);
    expect(r[0].end).toBeCloseTo(1);
  });
  it("clips a line straddling the end of a cut", () => {
    const r = linesForOutput([line(2, 4)], [cut(1, 3)], 10);
    expect(r[0].start).toBeCloseTo(1);
    expect(r[0].end).toBeCloseTo(2);
  });
  it("clips a line spanning a whole cut", () => {
    const r = linesForOutput([line(0.5, 4)], [cut(1, 3)], 10);
    expect(r[0].start).toBeCloseTo(0.5);
    expect(r[0].end).toBeCloseTo(2);
  });
});

describe("activeWordIndex", () => {
  const l = groupWords([w("a", 1, 1.2), w("b", 1.3, 1.5), w("c", 1.7, 1.9)], [])[0];
  it("finds the word being spoken", () => {
    expect(activeWordIndex(l, 1.1)).toBe(0);
    expect(activeWordIndex(l, 1.4)).toBe(1);
    expect(activeWordIndex(l, 1.8)).toBe(2);
  });
  it("holds the previous word across gaps", () => {
    expect(activeWordIndex(l, 1.25)).toBe(0);
    expect(activeWordIndex(l, 1.6)).toBe(1);
  });
  it("clamps before and after the line", () => {
    expect(activeWordIndex(l, 0)).toBe(0);
    expect(activeWordIndex(l, 99)).toBe(2);
  });
});

describe("canMerge", () => {
  const lines = groupWords([w("a", 0, 0.4), w("b", 0.5, 0.9), w("c", 3.1, 3.4)], [], { maxWords: 1, maxDur: 5 });
  it("allows merging neighbours with no approved cut between them", () => {
    expect(canMerge(lines, lines[0].id, [])).toBe(true);
    expect(canMerge(lines, lines[1].id, [cut(1, 3, "declined")])).toBe(true);
  });
  it("refuses a merge across an approved cut", () => {
    expect(canMerge(lines, lines[1].id, [cut(1, 3)])).toBe(false);
    expect(canMerge(lines, lines[0].id, [cut(1, 3)])).toBe(true);
  });
  it("refuses the last line and unknown ids", () => {
    expect(canMerge(lines, lines[2].id, [])).toBe(false);
    expect(canMerge(lines, "nope", [])).toBe(false);
  });
});
