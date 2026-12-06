import { describe, expect, it } from "vitest";
import { advance, jobKey, newJob, nextHeavy, type Job } from "./queue";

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
    expect(j.settings).toEqual({ minPause: 0.5, padding: 0.1, sensitivity: 0.5 });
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
