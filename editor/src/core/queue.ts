import { guardWords, outputDuration, type Cut } from "./cuts";
import { backgroundWordIds, groupWords, refreshLines, wordId, type CaptionLine, type Word, type WordBand } from "./captions";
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
  /** The silence level (dBFS) at the current sensitivity, saved with mainDb: a word below it is never background. */
  silenceDb?: number;
  /** Start times of background words the user chose to keep: shown in captions and protected by the word guard. */
  keptWords?: number[];
  /**
   * Set when a re-read measured the words of a job transcribed before background detection existed:
   * its words are not classified until the user moves the Background voices slider on this job.
   */
  bgWordsPaused?: boolean;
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

/** The loudness band of possible background words for this job; null when Off, paused or not yet known. */
export function wordBand(job: Job): WordBand | null {
  const bg = job.settings.background === undefined ? DEFAULT_BACKGROUND : job.settings.background;
  if (bg === null || job.bgWordsPaused || job.mainDb === undefined || job.silenceDb === undefined) return null;
  return { silenceDb: job.silenceDb, belowDb: job.mainDb - bg };
}

/** Words that are never background: kept by the user, or in a caption line whose text the user edited. */
function pinnedIds(job: Job): Set<string> {
  const kept = new Set(job.keptWords ?? []);
  const ids = new Set((job.words ?? []).filter((w) => kept.has(w.start)).map(wordId));
  for (const l of job.lines ?? []) if (l.text !== l.words.map((w) => w.text).join(" ")) for (const w of l.words) ids.add(wordId(w));
  return ids;
}

/** Ids of the job's background words (see backgroundWordIds): left out of captions, ignored by the guard. */
export function backgroundIds(job: Job): Set<string> {
  if (!job.words?.length) return new Set();
  return backgroundWordIds(job.words, wordBand(job), pinnedIds(job));
}

/** The job's words that aren't background: what captions show and what the word guard protects. */
export function mainWords(job: Job): Word[] {
  const bg = backgroundIds(job);
  return (job.words ?? []).filter((w) => !bg.has(wordId(w)));
}

/** The job's background words in time order (kept on the job, left out of the captions). */
export function backgroundWords(job: Job): Word[] {
  const bg = backgroundIds(job);
  return (job.words ?? []).filter((w) => bg.has(wordId(w))).sort((a, b) => a.start - b.start);
}

/**
 * Keeps background words (by start time): pinned on the job, so they show in the captions and the word
 * guard protects them; cuts are re-guarded and the lines refreshed around them.
 */
export function keepWords(job: Job, starts: number[]): Job {
  const keptWords = [...new Set([...(job.keptWords ?? []), ...starts])].sort((a, b) => a - b);
  const guarded = withWordGuard({ ...job, keptWords });
  if (!guarded.words || !guarded.lines) return guarded;
  return { ...guarded, lines: refreshLines(guarded.lines, guarded.words, guarded.cuts, backgroundIds(guarded)) };
}

/**
 * Words measured by a re-read. A job whose words had no loudness (transcribed before background
 * detection) is paused: nothing in its captions changes until the user moves the Background voices
 * slider. `paused` says a notice is due.
 */
export function withMeasuredWords(job: Job, measured: Word[]): { job: Job; paused: boolean } {
  const paused = !job.bgWordsPaused && !!job.words?.length && job.words.some((w) => w.db === undefined);
  return { job: { ...job, words: measured, ...(paused ? { bgWordsPaused: true } : {}) }, paused };
}

/**
 * Settings changed by the sliders, with the levels for them. Moving Background voices turns detection on
 * for a paused job; the other sliders leave it as it is.
 */
export function withSettings(job: Job, patch: Partial<Settings>, levels: { mainDb?: number; silenceDb?: number }): Job {
  const next: Job = { ...job, settings: { ...job.settings, ...patch }, mainDb: levels.mainDb, silenceDb: levels.silenceDb };
  if ("background" in patch) delete next.bgWordsPaused;
  return next;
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
        const bg = backgroundIds(guarded);
        const lines = job.lines ? refreshLines(job.lines, job.words, guarded.cuts, bg) : groupWords(job.words, guarded.cuts, undefined, bg);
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
