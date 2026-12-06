import { describe, it, expect } from "vitest";
import {
  proposeCuts, reproposeCuts, setState, setEdges, keptRanges,
  outputDuration, toOutputTime, toSourceTime, type Cut,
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
