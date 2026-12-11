import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { advance, newJob } from "../core/queue";
import { deleteJob, flushSaves, loadJobs, onSaveError, saveJob as save } from "./db";
import type { Job } from "../core/queue";

const saveJob = (j: Job) => save(j, { revive: true });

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
  it("a job saved before the Background voices setting loads with the default; Off stays Off", async () => {
    const old = { ...job("a"), settings: { minPause: 1, padding: 0.1, sensitivity: 0.5 } } as unknown as Job;
    saveJob(old);
    saveJob({ ...job("b"), settings: { ...job("b").settings, background: null } });
    await flushSaves();
    const loaded = await loadJobs();
    expect(loaded.find((j) => j.name === "a")?.settings).toEqual({ minPause: 1, padding: 0.1, sensitivity: 0.5, background: 12 });
    expect(loaded.find((j) => j.name === "b")?.settings.background).toBeNull();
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

  it("reports failed writes via onSaveError and flushSaves rejects", async () => {
    const cb = vi.fn();
    const off = onSaveError(cb);
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const bad = { ...job("bad"), loudness: (() => 1) as unknown as number[] };
    saveJob(bad);
    await expect(flushSaves()).rejects.toBeDefined();
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb.mock.calls[0][1]).toBe(bad.key);
    expect(err).toHaveBeenCalled();
    off();
    err.mockRestore();
    await flushSaves(); // failures were consumed
  });
  it("ignores late saves after deleteJob until revived", async () => {
    const a = job("a");
    saveJob(a);
    await flushSaves();
    await deleteJob(a.key);
    save({ ...a, progress: 0.5 });
    await flushSaves();
    expect(await loadJobs()).toHaveLength(0);
    save(a, { revive: true });
    await flushSaves();
    expect(await loadJobs()).toHaveLength(1);
  });
});
