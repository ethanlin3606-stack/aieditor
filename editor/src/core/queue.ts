import type { Cut } from "./cuts";
import type { CaptionLine, Word } from "./captions";

export type Step =
  | "queued"
  | "analyzing"
  | "review-cuts"
  | "transcribing"
  | "review-captions"
  | "exporting"
  | "done"
  | "failed";
export type HeavyStep = "analyzing" | "transcribing" | "exporting";

export type CaptionStyle = {
  preset: "bold-pop" | "highlight" | "clean";
  size: number; // % of height
  y: number; // 0..1
  color: string;
  accent: string;
};

export type Job = {
  key: string;
  name: string;
  size: number;
  step: Step;
  /** Heavy step this job is ready to run next (set on creation / after user submits a review). */
  pendingHeavy: HeavyStep | null;
  /** Heavy step that was running when the job failed, so retry can resume it. */
  failedStep?: HeavyStep;
  progress: number;
  error?: string;
  duration?: number;
  settings: { minPause: number; padding: number; sensitivity: number };
  cuts: Cut[];
  loudness?: number[];
  words?: Word[];
  lines?: CaptionLine[];
  style: CaptionStyle;
  needsFile: boolean;
};

export type JobEvent =
  | { type: "start" }
  | { type: "progress"; p: number }
  | { type: "finish"; payload: Partial<Job> }
  | { type: "fail"; message: string }
  | { type: "cancel" }
  | { type: "submitCuts" }
  | { type: "submitCaptions" }
  | { type: "skipCaptions" }
  | { type: "retry" };

type FileId = { name: string; size: number; lastModified: number };

export const jobKey = (f: FileId): string => `${f.name}|${f.size}|${f.lastModified}`;

export function newJob(f: FileId): Job {
  return {
    key: jobKey(f),
    name: f.name,
    size: f.size,
    step: "queued",
    pendingHeavy: "analyzing",
    progress: 0,
    settings: { minPause: 0.5, padding: 0.1, sensitivity: 0.5 },
    cuts: [],
    style: { preset: "bold-pop", size: 7, y: 0.8, color: "#ffffff", accent: "#ffd400" },
    needsFile: false,
  };
}

const HEAVY: HeavyStep[] = ["analyzing", "transcribing", "exporting"];
export const isHeavy = (s: Step): s is HeavyStep => (HEAVY as Step[]).includes(s);

/** The (non-heavy) step a job sits in before a given heavy step runs. */
export const stepBefore: Record<HeavyStep, Step> = {
  analyzing: "queued",
  transcribing: "review-cuts",
  exporting: "review-captions",
};

export function nextHeavy(jobs: Job[]): { job: Job; step: HeavyStep } | null {
  if (jobs.some((j) => isHeavy(j.step))) return null;
  for (const job of jobs) if (job.pendingHeavy) return { job, step: job.pendingHeavy };
  return null;
}

const bad = (job: Job, ev: string): never => {
  throw new Error(`Invalid transition: cannot ${ev} a job in step "${job.step}"`);
};

export function advance(job: Job, event: JobEvent): Job {
  const ev = event.type;
  switch (ev) {
    case "start": {
      const next = job.pendingHeavy;
      const okFrom = next === "exporting" ? job.step === "review-captions" || job.step === "review-cuts" : next && job.step === stepBefore[next];
      if (!next || !okFrom) return bad(job, ev);
      return { ...job, step: next, pendingHeavy: null, progress: 0, error: undefined };
    }
    case "progress":
      if (!isHeavy(job.step)) return bad(job, ev);
      return { ...job, progress: Math.min(1, Math.max(0, (event as { p: number }).p)) };
    case "finish": {
      const merged = { ...job, ...(event as { payload: Partial<Job> }).payload, progress: 0, pendingHeavy: null };
      if (job.step === "analyzing") return { ...merged, step: "review-cuts" };
      if (job.step === "transcribing") return { ...merged, step: "review-captions" };
      if (job.step === "exporting") return { ...merged, step: "done", progress: 1 };
      return bad(job, ev);
    }
    case "fail":
      if (!isHeavy(job.step)) return bad(job, ev);
      return { ...job, step: "failed", failedStep: job.step, error: (event as { message: string }).message, pendingHeavy: null };
    case "cancel":
      if (job.step === "analyzing") return { ...job, step: "queued", pendingHeavy: "analyzing", progress: 0 };
      if (job.step === "transcribing") return { ...job, step: "review-cuts", pendingHeavy: null, progress: 0 };
      if (job.step === "exporting") return { ...job, step: "review-captions", pendingHeavy: null, progress: 0, error: undefined };
      return bad(job, ev);
    case "submitCuts":
      if (job.step !== "review-cuts") return bad(job, ev);
      return { ...job, pendingHeavy: "transcribing" };
    case "submitCaptions":
      if (job.step !== "review-captions") return bad(job, ev);
      return { ...job, pendingHeavy: "exporting" };
    case "skipCaptions":
      if (job.step !== "review-cuts") return bad(job, ev);
      return { ...job, lines: [], pendingHeavy: "exporting" };
    case "retry": {
      if (job.step !== "failed" || !job.failedStep) return bad(job, ev);
      return { ...job, step: stepBefore[job.failedStep], pendingHeavy: job.failedStep, failedStep: undefined, error: undefined, progress: 0 };
    }
  }
}
