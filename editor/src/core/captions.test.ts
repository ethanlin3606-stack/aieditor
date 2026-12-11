import { describe, expect, it } from "vitest";
import type { Cut } from "./cuts";
import {
  activeWordIndex,
  canMerge,
  captionAt,
  editText,
  groupWords,
  linesForOutput,
  backgroundWordIds,
  inBackgroundBand,
  mergeWithNext,
  nudge,
  refreshLines,
  wordId,
  splitAtCuts,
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
    // lines: 0–0.85, 0.9–1.75, 1.8–2.05
    const out = nudge(lines, lines[1].id, -0.03, 0.02);
    expect(out[1].start).toBeCloseTo(0.87);
    expect(out[1].end).toBeCloseTo(1.77);
    expect(lines[1].start).toBeCloseTo(0.9);
  });
  it("nudge never moves a start before the previous line's end", () => {
    const out = nudge(lines, lines[1].id, -0.3, 0);
    expect(out[1].start).toBe(lines[0].end);
  });
  it("nudge never moves an end past the next line's start", () => {
    const out = nudge(lines, lines[0].id, 0, 0.3);
    expect(out[0].end).toBe(lines[1].start);
  });
  it("nudge never moves the first start below 0 or the last end past `maxEnd`", () => {
    expect(nudge(lines, lines[0].id, -0.5, 0)[0].start).toBe(0);
    expect(nudge(lines, lines[2].id, 0, 5, 2.5)[2].end).toBe(2.5);
  });
  it("nudge leaves an already-overlapping edge where it is instead of jumping it", () => {
    const overlapping = nudge(lines, lines[1].id, 0, 0); // no-op
    const legacy = overlapping.map((l, i) => (i === 1 ? { ...l, start: 0.8 } : l)); // starts before line 0 ends
    const out = nudge(legacy, lines[1].id, -0.1, 0);
    expect(out[1].start).toBe(0.8);
    expect(nudge(legacy, lines[1].id, 0.02, 0)[1].start).toBeCloseTo(0.82);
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

describe("captionAt (shared by preview and export)", () => {
  const lines = groupWords(seven, []); // 0–0.85, 0.9–1.75, 1.8–2.05
  it("finds the line on screen at source time t (start inclusive, end exclusive)", () => {
    expect(captionAt(lines, 0)?.id).toBe(lines[0].id);
    expect(captionAt(lines, 0.84)?.id).toBe(lines[0].id);
    expect(captionAt(lines, 0.85)).toBeNull();
    expect(captionAt(lines, 0.9)?.id).toBe(lines[1].id);
    expect(captionAt(lines, 2.05)).toBeNull();
    expect(captionAt([], 1)).toBeNull();
  });
  it("with overlapping lines (older saved edits) picks the later-starting one", () => {
    const legacy = lines.map((l, i) => (i === 1 ? { ...l, start: 0.5 } : l));
    expect(captionAt(legacy, 0.6)?.id).toBe(lines[1].id);
    expect(captionAt(legacy, 0.4)?.id).toBe(lines[0].id);
  });
});

describe("splitAtCuts (cuts changed after captions)", () => {
  // Two 3-word lines: a b c (0–1.05) and d e f (1.2–2.25); words 0.25 s long, 0.15 s apart.
  const words = ["a", "b", "c", "d", "e", "f"].map((t, i) => w(t, i * 0.4, i * 0.4 + 0.25));
  const lines = groupWords(words, []);

  it("leaves lines that no approved cut crosses untouched (edits and nudges kept)", () => {
    const edited = nudge(editText(lines, lines[0].id, "A B C"), lines[0].id, 0, 0.1);
    const out = splitAtCuts(edited, [cut(1.16, 1.19), cut(0.27, 0.38, "pending"), cut(0.3, 0.35, "declined")]);
    expect(out).toEqual(edited);
    expect(out[0]).toBe(edited[0]);
  });

  it("splits a line that now crosses an approved cut, at the cut, keeping edited words", () => {
    const edited = editText(lines, lines[0].id, "A B C");
    const out = splitAtCuts(edited, [cut(0.27, 0.38)]); // between "a" (ends 0.25) and "b" (starts 0.4)
    expect(out.map((l) => l.text)).toEqual(["A", "B C", "d e f"]);
    expect(out.map((l) => l.words.map((x) => x.text))).toEqual([["a"], ["b", "c"], ["d", "e", "f"]]);
    expect(out[0].id).toBe(lines[0].id);
    expect(out[1].start).toBeCloseTo(0.4);
    expect(out[2]).toBe(edited[1]);
    expect(new Set(out.map((l) => l.id)).size).toBe(3);
  });

  it("splits at every crossing cut and keeps a nudged outer start/end", () => {
    const nudged = nudge(lines, lines[1].id, -0.1, 0.1); // 1.1–2.35
    const out = splitAtCuts(nudged, [cut(1.47, 1.58), cut(1.87, 1.98)]);
    expect(out.slice(1).map((l) => l.text)).toEqual(["d", "e", "f"]);
    expect(out[1].start).toBeCloseTo(1.1);
    expect(out[3].end).toBeCloseTo(2.35);
  });

  it("an edited line whose word count changed keeps all its text on the first piece", () => {
    const edited = editText(lines, lines[0].id, "Hello");
    expect(splitAtCuts(edited, [cut(0.27, 0.38)]).slice(0, 2).map((l) => l.text)).toEqual(["Hello", "b c"]);
  });
});

describe("background words (quiet voices behind the main talker)", () => {
  const lw = (text: string, start: number, end: number, db?: number): Word => ({ text, start, end, ...(db === undefined ? {} : { db }) });
  // Main talker at -10 dB says a b c; 1 s later a background voice at -30 dB says x y; 1.35 s later d e f.
  const words = [
    lw("a", 0, 0.25, -10),
    lw("b", 0.4, 0.65, -10),
    lw("c", 0.8, 1.05, -11),
    lw("x", 2, 2.25, -30),
    lw("y", 2.4, 2.65, -29),
    lw("d", 4, 4.25, -10),
    lw("e", 4.4, 4.65, -10),
    lw("f", 4.8, 5.05, -10),
  ];
  const band = { silenceDb: -60, belowDb: -22 }; // main level -10 minus the 12 dB default; silence below -60
  const bg = backgroundWordIds(words, band);
  const ids = (ws: Word[]) => new Set(ws.map(wordId));

  it("the band: at or above the silence level and below the background level; no loudness or Off never", () => {
    expect(inBackgroundBand(lw("x", 0, 1, -22.01), band)).toBe(true);
    expect(inBackgroundBand(lw("x", 0, 1, -22), band)).toBe(false);
    expect(inBackgroundBand(lw("x", 0, 1, -60), band)).toBe(true);
    expect(inBackgroundBand(lw("x", 0, 1), band)).toBe(false);
    expect(inBackgroundBand(lw("x", 0, 1, -30), null)).toBe(false);
  });

  it("a word measured as silence is never background (soft speech, timings spilling into a pause)", () => {
    const ws = [lw("a", 0, 0.3, -10), lw("hm", 3, 3.3, -90), lw("b", 6, 6.3, -10)];
    expect(backgroundWordIds(ws, band).size).toBe(0);
  });

  it("a soft trailing word right after loud words stays the main talker's", () => {
    const ws = [lw("so", 0, 0.3, -10), lw("I", 0.35, 0.5, -10), lw("guess", 0.9, 1.2, -28)];
    expect(backgroundWordIds(ws, band).size).toBe(0);
    // Within 0.75 s before a main word counts too.
    expect(backgroundWordIds([lw("well", 0, 0.3, -28), lw("yes", 1.0, 1.3, -10)], band).size).toBe(0);
  });

  it("a lone quiet word 2 s from any main word is background", () => {
    const ws = [lw("a", 0, 0.3, -10), lw("psst", 2.3, 2.6, -30), lw("b", 4.6, 4.9, -10)];
    expect(backgroundWordIds(ws, band)).toEqual(ids([ws[1]]));
  });

  it("quiet words next to each other don't protect one another", () => {
    expect(bg).toEqual(ids([words[3], words[4]]));
  });

  it("pinned words are never background, and count as main for their neighbours", () => {
    expect(backgroundWordIds(words, band, ids([words[3]])).size).toBe(0);
  });

  it("groupWords leaves background words out of the lines", () => {
    expect(groupWords(words, [], undefined, bg).map((l) => l.text)).toEqual(["a b c", "d e f"]);
    expect(groupWords(words, []).map((l) => l.text)).toEqual(["a b c", "x y", "d e f"]);
  });

  it("refreshLines keeps the lines (and their edits) when the background words are unchanged", () => {
    const lines = editText(groupWords(words, [], undefined, bg), "l0", "A B C");
    expect(refreshLines(lines, words, [], bg)).toBe(lines);
  });

  it("refreshLines restores words that are no longer background, keeping other lines' edits", () => {
    const lines = editText(groupWords(words, [], undefined, bg), "l0", "A B C");
    const out = refreshLines(lines, words, [], new Set());
    expect(out.map((l) => l.text)).toEqual(["A B C", "x y", "d e f"]);
    expect(out[0]).toBe(lines[0]);
    expect(new Set(out.map((l) => l.id)).size).toBe(3);
  });

  it("refreshLines takes words that became background out of unedited lines (an empty line goes)", () => {
    const out = refreshLines(groupWords(words, []), words, [], bg);
    expect(out.map((l) => l.text)).toEqual(["a b c", "d e f"]);
  });

  it("refreshLines never takes words out of a line whose text the user edited", () => {
    const lines = editText(groupWords(words, []), "l2000", "X Y!");
    const out = refreshLines(lines, words, [], bg);
    expect(out.map((l) => l.text)).toEqual(["a b c", "X Y!", "d e f"]);
    expect(out[1]).toBe(lines[1]);
  });

  it("refreshLines regroups an unedited line that lost some words, and splits at new approved cuts", () => {
    const three = [words[2], words[3], words[4]];
    const mixed = groupWords(three, [], { maxWords: 3, maxDur: 3 });
    expect(refreshLines(mixed, three, [], ids([words[3], words[4]])).map((l) => l.text)).toEqual(["c"]);
    const lines = groupWords(words, [], undefined, bg);
    expect(refreshLines(lines, words, [cut(0.27, 0.38)], bg).map((l) => l.text)).toEqual(["a", "b c", "d e f"]);
  });
});
