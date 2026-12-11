import { guardWords, outputDuration, type Cut } from "./cuts";
import { foregroundWords, groupWords, isBackgroundWord, refreshLines, type CaptionLine, type Word } from "./captions";
import type { Range } from "./types";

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

/**
 * `background`: sound this many dB below the main talker is "background voices" (6–30), or null (Off).
 */
export type Settings = { minPause: number; padding: number; sensitivity: number; background: number | null };

export const DEFAULT_BACKGROUND = 12;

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
  /** False when analysis found no (decodable) audio track: nothing to cut or caption. Unset before analysis. */
  hasAudio?: boolean;
  settings: Settings;
  cuts: Cut[];
  /**
   * The main talker's level (dBFS) at the current sensitivity, from the analysis. Saved, so background
   * words are still known after a reload, when the loudness windows aren't in memory.
   */
  mainDb?: number;
  loudness?: number[];
  words?: Word[];
  /** Source-time ranges transcription had to skip (audio that couldn't be read or transcribed): no captions there. */
  skipped?: Range[];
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
  | { type: "backToCuts" }
  | { type: "submitCaptions" }
  | { type: "skipCaptions" }
  | { type: "retry" };

type FileId = { name: string; size: number; lastModified: number };

export const jobKey = (f: FileId): string => `${f.name}|${f.size}|${f.lastModified}`;

/**
 * A re-added file with no exactly matching saved job: the one job still waiting for its file
 * (needsFile) with the same name and size, or null (none, or more than one). Phone pickers often give
 * a file a new lastModified on every pick, so the exact key never matches there. The caller asks the
 * user before reusing it, so a different file with the same name and size never inherits work silently.
 */
export function restoreCandidate(jobs: Job[], f: FileId): Job | null {
  if (jobs.some((j) => j.key === jobKey(f))) return null;
  const same = jobs.filter((j) => j.needsFile && j.name === f.name && j.size === f.size);
  return same.length === 1 ? same[0] : null;
}

/** The job's saved work under the new file's key. */
export function rekey(job: Job, f: FileId): Job {
  return { ...job, key: jobKey(f) };
}

export function newJob(f: FileId): Job {
  return {
    key: jobKey(f),
    name: f.name,
    size: f.size,
    step: "queued",
    pendingHeavy: "analyzing",
    progress: 0,
    settings: { minPause: 3.0, padding: 0.25, sensitivity: 0.5, background: DEFAULT_BACKGROUND },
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
  for (const job of jobs) if (job.pendingHeavy && !job.needsFile) return { job, step: job.pendingHeavy };
  return null;
}

/** True once analysed with every part cut: there is nothing to caption or export. */
export function nothingToExport(job: Job): boolean {
  return job.duration !== undefined && outputDuration(job.cuts, job.duration) <= 0;
}

/** A job saved before a setting existed gets its default (same object when nothing is missing). */
export function withSettingDefaults(job: Job): Job {
  if (job.settings.background !== undefined) return job;
  return { ...job, settings: { ...job.settings, background: DEFAULT_BACKGROUND } };
}

/** Below this loudness a word is background (main level minus the setting); null when Off or unknown. */
export function backgroundBelowDb(job: Job): number | null {
  const bg = job.settings.background === undefined ? DEFAULT_BACKGROUND : job.settings.background;
  return bg === null || job.mainDb === undefined ? null : job.mainDb - bg;
}

/** The job's words that aren't background: what captions show and what the word guard protects. */
export function mainWords(job: Job): Word[] {
  return foregroundWords(job.words ?? [], backgroundBelowDb(job));
}

/** How many of the job's words are background voices (kept on the job, left out of the captions). */
export function backgroundWordCount(job: Job): number {
  const below = backgroundBelowDb(job);
  return (job.words ?? []).filter((w) => isBackgroundWord(w, below)).length;
}

/**
 * The word guard for a job with words: no cut covers a word (see guardWords; the job's min pause and
 * padding apply). Background words don't count. Returns the same object when nothing changes.
 */
export function withWordGuard(job: Job): Job {
  if (!job.words?.length) return job;
  const cuts = guardWords(job.cuts, mainWords(job), job.settings.minPause, job.settings.padding, job.duration);
  return cuts.length === job.cuts.length && cuts.every((c, i) => c === job.cuts[i]) ? job : { ...job, cuts };
}

const bad = (job: Job, ev: string): never => {
  throw new Error(`Invalid transition: cannot ${ev} a job in step "${job.step}"`);
};

export function advance(job: Job, event: JobEvent): Job {
  const ev = event.type;
  switch (event.type) {
    case "start": {
      const next = job.pendingHeavy;
      const okFrom = next === "exporting" ? job.step === "review-captions" || job.step === "review-cuts" : next && job.step === stepBefore[next];
      if (!next || !okFrom) return bad(job, ev);
      return { ...job, step: next, pendingHeavy: null, progress: 0, error: undefined };
    }
    case "progress":
      if (!isHeavy(job.step)) return bad(job, ev);
      return { ...job, progress: Math.min(1, Math.max(0, event.p)) };
    case "finish": {
      const merged = { ...job, ...event.payload, progress: 0, pendingHeavy: null };
      if (job.step === "analyzing") return { ...merged, step: "review-cuts" };
      if (job.step === "transcribing") return { ...merged, step: "review-captions" };
      if (job.step === "exporting") return { ...merged, step: "done", progress: 1 };
      return bad(job, ev);
    }
    case "fail":
      if (!isHeavy(job.step)) return bad(job, ev);
      return { ...job, step: "failed", failedStep: job.step, error: event.message, pendingHeavy: null };
    case "cancel":
      if (job.step === "analyzing") return { ...job, step: "queued", pendingHeavy: "analyzing", progress: 0 };
      if (job.step === "transcribing") return { ...job, step: "review-cuts", pendingHeavy: null, progress: 0 };
      if (job.step === "exporting") return { ...job, step: "review-captions", pendingHeavy: null, progress: 0, error: undefined };
      return bad(job, ev);
    case "submitCuts":
      if (job.step !== "review-cuts" || job.hasAudio === false || nothingToExport(job)) return bad(job, ev);
      // Already transcribed (back from captions): the words cover the whole original timeline, so no
      // re-transcribe; lines that now cross a cut are split there, the rest keep their edits. Words that
      // became background (or stopped being so) leave (or rejoin) the lines.
      if (job.words) {
        const guarded = withWordGuard(job);
        const below = backgroundBelowDb(job);
        const lines = job.lines ? refreshLines(job.lines, job.words, guarded.cuts, below) : groupWords(job.words, guarded.cuts, undefined, below);
        return { ...guarded, step: "review-captions", pendingHeavy: null, lines };
      }
      return { ...job, pendingHeavy: "transcribing" };
    case "backToCuts":
      if (job.step !== "review-captions") return bad(job, ev);
      return withWordGuard({ ...job, step: "review-cuts", pendingHeavy: null });
    case "submitCaptions":
      if (job.step !== "review-captions" || nothingToExport(job)) return bad(job, ev);
      return { ...job, pendingHeavy: "exporting" };
    case "skipCaptions":
      if (job.step !== "review-cuts" || nothingToExport(job)) return bad(job, ev);
      // Caption lines from an earlier pass (back from captions) are kept, unused, for a later return.
      return { ...job, lines: job.lines ?? [], pendingHeavy: "exporting" };
    case "retry": {
      if (job.step !== "failed" || !job.failedStep) return bad(job, ev);
      return { ...job, step: stepBefore[job.failedStep], pendingHeavy: job.failedStep, failedStep: undefined, error: undefined, progress: 0 };
    }
  }
}
