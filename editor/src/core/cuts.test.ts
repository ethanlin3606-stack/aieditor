import { describe, it, expect } from "vitest";
import {
  proposeCuts, reproposeCuts, setState, setEdges, keptRanges,
  outputDuration, toOutputTime, toSourceTime, guardWords, guardChanges, clampToWords, coveredFraction, type Cut,
} from "./cuts";

const cut = (id: string, start: number, end: number, state: Cut["state"] = "pending", edited = false): Cut =>
  ({ id, start, end, state, edited });
const approved = [cut("a", 1, 2, "approved"), cut("b", 3, 4, "approved")];

describe("proposeCuts", () => {
  it("shrinks silences by padding at both ends", () => {
    const [c] = proposeCuts([{ start: 1, end: 3 }], 10, 0.1);
    expect(c.start).toBeCloseTo(1.1);
    expect(c.end).toBeCloseTo(2.9);
    expect(c.state).toBe("pending");
    expect(c.edited).toBe(false);
  });
  it("drops cuts when padding >= half the pause", () => {
    expect(proposeCuts([{ start: 1, end: 1.2 }], 10, 0.1)).toEqual([]);
    expect(proposeCuts([{ start: 1, end: 1.3 }], 10, 0.2)).toEqual([]);
  });
  it("drops cuts shorter than 0.05 s", () => {
    expect(proposeCuts([{ start: 1, end: 1.14 }], 10, 0.05)).toEqual([]);
  });
  it("cuts a leading silence from 0 and a trailing one to duration", () => {
    const cuts = proposeCuts([{ start: 0, end: 2 }, { start: 8, end: 10 }], 10, 0.1);
    expect(cuts[0].start).toBe(0);
    expect(cuts[0].end).toBeCloseTo(1.9);
    expect(cuts[1].start).toBeCloseTo(8.1);
    expect(cuts[1].end).toBe(10);
  });
  it("gives unique ids", () => {
    const cuts = proposeCuts([{ start: 1, end: 2 }, { start: 3, end: 4 }], 10, 0.1);
    expect(new Set(cuts.map((c) => c.id)).size).toBe(2);
  });
});

describe("reproposeCuts", () => {
  it("keeps edited and non-pending cuts, replaces untouched pending ones", () => {
    const prev = [
      cut("e", 1, 2, "pending", true),
      cut("a", 3, 4, "approved"),
      cut("p", 6, 7, "pending"),
    ];
    const next = reproposeCuts(prev, [{ start: 1, end: 2.5 }, { start: 3, end: 4 }, { start: 8, end: 9 }], 10, 0);
    expect(next.find((c) => c.id === "e")).toEqual(prev[0]);
    expect(next.find((c) => c.id === "a")).toEqual(prev[1]);
    expect(next.find((c) => c.id === "p")).toBeUndefined();
    expect(next).toHaveLength(3);
    const added = next.find((c) => c.start === 8)!;
    expect(added.state).toBe("pending");
    expect(next.map((c) => c.start)).toEqual([1, 3, 8]);
  });
});

describe("setState / setEdges", () => {
  it("sets state immutably", () => {
    const cuts = [cut("a", 1, 2)];
    const out = setState(cuts, "a", "approved");
    expect(out[0].state).toBe("approved");
    expect(cuts[0].state).toBe("pending");
  });
  it("clamps edges and marks edited", () => {
    const [c] = setEdges([cut("a", 1, 2)], "a", -3, 99, 10);
    expect(c.start).toBe(0);
    expect(c.end).toBe(10);
    expect(c.edited).toBe(true);
  });
  it("merges when dragged to overlap a neighbour", () => {
    const out = setEdges([cut("a", 1, 2), cut("b", 3, 4)], "a", 1, 3.5, 10);
    expect(out).toHaveLength(1);
    expect(out[0].start).toBe(1);
    expect(out[0].end).toBe(4);
    expect(out[0].edited).toBe(true);
  });
  it("merged state is the neighbour's if either is approved, else own", () => {
    const a = setEdges([cut("a", 1, 2, "declined"), cut("b", 3, 4, "approved")], "a", 1, 3.5, 10);
    expect(a[0].state).toBe("approved");
    const b = setEdges([cut("a", 1, 2, "approved"), cut("b", 3, 4, "declined")], "a", 1, 3.5, 10);
    expect(b[0].state).toBe("approved");
    const c = setEdges([cut("a", 1, 2, "declined"), cut("b", 3, 4, "pending")], "a", 1, 3.5, 10);
    expect(c[0].state).toBe("declined");
  });
});

describe("keptRanges / time mapping", () => {
  it("removes only approved cuts", () => {
    expect(keptRanges(approved, 5)).toEqual([{ start: 0, end: 1 }, { start: 2, end: 3 }, { start: 4, end: 5 }]);
  });
  it("declined and pending cuts don't remove time", () => {
    const cuts = [cut("a", 1, 2, "declined"), cut("b", 3, 4, "pending")];
    expect(keptRanges(cuts, 5)).toEqual([{ start: 0, end: 5 }]);
    expect(outputDuration(cuts, 5)).toBe(5);
  });
  it("outputDuration subtracts approved cuts", () => {
    expect(outputDuration(approved, 5)).toBe(3);
  });
  it("maps source to output time", () => {
    expect(toOutputTime(approved, 5, 2.5)).toBe(1.5);
    expect(toOutputTime(approved, 5, 0.5)).toBe(0.5);
  });
  it("returns null inside an approved cut", () => {
    expect(toOutputTime(approved, 5, 1.5)).toBeNull();
  });
  it("maps output to source time", () => {
    expect(toSourceTime(approved, 5, 1.5)).toBe(2.5);
    expect(toSourceTime(approved, 5, 0.5)).toBe(0.5);
    expect(toSourceTime(approved, 5, 2.5)).toBe(4.5);
  });
});

describe("guardWords", () => {
  const w = (start: number, end: number) => ({ start, end });
  const words = [w(1, 1.5), w(5, 5.4), w(9.6, 10)];

  it("leaves cuts that touch no word as they are (whatever their length)", () => {
    const cuts = [cut("a", 1.6, 4.9, "approved", true), cut("b", 6, 6.2)];
    expect(guardWords(cuts, words, 3, 0.25)).toEqual(cuts);
  });
  it("returns the cuts unchanged when there are no words", () => {
    const cuts = [cut("a", 0, 10)];
    expect(guardWords(cuts, [], 3, 0.25)).toEqual(cuts);
  });
  it("shrinks a cut overlapping a word to the gap, keeping padding on the word side", () => {
    // cut 4.5–9 overlaps "5–5.4": what is left is 5.4–9 (3.6 s); padding 0.25 after the word.
    const [c] = guardWords([cut("a", 4.5, 9, "approved")], words, 3, 0.25);
    expect(c.id).toBe("a");
    expect(c.state).toBe("approved");
    expect(c.start).toBeCloseTo(5.65);
    expect(c.end).toBeCloseTo(9);
  });
  it("pads both word sides and keeps the longest word-free piece", () => {
    // cut 0.5–10 spans words at 1–1.5, 5–5.4, 9.6–10: pieces 0.5–1, 1.5–5, 5.4–9.6 (longest, 4.2 s).
    const [c] = guardWords([cut("a", 0.5, 10)], words, 3, 0.25);
    expect(c.start).toBeCloseTo(5.65);
    expect(c.end).toBeCloseTo(9.35);
  });
  it("measures the pause between words, not the cut: full padding is kept once the gap qualifies", () => {
    // gap 5.4–9.6 is 4.2 s ≥ 4: the cut keeps 0.25 s from each word.
    const [c] = guardWords([cut("a", 5, 10)], words, 4, 0.25);
    expect(c.start).toBeCloseTo(5.65);
    expect(c.end).toBeCloseTo(9.35);
  });
  it("reduces padding only so a small piece keeps at least 0.05 s", () => {
    // piece 5.4–5.6 of the 4.2 s gap: 0.25 s padding would leave nothing; 0.15 s leaves 0.05 s.
    const [c] = guardWords([cut("a", 4.9, 5.6)], words, 3, 0.25);
    expect(c.start).toBeCloseTo(5.55);
    expect(c.end).toBeCloseTo(5.6);
  });
  it("drops a cut whose pauses between words are all shorter than the min pause", () => {
    // pieces 0.5–1 (pause 0–1 from the start of the video) and 1.5–2.2 (pause 0.7 s)
    expect(guardWords([cut("a", 0.5, 2.5)], [w(1, 1.5), w(2.2, 2.6)], 3, 0.25, 10)).toEqual([]);
  });
  it("defaults: a proposed cut in a 3 s pause survives a word ending 50 ms into it (shrunk, not dropped)", () => {
    // silence 3.0–6.3, proposal 3.25–6.05 (2.8 s, already under the 3 s min pause); "word" spills to 3.3.
    const spill = [w(2.5, 3.3), w(6.3, 6.8)];
    const [c] = guardWords([cut("a", 3.25, 6.05)], spill, 3, 0.25, 10);
    expect(c.start).toBeCloseTo(3.55);
    expect(c.end).toBeCloseTo(6.05);
  });
  it("defaults: a 3.0–6.0 silence, its cut 3.25–5.75 and a word ending at 3.3 (speech again at 6.0): kept and shrunk", () => {
    // The pause between words is 2.7 s: word times spill, so up to the padding on each side is tolerated
    // (a word spilling less than the padding wouldn't touch the cut at all).
    const [c] = guardWords([cut("a", 3.25, 5.75, "approved")], [w(2.5, 3.3), w(6.0, 6.4)], 3, 0.25, 10);
    expect(c.state).toBe("approved");
    expect(c.start).toBeCloseTo(3.55);
    expect(c.end).toBeCloseTo(5.75);
  });
  it("defaults: an approved cut with a word inside whose pauses are both under 3 s is removed, and counted", () => {
    const before = [cut("a", 3.25, 5.75, "approved"), cut("p", 7, 7.5)];
    // speech 2.5–3.0, a word 4.2–4.6 inside the cut, speech again from 6.0: pauses of 1.2 s and 1.4 s.
    const after = guardWords(before, [w(2.5, 3.0), w(4.2, 4.6), w(6.0, 6.5)], 3, 0.25, 10);
    expect(after.map((c) => c.id)).toEqual(["p"]);
    expect(guardChanges(before, after)).toBe(1);
  });
  it("drops a cut that lies entirely inside a word", () => {
    expect(guardWords([cut("a", 5.1, 5.3)], words, 0.05, 0)).toEqual([]);
  });
  it("treats a zero-length word inside a cut as a word", () => {
    const [c] = guardWords([cut("a", 2, 9)], [w(3, 3)], 3, 0);
    expect(c.start).toBeCloseTo(3);
    expect(c.end).toBeCloseTo(9);
  });
});

describe("guardChanges", () => {
  it("counts approved or edited cuts the guard shortened or removed; pending untouched ones don't count", () => {
    const before = [cut("a", 1, 2, "approved"), cut("e", 3, 4, "pending", true), cut("p", 5, 6), cut("k", 7, 8, "approved")];
    const after = [{ ...before[0], start: 1.2 }, { ...before[2], end: 5.5 }, before[3]];
    expect(guardChanges(before, after)).toBe(2);
    expect(guardChanges(before, before)).toBe(0);
  });
});

describe("clampToWords", () => {
  const words = [{ start: 1, end: 1.5 }, { start: 5, end: 5.4 }];
  const c = cut("a", 2, 4);
  it("stops a dragged or nudged edge at the nearest word", () => {
    expect(clampToWords(words, c, 0.2, 4)).toEqual({ start: 1.5, end: 4 });
    expect(clampToWords(words, c, 2, 7)).toEqual({ start: 2, end: 5 });
  });
  it("leaves edges inside the gap alone", () => {
    expect(clampToWords(words, c, 1.8, 4.9)).toEqual({ start: 1.8, end: 4.9 });
  });
  it("clamps to [0, end of words] when there is no word on a side", () => {
    expect(clampToWords([], c, 0, 99)).toEqual({ start: 0, end: 99 });
    expect(clampToWords(words, cut("b", 6, 7), 5.2, 20)).toEqual({ start: 5.4, end: 20 });
  });
});

describe("coveredFraction (is a cut mostly background voices?)", () => {
  const bg = [{ start: 2, end: 6 }, { start: 8, end: 9 }];
  it("is the share of the range inside the given ranges", () => {
    expect(coveredFraction({ start: 2.25, end: 5.75 }, bg)).toBeCloseTo(1);
    expect(coveredFraction({ start: 0, end: 4 }, bg)).toBeCloseTo(0.5);
    expect(coveredFraction({ start: 5, end: 9 }, bg)).toBeCloseTo(0.5);
    expect(coveredFraction({ start: 6, end: 8 }, bg)).toBe(0);
    expect(coveredFraction({ start: 1, end: 3 }, [])).toBe(0);
  });
  it("a zero-length range counts as inside when it lies in one", () => {
    expect(coveredFraction({ start: 3, end: 3 }, bg)).toBe(1);
    expect(coveredFraction({ start: 7, end: 7 }, bg)).toBe(0);
  });
});
