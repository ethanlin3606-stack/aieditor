import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { advance, newJob } from "../core/queue";
import { deleteJob, flushSaves, loadJobs, saveJob } from "./db";

const job = (n: string) => newJob({ name: n, size: 1, lastModified: 1 });

beforeEach(async () => {
  for (const j of await loadJobs()) await deleteJob(j.key);
  await flushSaves();
});

describe("db", () => {
  it("round-trips cuts, lines, style with needsFile true", async () => {
    const j = {
      ...job("a"),
      step: "review-cuts" as const,
      pendingHeavy: null,
      cuts: [{ id: "c1", start: 1, end: 2, state: "approved" as const, edited: true }],
      lines: [{ id: "l1", words: [{ text: "hi", start: 0, end: 1 }], text: "hi", start: 0, end: 1 }],
      style: { preset: "clean" as const, size: 5, y: 0.5, color: "#000000", accent: "#ff0000" },
    };
    saveJob(j);
    await flushSaves();
    const [l] = await loadJobs();
    expect(l.needsFile).toBe(true);
    expect(l.cuts).toEqual(j.cuts);
    expect(l.lines).toEqual(j.lines);
    expect(l.style).toEqual(j.style);
    expect(l.step).toBe("review-cuts");
  });
  it("debounces 500ms per key, latest wins", async () => {
    vi.useFakeTimers();
    try {
      saveJob({ ...job("a"), progress: 0.1 });
      saveJob({ ...job("a"), progress: 0.9 });
      await vi.advanceTimersByTimeAsync(400);
      vi.useRealTimers();
      expect(await loadJobs()).toHaveLength(0);
      vi.useFakeTimers();
      await vi.advanceTimersByTimeAsync(200);
      vi.useRealTimers();
      await flushSaves();
      const l = await loadJobs();
      expect(l).toHaveLength(1);
      expect(l[0].progress).toBe(0.9);
    } finally {
      vi.useRealTimers();
    }
  });
  it("resets interrupted heavy steps on load", async () => {
    saveJob(advance(job("a"), { type: "start" }));
    await flushSaves();
    const [l] = await loadJobs();
    expect(l.step).toBe("queued");
    expect(l.pendingHeavy).toBe("analyzing");
    expect(l.progress).toBe(0);
  });
  it("deleteJob removes and cancels pending save", async () => {
    const a = job("a");
    saveJob(a);
    await deleteJob(a.key);
    await flushSaves();
    expect(await loadJobs()).toHaveLength(0);
  });
});
