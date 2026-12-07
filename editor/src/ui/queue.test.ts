import { describe, expect, it } from "vitest";
import { newJob, type Job } from "../core/queue";
import { nextNeedingUser } from "./queue";

const job = (name: string, patch: Partial<Job> = {}): Job => ({
  ...newJob({ name, size: 1, lastModified: 1 }),
  ...patch,
});

describe("nextNeedingUser", () => {
  it("picks the next job after the current one that waits on the user, wrapping around", () => {
    const jobs = [
      job("a", { step: "review-cuts", pendingHeavy: null }),
      job("b", { step: "done", pendingHeavy: null }),
      job("c", { step: "analyzing", pendingHeavy: null }),
      job("d", { step: "review-captions", pendingHeavy: null }),
    ];
    expect(nextNeedingUser(jobs, jobs[1].key)?.name).toBe("d");
    expect(nextNeedingUser(jobs, jobs[3].key)?.name).toBe("a");
  });
  it("skips the current job, jobs already queued for heavy work, and returns null when none waits", () => {
    const jobs = [
      job("a", { step: "done", pendingHeavy: null }),
      job("b", { step: "review-captions", pendingHeavy: "exporting" }),
      job("c", { step: "review-cuts", pendingHeavy: "transcribing" }),
    ];
    expect(nextNeedingUser(jobs, jobs[0].key)).toBeNull();
    expect(nextNeedingUser([job("x", { step: "review-cuts", pendingHeavy: null })], "x|1|1")).toBeNull();
  });
  it("counts jobs that need their file re-added", () => {
    const jobs = [job("a", { step: "done" }), job("b", { step: "queued", needsFile: true })];
    expect(nextNeedingUser(jobs, jobs[0].key)?.name).toBe("b");
  });
});
