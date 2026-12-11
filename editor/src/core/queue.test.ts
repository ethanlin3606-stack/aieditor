import { describe, expect, it } from "vitest";
import {
  advance,
  backgroundBelowDb,
  backgroundWordCount,
  jobKey,
  newJob,
  nextHeavy,
  nothingToExport,
  rekey,
  restoreCandidate,
  withSettingDefaults,
  withWordGuard,
  type Job,
} from "./queue";

const f = (name: string, size = 100) => ({ name, size, lastModified: 1 });
const mk = (n: string) => newJob(f(n));
const reviewCuts = (n: string): Job => advance(advance(mk(n), { type: "start" }), { type: "finish", payload: { duration: 10 } });

describe("jobKey", () => {
  it("differs by size", () => {
    expect(jobKey(f("a.mp4", 1))).not.toBe(jobKey(f("a.mp4", 2)));
    expect(jobKey(f("a.mp4", 1))).toBe("a.mp4|1|1");
  });
});

describe("newJob", () => {
  it("has defaults", () => {
    const j = mk("a");
    expect(j.step).toBe("queued");
    expect(j.pendingHeavy).toBe("analyzing");
    expect(j.settings).toEqual({ minPause: 3.0, padding: 0.25, sensitivity: 0.5, background: 12 });
    expect(j.style).toEqual({ preset: "bold-pop", size: 7, y: 0.8, color: "#ffffff", accent: "#ffd400" });
    expect(j.needsFile).toBe(false);
  });
});

describe("nextHeavy", () => {
  it("only one heavy step at a time", () => {
    const a = mk("a");
    const b = mk("b");
    expect(nextHeavy([a, b])?.job.key).toBe(a.key);
    const running = advance(a, { type: "start" });
    expect(running.step).toBe("analyzing");
    expect(nextHeavy([running, b])).toBeNull();
  });
  it("a review job does not block the next job's analysis", () => {
    const a = reviewCuts("a");
    expect(a.step).toBe("review-cuts");
    const b = mk("b");
    expect(nextHeavy([a, b])).toEqual({ job: b, step: "analyzing" });
  });
  it("transcribing is ready only after submitCuts; skipCaptions goes to exporting", () => {
    const a = reviewCuts("a");
    expect(nextHeavy([a])).toBeNull();
    expect(nextHeavy([advance(a, { type: "submitCuts" })])?.step).toBe("transcribing");
    const s = advance(a, { type: "skipCaptions" });
    expect(s.lines).toEqual([]);
    expect(nextHeavy([s])?.step).toBe("exporting");
  });
  it("skips jobs that still need their file", () => {
    const a = { ...mk("a"), needsFile: true };
    const b = mk("b");
    expect(nextHeavy([a, b])?.job.key).toBe(b.key);
    expect(nextHeavy([a])).toBeNull();
  });
  it("removing the heavy job lets the next be picked", () => {
    const a = advance(mk("a"), { type: "start" });
    const b = mk("b");
    expect(nextHeavy([a, b])).toBeNull();
    expect(nextHeavy([b])?.job.key).toBe(b.key);
  });
  it("full pipeline to done", () => {
    let j = advance(reviewCuts("a"), { type: "submitCuts" });
    j = advance(j, { type: "start" });
    expect(j.step).toBe("transcribing");
    j = advance(j, { type: "finish", payload: { words: [] } });
    expect(j.step).toBe("review-captions");
    j = advance(advance(j, { type: "submitCaptions" }), { type: "start" });
    expect(j.step).toBe("exporting");
    expect(advance(j, { type: "finish", payload: {} }).step).toBe("done");
  });
});

describe("advance", () => {
  const exporting = () => {
    let j = advance(reviewCuts("a"), { type: "skipCaptions" });
    return advance(j, { type: "start" });
  };
  it("cancel exporting returns to review-captions without error", () => {
    const j = advance(exporting(), { type: "cancel" });
    expect(j.step).toBe("review-captions");
    expect(j.error).toBeUndefined();
    expect(j.pendingHeavy).toBeNull();
  });
  it("cancel analyzing requeues; cancel transcribing returns to review-cuts", () => {
    const an = advance(advance(mk("a"), { type: "start" }), { type: "cancel" });
    expect(an.step).toBe("queued");
    expect(an.pendingHeavy).toBe("analyzing");
    const tr = advance(advance(advance(reviewCuts("a"), { type: "submitCuts" }), { type: "start" }), { type: "cancel" });
    expect(tr.step).toBe("review-cuts");
    expect(tr.pendingHeavy).toBeNull();
  });
  it("fail then retry resumes the same step", () => {
    const failed = advance(exporting(), { type: "fail", message: "boom" });
    expect(failed.step).toBe("failed");
    expect(failed.error).toBe("boom");
    const r = advance(failed, { type: "retry" });
    expect(r.error).toBeUndefined();
    expect(nextHeavy([r])?.step).toBe("exporting");
    expect(advance(r, { type: "start" }).step).toBe("exporting");
  });
  it("progress clamps", () => {
    const j = advance(mk("a"), { type: "start" });
    expect(advance(j, { type: "progress", p: 2 }).progress).toBe(1);
    expect(advance(j, { type: "progress", p: -1 }).progress).toBe(0);
  });
  it("invalid transitions throw", () => {
    expect(() => advance(mk("a"), { type: "submitCuts" })).toThrow(/submitCuts/);
    expect(() => advance(mk("a"), { type: "progress", p: 0.5 })).toThrow();
    expect(() => advance(reviewCuts("a"), { type: "start" })).toThrow();
    expect(() => advance(mk("a"), { type: "retry" })).toThrow();
    expect(() => advance(mk("a"), { type: "cancel" })).toThrow();
  });
});

describe("back to cuts after captions", () => {
  const words = [
    { text: "a", start: 1, end: 1.3 },
    { text: "b", start: 1.6, end: 1.9 },
  ];
  const captions = () => {
    let j = advance(reviewCuts("a"), { type: "submitCuts" });
    j = advance(j, { type: "start" });
    return advance(j, { type: "finish", payload: { words, lines: [{ id: "l1000", words, text: "A B", start: 1, end: 1.9 }] } });
  };

  it("backToCuts returns to cut review keeping the words and lines", () => {
    const j = advance(captions(), { type: "backToCuts" });
    expect(j.step).toBe("review-cuts");
    expect(j.pendingHeavy).toBeNull();
    expect(j.words).toEqual(words);
    expect(j.lines?.[0].text).toBe("A B");
  });

  it("submitting cuts again goes straight to captions (no re-transcribe), splitting lines at new cuts", () => {
    const back = advance(captions(), { type: "backToCuts" });
    const cuts = [{ id: "c", start: 1.35, end: 1.55, state: "approved" as const, edited: false }];
    const j = advance({ ...back, cuts }, { type: "submitCuts" });
    expect(j.step).toBe("review-captions");
    expect(j.pendingHeavy).toBeNull();
    expect(nextHeavy([j])).toBeNull();
    expect(j.lines?.map((l) => l.text)).toEqual(["A", "B"]);
  });

  it("backToCuts applies the word guard to cuts that cover a word (e.g. saved before the guard)", () => {
    const covering = [{ id: "c", start: 1.2, end: 6, state: "approved" as const, edited: false }];
    const j = advance({ ...captions(), cuts: covering }, { type: "backToCuts" });
    // Shrunk to after "b" (1.9) plus padding 0.25; the 4.1 s left is over the 3 s min pause.
    expect(j.cuts).toHaveLength(1);
    expect(j.cuts[0].start).toBeCloseTo(2.15);
    expect(j.cuts[0].end).toBeCloseTo(6);
  });

  it("submitCuts with words applies the word guard before splitting lines", () => {
    const back = advance(captions(), { type: "backToCuts" });
    const covering = [{ id: "c", start: 1.2, end: 2, state: "approved" as const, edited: false }];
    const j = advance({ ...back, cuts: covering }, { type: "submitCuts" });
    // The pause after "b" (1.9 to the end, 10 s) qualifies: the cut shrinks to its part after "b",
    // padding reduced so 0.05 s is left.
    expect(j.cuts).toHaveLength(1);
    expect(j.cuts[0].start).toBeCloseTo(1.95);
    expect(j.cuts[0].end).toBeCloseTo(2);
    expect(j.lines?.map((l) => l.text)).toEqual(["A B"]);
  });

  it("backToCuts is only valid from caption review", () => {
    expect(() => advance(reviewCuts("a"), { type: "backToCuts" })).toThrow(/backToCuts/);
  });

  it("skipping captions from cut review keeps earlier caption edits on the job", () => {
    const back = advance(captions(), { type: "backToCuts" });
    expect(advance(back, { type: "skipCaptions" }).lines?.[0].text).toBe("A B");
  });
});

describe("no audio / nothing left to export", () => {
  const all = [{ id: "c", start: 0, end: 10, state: "approved" as const, edited: false }];

  it("nothingToExport is true only once analysed with every part cut", () => {
    expect(nothingToExport(mk("a"))).toBe(false);
    expect(nothingToExport(reviewCuts("a"))).toBe(false);
    expect(nothingToExport({ ...reviewCuts("a"), cuts: all })).toBe(true);
  });

  it("an all-cut job can't go on to captions or export", () => {
    const j = { ...reviewCuts("a"), cuts: all };
    expect(() => advance(j, { type: "submitCuts" })).toThrow(/submitCuts/);
    expect(() => advance(j, { type: "skipCaptions" })).toThrow(/skipCaptions/);
    const captions = { ...j, step: "review-captions" as const };
    expect(() => advance(captions, { type: "submitCaptions" })).toThrow(/submitCaptions/);
  });

  it("a job without audio can't be transcribed but can skip captions to export", () => {
    const j = advance(advance(mk("a"), { type: "start" }), { type: "finish", payload: { duration: 3, hasAudio: false } });
    expect(j.hasAudio).toBe(false);
    expect(() => advance(j, { type: "submitCuts" })).toThrow(/submitCuts/);
    expect(advance(j, { type: "skipCaptions" }).pendingHeavy).toBe("exporting");
  });
});

describe("restoreCandidate (phone pickers rewrite lastModified)", () => {
  const waiting = (name: string, size: number, lastModified: number): Job => ({ ...newJob({ name, size, lastModified }), needsFile: true });
  const picked = { name: "clip.mp4", size: 500, lastModified: 999 };

  it("offers the one waiting job with the same name and size", () => {
    const j = waiting("clip.mp4", 500, 1);
    expect(restoreCandidate([mk("other"), j], picked)).toBe(j);
  });
  it("offers nothing when the exact key exists (that is a plain re-add)", () => {
    expect(restoreCandidate([waiting("clip.mp4", 500, 999), waiting("clip.mp4", 500, 1)], picked)).toBeNull();
  });
  it("offers nothing for a different size or name, or a job that isn't waiting for its file", () => {
    expect(restoreCandidate([waiting("clip.mp4", 501, 1)], picked)).toBeNull();
    expect(restoreCandidate([waiting("Clip.mp4", 500, 1)], picked)).toBeNull();
    expect(restoreCandidate([{ ...waiting("clip.mp4", 500, 1), needsFile: false }], picked)).toBeNull();
  });
  it("offers nothing when two waiting jobs match (ambiguous)", () => {
    expect(restoreCandidate([waiting("clip.mp4", 500, 1), waiting("clip.mp4", 500, 2)], picked)).toBeNull();
  });
  it("rekey moves the saved work to the new file's key", () => {
    const j = waiting("clip.mp4", 500, 1);
    const r = rekey(j, picked);
    expect(r.key).toBe(jobKey(picked));
    expect({ ...r, key: j.key }).toEqual(j);
  });
});

describe("withWordGuard", () => {
  it("returns the same job without words", () => {
    const j = { ...reviewCuts("a"), cuts: [{ id: "c", start: 0, end: 10, state: "approved" as const, edited: false }] };
    expect(withWordGuard(j)).toBe(j);
  });
  it("uses the job's min pause and padding", () => {
    const j: Job = {
      ...reviewCuts("a"),
      settings: { minPause: 1, padding: 0.1, sensitivity: 0.5, background: 12 },
      words: [{ text: "x", start: 2, end: 2.5 }],
      cuts: [{ id: "c", start: 1, end: 5, state: "pending", edited: false }],
    };
    const out = withWordGuard(j);
    expect(out.cuts[0].start).toBeCloseTo(2.6);
    expect(out.cuts[0].end).toBeCloseTo(5);
  });
  it("keeps the job object when no cut covers a word", () => {
    const j: Job = { ...reviewCuts("a"), words: [{ text: "x", start: 2, end: 2.5 }], cuts: [{ id: "c", start: 3, end: 7, state: "pending", edited: false }] };
    expect(withWordGuard(j)).toBe(j);
  });
});

describe("background voices", () => {
  // Main talker at -10 dB; a background word at -30 dB sits in the pause between "a" and "b".
  const words = [
    { text: "a", start: 1, end: 1.3, db: -10 },
    { text: "x", start: 3, end: 3.3, db: -30 },
    { text: "b", start: 6, end: 6.3, db: -10 },
  ];
  const withWords = (background: number | null): Job => ({
    ...reviewCuts("a"),
    mainDb: -10,
    settings: { ...reviewCuts("a").settings, background },
    words,
    cuts: [{ id: "c", start: 1.55, end: 5.75, state: "pending", edited: false }],
  });

  it("saved jobs without the setting get the default (12 dB); others keep theirs", () => {
    const old = { ...mk("a"), settings: { minPause: 1, padding: 0.1, sensitivity: 0.2 } } as unknown as Job;
    expect(withSettingDefaults(old).settings).toEqual({ minPause: 1, padding: 0.1, sensitivity: 0.2, background: 12 });
    const off = { ...mk("a"), settings: { ...mk("a").settings, background: null } };
    expect(withSettingDefaults(off)).toBe(off);
  });

  it("the background level is the main level minus the setting; Off or no main level gives null", () => {
    expect(backgroundBelowDb(withWords(12))).toBe(-22);
    expect(backgroundBelowDb(withWords(null))).toBeNull();
    expect(backgroundBelowDb({ ...withWords(12), mainDb: undefined })).toBeNull();
  });

  it("the word guard ignores background words", () => {
    expect(withWordGuard(withWords(12)).cuts[0]).toMatchObject({ start: 1.55, end: 5.75 });
    // Off: "x" is speech; the cut shrinks to the pause after it (padding kept).
    expect(withWordGuard(withWords(null)).cuts[0].start).toBeCloseTo(3.55);
  });

  it("counts the words left out of the captions", () => {
    expect(backgroundWordCount(withWords(12))).toBe(1);
    expect(backgroundWordCount(withWords(null))).toBe(0);
  });

  it("captions leave background words out; lowering the setting after Back to cuts restores them", () => {
    let j = advance(withWords(12), { type: "submitCuts" }); // has words: straight to captions
    expect(j.lines?.map((l) => l.text)).toEqual(["a", "b"]);
    j = advance(j, { type: "backToCuts" });
    j = advance({ ...j, settings: { ...j.settings, background: 30 }, cuts: [] }, { type: "submitCuts" });
    expect(j.lines?.map((l) => l.text)).toEqual(["a", "x", "b"]);
    expect(j.words).toEqual(words); // never dropped from the job
  });
});
