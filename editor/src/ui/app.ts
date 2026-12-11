// The app: mode check, queue state, the heavy-step scheduler, autosave wiring and the editor panel.
import { checkLightCap, decideMode, type Caps, type Mode } from "../core/capabilities";
import { groupWords } from "../core/captions";
import { guardChanges, guardWords, outputDuration, proposeCuts, reproposeCuts } from "../core/cuts";
import {
  advance,
  jobKey,
  newJob,
  nextHeavy,
  nothingToExport,
  backgroundIds,
  keepWords,
  mainWords,
  withMeasuredWords,
  rekey,
  restoreCandidate,
  type HeavyStep,
  type Job,
  withWordGuard,
  type JobEvent,
} from "../core/queue";
import { quietRanges, silenceAnalysis, talkerLevels, withLoudness, type SilenceAnalysis } from "../core/silence";
import { transcribe } from "../asr/client";
import { openInput } from "../media/analyze";
import { detectCaps } from "../media/caps";
import { AUDIO_DIR, audioCacheName, clearTemps, removeTemp, tempFile } from "../media/tempFiles";
import { analyze, exportVideo, type ExportTarget } from "../media/client";
import { deleteJob, flushSaves, loadJobs, onSaveError, saveJob } from "../store/db";
import { CaptionReview, trackAsr, type AsrState } from "./captionReview";
import { ALL_CUT, CutReview, guardNotice, type AnalysisData } from "./cutReview";
import { errorText, h } from "./dom";
import { ExportView, outputName, pickTarget, type ExportResult } from "./exportView";
import { Player } from "./player";
import { jobStatus, nextNeedingUser, QueueView } from "./queue";

/** What a heavy-step runner gets. `progress` is ignored once the run is cancelled or its job removed. */
export type RunCtx = { job: Job; file: File; signal: AbortSignal; progress: (p: number) => void };
/** Runs one heavy step and resolves with the fields to merge into the job on "finish". */
export type Runner = (ctx: RunCtx) => Promise<Partial<Job>>;

type Running = { key: string; step: HeavyStep; ctrl: AbortController };
/** A restored job re-reading its audio (heavy, one at a time) while its review stays open. */
type Reread = { progress: number; error?: string };
/** Where an export goes and whether it has captions. Memory only: file handles are not saved. */
type ExportReq = { target: ExportTarget; captions: boolean; startedAt: number | null };
/** Audio caches another tab may still want are left alone at startup for this long. */
const AUDIO_CACHE_MAX_AGE_MS = 24 * 3600 * 1000;
type EditorKind = "refile" | "wait" | "review" | "captions" | "export" | "failed";
type Editor = {
  key: string;
  kind: EditorKind;
  el: HTMLElement;
  head: (job: Job) => void;
  patch: (job: Job) => void;
  review?: CutReview;
  captions?: CaptionReview;
  /** This screen has shown the job's word-guard notice (it is cleared when the screen goes). */
  shownGuard?: boolean;
};

/** Told once when a re-read measured the words of a job transcribed before background detection existed. */
export const BG_PAUSED = "Background-voice detection is off for this video's captions until you move the Background voices slider.";

const VIDEO_EXT = /\.(mp4|m4v|mov|webm|mkv)$/i;
const isVideo = (f: File) => f.type.startsWith("video/") || VIDEO_EXT.test(f.name);

export async function startApp(root: HTMLElement): Promise<void> {
  let caps: Caps;
  try {
    caps = await detectCaps();
  } catch {
    caps = { webcodecsDecode: false, avc: false, vp9: false, aac: false, opus: false, fsAccess: false, webgpu: false };
  }
  const mode = decideMode(caps);
  if (mode.kind === "unsupported") {
    root.replaceChildren(
      h(
        "div",
        { class: "unsupported", role: "alert" },
        h("h1", {}, "Open this page in desktop Chrome or Edge"),
        h("p", {}, "This browser can't edit video on your device, so the cutter can't run here."),
        h("p", {}, mode.reason ?? ""),
      ),
    );
    root.dataset.ready = "";
    return;
  }
  await new App(root, mode, caps).init();
}

class App {
  private jobs: Job[] = [];
  private readonly files = new Map<string, File>();
  private readonly urls = new Map<string, string>();
  /** Latest loudness per job (kept out of Job/IndexedDB: it's large). */
  private readonly analyses = new Map<string, AnalysisData>();
  /** File durations probed on add (light mode), for the output cap before analysis. */
  private readonly fileDur = new Map<string, number>();
  private selected: string | null = null;
  private running: Running | null = null;
  /** Restored jobs in review whose loudness must be re-read before the sliders work again. */
  private readonly rereads = new Map<string, Reread>();
  /** Speech-model progress per transcribing job (max so far per phase). */
  private readonly asr = new Map<string, AsrState>();
  private readonly exportReqs = new Map<string, ExportReq>();
  private readonly results = new Map<string, ExportResult>();
  /** Approved or adjusted cuts the word guard shortened or removed, per job, until a screen has shown it. */
  private readonly guardNotes = new Map<string, number>();
  private editor: Editor | null = null;
  private player: { key: string; player: Player } | null = null;
  private readonly queue: QueueView;
  private readonly main: HTMLElement;
  private readonly banners: HTMLElement;
  private readonly flash: HTMLElement;

  /** Heavy steps this build can run. */
  private readonly runners: Partial<Record<HeavyStep, Runner>> = {
    analyzing: (ctx) => this.runAnalysis(ctx),
    transcribing: (ctx) => this.runTranscription(ctx),
    exporting: (ctx) => this.runExport(ctx),
  };

  constructor(
    private readonly root: HTMLElement,
    private readonly mode: Mode,
    private readonly caps: Caps,
  ) {
    this.queue = new QueueView(
      (key) => this.select(key),
      (files) => void this.addFiles(files),
    );
    this.banners = h("div", { class: "banners", role: "alert" });
    this.flash = h("div", { class: "notice", hidden: true, role: "status" });
    this.main = h("main", { class: "main" });
    const modeText =
      mode.kind === "light"
        ? `Light mode · exports up to ${Math.round((mode.maxOutputSec ?? 0) / 60)} min`
        : "Runs on this device · nothing is uploaded";
    root.replaceChildren(
      h(
        "div",
        { class: "shell" },
        h("header", { class: "topbar" }, h("span", { class: "brand" }, "Dead-space cutter"), h("span", { class: "mode" }, modeText)),
        this.queue.el,
        h("div", { class: "main-col" }, this.banners, this.flash, this.main),
      ),
    );
  }

  async init(): Promise<void> {
    onSaveError((err) => this.banner(`Your changes couldn't be saved on this device: ${errorText(err)}`));
    const flush = () => void flushSaves().catch(() => undefined); // failures are reported via onSaveError
    window.addEventListener("pagehide", flush);
    // Light-mode exports live in OPFS until shared; one only downloaded is removed when the page goes
    // (best effort) or, failing that, at the next start.
    window.addEventListener("pagehide", () => {
      for (const r of this.results.values()) if (r.kind === "buffer" && r.temp) void removeTemp(r.temp);
    });
    void clearTemps();
    // Audio caches (media/audioCache) of jobs removed or finished elsewhere, or left by a crash. Only old
    // ones: a newer one may belong to another open tab between its analysis and its transcription.
    void clearTemps({ dir: AUDIO_DIR, olderThanMs: AUDIO_CACHE_MAX_AGE_MS });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") flush();
    });
    this.bindDrop();
    document.addEventListener("keydown", (e) => this.onKey(e));
    try {
      this.jobs = await loadJobs();
    } catch (err) {
      this.banner(`Saved work couldn't be loaded on this device: ${errorText(err)}`);
    }
    this.selected = this.jobs[0]?.key ?? null;
    this.render();
    this.root.dataset.ready = "";
    this.schedule();
  }

  // ---------- state ----------

  private get(key: string): Job | undefined {
    return this.jobs.find((j) => j.key === key);
  }

  /** Replace a job, autosave it, re-render and let the scheduler look for work. */
  private commit(job: Job, opts: { revive?: boolean } = {}): void {
    const i = this.jobs.findIndex((j) => j.key === job.key);
    const prev = this.jobs[i];
    // Once there are words, no cut may cover one: checked whenever the cuts, words or settings change
    // (edits, re-proposals, a re-read), not on every caption keystroke.
    if (
      !prev ||
      prev.cuts !== job.cuts ||
      prev.words !== job.words ||
      prev.settings !== job.settings ||
      prev.keptWords !== job.keptWords ||
      prev.bgWordsPaused !== job.bgWordsPaused ||
      prev.mainDb !== job.mainDb ||
      prev.silenceDb !== job.silenceDb
    ) {
      const before = job.cuts;
      job = withWordGuard(job);
      this.noteGuard(job.key, guardChanges(before, job.cuts));
    }
    if (i < 0) this.jobs.push(job);
    else this.jobs[i] = job;
    saveJob(job, opts);
    this.render();
    this.schedule();
  }

  /** advance() that reports instead of throwing (an invalid transition must not kill the app). */
  private apply(key: string, ev: JobEvent): void {
    const job = this.get(key);
    if (!job) return;
    try {
      const next = advance(job, ev);
      // Only the word guard changes approved or adjusted cuts in a transition (entering captions, back to cuts).
      this.noteGuard(key, guardChanges(job.cuts, next.cuts));
      this.commit(next);
    } catch (err) {
      console.warn(err);
    }
  }

  private noteGuard(key: string, n: number): void {
    if (n > 0) this.guardNotes.set(key, (this.guardNotes.get(key) ?? 0) + n);
  }

  private select(key: string): void {
    this.selected = key;
    this.render();
  }

  /** Light mode, once analysed: the output-length gate (blocks "Next: captions" while over the cap). */
  private capMessage(job: Job): string | null {
    if (this.mode.maxOutputSec === null || job.duration === undefined) return null;
    return checkLightCap(this.mode, outputDuration(job.cuts, job.duration));
  }

  /** Light mode, before analysis: an early warning from the input length. Not a gate: pauses may bring it under. */
  private capWarning(job: Job): string | null {
    const cap = this.mode.maxOutputSec;
    const d = this.fileDur.get(job.key);
    if (cap === null || job.duration !== undefined || d === undefined || d <= cap) return null;
    return `This video is ${Math.ceil(d / 60)} min. On this device the finished video can be at most ${Math.round(cap / 60)} min, so you'll need to cut it down to fit.`;
  }

  private attach(file: File): void {
    const key = jobKey(file);
    this.files.set(key, file);
    if (!this.urls.has(key)) this.urls.set(key, URL.createObjectURL(file));
  }

  /** "Restore your saved work for X?" (plain text: confirm() never renders HTML). */
  private askRestore(job: Job): boolean {
    return confirm(`Restore your saved work for “${job.name}”?\n\nThis file has the same name and size, but a different date.`);
  }

  /** Moves a waiting job's saved work to a re-picked file's key: saved under the new key, the old one deleted. */
  private rekeyJob(old: Job, file: File): Job {
    const job = rekey(old, file);
    const i = this.jobs.findIndex((j) => j.key === old.key);
    if (i >= 0) this.jobs[i] = job;
    for (const m of [this.analyses, this.rereads, this.asr, this.exportReqs, this.guardNotes]) m.delete(old.key);
    if (this.selected === old.key) this.selected = job.key;
    saveJob(job, { revive: true });
    this.dropAudioCache(old.key); // a new key means a new cache name; the next analysis writes it
    deleteJob(old.key).catch((err) => this.banner(`Couldn't tidy up the old saved copy of “${old.name}”: ${errorText(err)}`));
    return job;
  }

  private async addFiles(all: File[], opts: { offerRestore?: boolean } = {}): Promise<void> {
    const files = all.filter(isVideo);
    if (files.length < all.length) this.showFlash(`Skipped ${all.length - files.length} file(s) that aren't videos.`);
    let first: string | null = null;
    for (const file of files) {
      const key = jobKey(file);
      if (this.mode.maxOutputSec !== null && !this.fileDur.has(key)) {
        const d = await probeDuration(file);
        if (d !== null) this.fileDur.set(key, d);
      }
      this.attach(file);
      let existing = this.get(key);
      if (!existing && opts.offerRestore !== false) {
        const cand = restoreCandidate(this.jobs, file);
        if (cand && this.askRestore(cand)) existing = this.rekeyJob(cand, file);
      }
      if (existing) {
        if (existing.needsFile) {
          // Restored mid-review: re-read the audio (queued as heavy work) so the settings sliders work again.
          if (existing.step === "review-cuts" && !this.analyses.has(key)) this.rereads.set(key, { progress: 0 });
          // A queued export's destination isn't saved across reloads: the user picks it again.
          const pendingHeavy = existing.pendingHeavy === "exporting" && !this.exportReqs.has(key) ? null : existing.pendingHeavy;
          this.commit({ ...existing, needsFile: false, pendingHeavy });
        }
      } else {
        // A key may have been deleted earlier in this session: revive it so the first save isn't dropped.
        this.commit(newJob(file), { revive: true });
      }
      first ??= key;
    }
    if (first) this.select(first);
  }

  private reAdd(job: Job, file: File, error: HTMLElement): void {
    if (jobKey(file) !== job.key) {
      if (!job.needsFile || file.name !== job.name || file.size !== job.size) {
        error.textContent = `That isn't the same file. Pick “${job.name}” as it was when you added it (same name and size).`;
        error.hidden = false;
        return;
      }
      // Same name and size, new date (phone pickers do this): ask; on no, it becomes a new job.
      if (!this.askRestore(job)) return void this.addFiles([file], { offerRestore: false });
      this.rekeyJob(job, file);
    }
    void this.addFiles([file]);
  }

  private remove(key: string): void {
    const job = this.get(key);
    if (!job || !confirm(`Remove “${job.name}” from the queue? Your decisions for it will be deleted.`)) return;
    if (this.running?.key === key) {
      this.running.ctrl.abort();
      this.running = null;
    }
    const i = this.jobs.indexOf(job);
    this.jobs = this.jobs.filter((j) => j.key !== key);
    this.files.delete(key);
    this.analyses.delete(key);
    this.rereads.delete(key);
    this.asr.delete(key);
    this.exportReqs.delete(key);
    this.guardNotes.delete(key);
    this.dropResult(key);
    this.dropAudioCache(key);
    const url = this.urls.get(key);
    if (url) URL.revokeObjectURL(url);
    this.urls.delete(key);
    if (this.selected === key) this.selected = (this.jobs[i] ?? this.jobs[i - 1])?.key ?? null;
    deleteJob(key).catch((err) => this.banner(`Couldn't delete “${job.name}” from this device: ${errorText(err)}`));
    this.render();
    this.schedule();
  }

  private cancel(key: string): void {
    if (this.running?.key === key) {
      this.running.ctrl.abort();
      this.running = null;
    }
    this.exportReqs.delete(key);
    this.apply(key, { type: "cancel" });
  }

  /** Export screen's Cancel: stops a running export, or takes a waiting one out of line. */
  private cancelExport(key: string): void {
    const job = this.get(key);
    if (!job) return;
    if (job.step === "exporting") return this.cancel(key);
    this.exportReqs.delete(key);
    if (job.pendingHeavy === "exporting") this.commit({ ...job, pendingHeavy: null });
  }

  private retry(key: string): void {
    this.apply(key, { type: "retry" });
    const job = this.get(key);
    // An export with no destination (lost on reload, or a file export that failed): back to captions to pick one.
    if (job?.pendingHeavy === "exporting" && !this.exportReqs.has(key)) this.commit({ ...job, pendingHeavy: null });
  }

  /**
   * "Export" / "Skip captions". Light mode re-checks the output cap first; full mode asks for the file
   * here, inside the click, because the save picker needs the user's gesture. Then the export is queued.
   */
  private requestExport(key: string, captions: boolean): void {
    const job = this.get(key);
    if (!job) return;
    if (nothingToExport(job)) return this.showFlash(ALL_CUT); // no save picker for an empty video
    const cap = this.capMessage(job);
    if (cap) return this.showFlash(cap);
    if (job.hasAudio === false) captions = false;
    pickTarget(this.mode, job.name).then(
      (target) => {
        const cur = this.get(key);
        if (!target || !cur || cur.needsFile) return;
        if (cur.step === "transcribing") this.cancel(key); // skipping captions while transcribing
        const now = this.get(key)!;
        const ev: JobEvent | null =
          now.step === "review-captions" ? { type: "submitCaptions" } : now.step === "review-cuts" && !captions ? { type: "skipCaptions" } : null;
        if (!ev) return;
        this.exportReqs.set(key, { target, captions, startedAt: null });
        this.apply(key, ev);
        const after = this.get(key); // the scheduler may already have started it
        if (after?.pendingHeavy !== "exporting" && after?.step !== "exporting") this.exportReqs.delete(key);
      },
      (err) => this.showFlash(`Couldn't choose where to save the video: ${errorText(err)}`),
    );
  }

  /** The job's audio cache is no longer needed (transcribed, done or removed). Best effort. */
  private dropAudioCache(key: string): void {
    void removeTemp(audioCacheName(key), AUDIO_DIR);
  }

  private dropResult(key: string): void {
    const r = this.results.get(key);
    if (r?.kind === "buffer") {
      URL.revokeObjectURL(r.url);
      if (r.temp) void removeTemp(r.temp);
    }
    this.results.delete(key);
  }

  /** The share sheet took the exported file: remove its temporary copy. */
  private shared(key: string): void {
    const r = this.results.get(key);
    if (r?.kind !== "buffer" || !r.temp) return;
    this.dropResult(key);
    this.results.set(key, { kind: "shared", name: r.name });
    this.render();
  }

  private openNext(key: string): void {
    this.select(key);
    this.main.querySelector<HTMLElement>(".ed-head h1")?.focus();
  }

  private moveUp(key: string): void {
    const i = this.jobs.findIndex((j) => j.key === key);
    if (i <= 0) return;
    [this.jobs[i - 1], this.jobs[i]] = [this.jobs[i], this.jobs[i - 1]];
    this.render();
  }

  // ---------- scheduler ----------

  /** A re-read is only useful while the job is still in cut review and hasn't been submitted. */
  private wantsReread(job: Job): boolean {
    const r = this.rereads.get(job.key);
    return !!r && !r.error && !job.needsFile && job.step === "review-cuts" && job.pendingHeavy === null && this.files.has(job.key);
  }

  private schedule(): void {
    if (this.running) return;
    for (const [key, r] of this.rereads) {
      const j = this.get(key);
      if (!r.error && (!j || (j.step !== "review-cuts" && !j.needsFile) || j.pendingHeavy !== null)) this.rereads.delete(key);
    }
    const eligible = this.jobs.filter(
      (j) => !(j.pendingHeavy && !this.runners[j.pendingHeavy]) && !(j.pendingHeavy === "exporting" && !this.exportReqs.has(j.key)),
    );
    const next = nextHeavy(eligible);
    // Heavy work runs one at a time, in queue order; a re-read counts as heavy work.
    const reread = this.jobs.find((j) => this.wantsReread(j));
    if (reread && (!next || this.jobs.indexOf(reread) < this.jobs.indexOf(next.job))) return this.runReread(reread);
    if (!next) return;
    const { job, step } = next;
    const file = this.files.get(job.key);
    const runner = this.runners[step];
    if (!file || !runner) return;
    const run: Running = { key: job.key, step, ctrl: new AbortController() };
    this.running = run;
    // Straggler guard: once cancelled/removed (running !== run), late events are dropped, not advanced.
    const live = () => this.running === run && !run.ctrl.signal.aborted;
    this.apply(job.key, { type: "start" });
    const started = this.get(job.key);
    if (!started || started.step !== step) {
      this.running = null;
      return;
    }
    const progress = (p: number) => {
      if (live()) this.apply(job.key, { type: "progress", p });
    };
    runner({ job: started, file, signal: run.ctrl.signal, progress })
      .then(
        (payload) => {
          if (!live()) return;
          this.running = null;
          this.apply(job.key, { type: "finish", payload });
        },
        (err) => {
          if (!live()) return;
          this.running = null;
          this.apply(job.key, { type: "fail", message: errorText(err) });
        },
      )
      .finally(() => {
        if (this.running === run) this.running = null;
        this.schedule();
      });
  }

  /** Re-reads a restored job's audio without leaving review; then re-proposes only untouched pending cuts. */
  private runReread(job: Job): void {
    const key = job.key;
    const file = this.files.get(key)!;
    const run: Running = { key, step: "analyzing", ctrl: new AbortController() };
    this.running = run;
    const live = () => this.running === run && !run.ctrl.signal.aborted && this.rereads.has(key);
    const progress = (p: number) => {
      if (!live()) return;
      this.rereads.set(key, { progress: p });
      this.render();
    };
    progress(0);
    // Re-reading after a reload also rewrites the audio cache for transcription.
    analyze(file, progress, run.ctrl.signal, audioCacheName(key))
      .then(
        (a) => {
          if (!live()) return;
          this.running = null;
          this.rereads.delete(key);
          const cur = this.get(key);
          if (!cur) return;
          const sa = silenceAnalysis(a.db, a.windowSec);
          this.analyses.set(key, sa);
          if (cur.step !== "review-cuts") return this.render();
          // Use the job as it is now: the user may have decided more cuts while this ran.
          const s = cur.settings;
          const cuts = reproposeCuts(cur.cuts, quietRanges(sa, s), a.duration, s.padding);
          // Words from before (back from captions) get their loudness now if they lacked it. Words from before
          // background detection existed are not classified until the user moves its slider (said once).
          let next: Job = { ...cur, duration: a.duration, hasAudio: a.hasAudio, loudness: a.loudness, ...this.levels(sa, s), cuts };
          if (cur.words?.some((w) => w.db === undefined)) {
            const m = withMeasuredWords(next, withLoudness(sa, cur.words));
            next = m.job;
            if (m.paused) this.showFlash(BG_PAUSED);
          }
          this.commit(next);
        },
        (err) => {
          if (!live()) return;
          this.running = null;
          this.rereads.set(key, { progress: 0, error: errorText(err) });
          this.render();
        },
      )
      .finally(() => {
        if (this.running === run) this.running = null;
        this.schedule();
      });
  }

  /** Why the settings sliders are locked for this job, or null when they work. */
  private sliderNote(key: string): string | null {
    if (this.analyses.has(key)) return null;
    const r = this.rereads.get(key);
    if (r?.error) return `Couldn't re-read the audio (${r.error}), so settings stay locked. Your cuts and decisions are kept.`;
    if (r) return `Re-reading audio… ${Math.round(r.progress * 100)}%. Settings unlock when it's done; you can keep reviewing.`;
    return "Settings are locked: the sound analysis isn't stored on this device. Your cuts and decisions are kept.";
  }

  /** The main talker's and the silence level for these settings, as saved on the job (mainDb undefined without sound). */
  private levels(sa: SilenceAnalysis, s: Job["settings"]): { mainDb?: number; silenceDb: number } {
    const l = talkerLevels(sa, s.sensitivity, s.background);
    return { mainDb: l.mainDb ?? undefined, silenceDb: l.silenceDb };
  }

  private async runAnalysis({ job, file, signal, progress }: RunCtx): Promise<Partial<Job>> {
    // The same pass keeps the 16 kHz audio in the job's audio cache, so transcription needn't decode again.
    const a = await analyze(file, progress, signal, audioCacheName(job.key));
    const sa = silenceAnalysis(a.db, a.windowSec);
    if (!signal.aborted) this.analyses.set(job.key, sa);
    const s = job.settings;
    // Silences and background voices (quiet talking well below the main talker) both count as dead space.
    const silences = quietRanges(sa, s);
    // A re-analysis keeps the user's decisions; a first one proposes from scratch.
    const cuts = job.cuts.length
      ? reproposeCuts(job.cuts, silences, a.duration, s.padding)
      : proposeCuts(silences, a.duration, s.padding);
    return { duration: a.duration, hasAudio: a.hasAudio, loudness: a.loudness, ...this.levels(sa, s), cuts };
  }

  private async runTranscription({ job, file, signal, progress }: RunCtx): Promise<Partial<Job>> {
    let best = 0; // model download progress can go backwards; show the max so far
    this.asr.delete(job.key);
    const { words: heard, skipped } = await transcribe(
      file,
      this.mode,
      this.caps,
      (ev) => {
        if (signal.aborted) return;
        this.asr.set(job.key, trackAsr(this.asr.get(job.key) ?? null, ev));
        const p = ev.phase === "download" ? 0.25 * ev.value : 0.25 + 0.75 * ev.value;
        if (p > best) progress((best = p));
        else this.render();
      },
      signal,
      { cache: audioCacheName(job.key), duration: job.duration },
    );
    this.asr.delete(job.key);
    // Words exist now and are never re-transcribed (Back to cuts keeps them): the cache has done its job,
    // unless parts were skipped (kept for a later re-run; it goes when the job is done or removed). A
    // failed run never gets here, so Retry reads the cache instead of decoding the video again.
    if (!signal.aborted && !skipped.length) this.dropAudioCache(job.key);
    // Each word's own loudness, from the analysis windows already in memory (no extra pass), decides
    // whether it is a background voice. Without them (rare: submitted before a re-read after a reload)
    // words have no loudness and count as the main talker's.
    const sa = this.analyses.get(job.key);
    const words = sa ? withLoudness(sa, heard) : heard;
    // Entering caption review: no cut may cover a (main talker's) word, and the lines follow the guarded
    // cuts, without background words.
    const withWords = { ...job, words };
    const cuts = guardWords(job.cuts, mainWords(withWords), job.settings.minPause, job.settings.padding, job.duration);
    return { words, skipped, cuts, lines: groupWords(words, cuts, undefined, backgroundIds(withWords)) };
  }

  private async runExport({ job, file, signal, progress }: RunCtx): Promise<Partial<Job>> {
    const req = this.exportReqs.get(job.key);
    if (!req) throw new Error("No place to save the video was chosen.");
    if (job.duration === undefined) throw new Error("The video hasn't been analysed yet.");
    const cap = this.capMessage(job);
    if (cap) throw new Error(cap);
    req.startedAt = performance.now();
    const { target } = req;
    const name = target.kind === "file" ? target.handle.name : outputName(job.name, this.mode.container);
    const opts = { cuts: job.cuts, duration: job.duration, lines: req.captions ? (job.lines ?? []) : [], style: job.style, mode: this.mode };
    let blob: Blob | void;
    try {
      blob = await exportVideo(file, opts, target, progress, signal);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        // Reported once the worker has stopped, so "removed" is true when it is said.
        this.showFlash(`Export of “${job.name}” cancelled.${target.kind === "file" ? " The unfinished file was removed." : ""}`);
      } else if (target.kind === "file") {
        // That file was removed (or can't be opened): Retry must not reuse the handle. Without a request,
        // retry() sends the job back to captions, where the next Export click picks a file again.
        this.exportReqs.delete(job.key);
        throw new Error(`${errorText(err)} The unfinished file was removed.`);
      }
      // The worker removes its temp file on cancel/failure; this covers a crashed worker.
      if (target.kind === "opfs") void removeTemp(target.name);
      throw err;
    }
    if (signal.aborted) {
      if (target.kind === "opfs") void removeTemp(target.name);
      return {};
    }
    this.exportReqs.delete(job.key);
    this.dropResult(job.key);
    this.dropAudioCache(job.key); // done (e.g. captions were skipped, so nothing read it)
    if (target.kind === "file") {
      this.results.set(job.key, { kind: "file", name });
    } else if (blob) {
      // In memory: a "buffer" target, or OPFS couldn't be opened in the worker.
      this.results.set(job.key, { kind: "buffer", name, blob, url: URL.createObjectURL(blob) });
    } else if (target.kind === "opfs") {
      const file = await tempFile(target.name); // on disk: sharing/downloading it doesn't load it into memory
      this.results.set(job.key, { kind: "buffer", name, blob: file, url: URL.createObjectURL(file), temp: target.name });
    } else {
      throw new Error("The export produced no file.");
    }
    return {};
  }

  // ---------- rendering ----------

  private render(): void {
    this.queue.update(
      this.jobs.map((job) => ({ job })),
      this.selected,
    );
    this.renderEditor();
  }

  private kindOf(job: Job): EditorKind {
    if (job.needsFile) return "refile";
    if (job.step === "queued" || job.step === "analyzing") return "wait";
    const exportQueued = job.pendingHeavy === "exporting" && this.exportReqs.has(job.key);
    if (job.step === "review-cuts") return exportQueued ? "export" : "review";
    if (job.step === "failed") return "failed";
    if (job.step === "transcribing" || (job.step === "review-captions" && !exportQueued)) return "captions";
    return "export";
  }

  private renderEditor(): void {
    const job = this.selected ? this.get(this.selected) : undefined;
    if (!job) {
      this.dropEditor();
      this.main.replaceChildren(this.emptyState());
      return;
    }
    const kind = this.kindOf(job);
    if (this.editor?.key !== job.key || this.editor.kind !== kind) {
      this.dropEditor();
      this.editor = this.buildEditor(job, kind);
      this.main.replaceChildren(this.editor.el);
      // A new screen starts at its top (the previous one may have been scrolled to its buttons).
      this.main.parentElement!.scrollTop = 0;
      if (this.main.getBoundingClientRect().top < 0) this.main.scrollIntoView();
    }
    this.editor.head(job);
    this.editor.patch(job);
  }

  private dropEditor(): void {
    if (this.editor?.shownGuard) this.guardNotes.delete(this.editor.key);
    this.editor?.review?.destroy();
    this.editor?.captions?.destroy();
    this.editor = null;
    if (this.player && this.player.key !== this.selected) {
      this.player.player.destroy();
      this.player = null;
    }
  }

  private playerFor(job: Job): Player {
    if (this.player?.key !== job.key) {
      this.player?.player.destroy();
      this.player = { key: job.key, player: new Player() };
    }
    const p = this.player.player;
    p.setSource(this.urls.get(job.key) ?? null);
    return p;
  }

  private emptyState(): HTMLElement {
    const input = h("input", { type: "file", class: "visually-hidden", multiple: true, accept: "video/*,.mp4,.mov,.m4v,.webm" });
    input.addEventListener("change", () => {
      const files = [...(input.files ?? [])];
      input.value = "";
      if (files.length) void this.addFiles(files);
    });
    return h(
      "div",
      { class: "empty" },
      h("h1", {}, "Cut the dead air out of your videos"),
      h("p", {}, "Add one or more videos. Pauses are found for you to approve; then captions are added."),
      h("p", {}, "Everything runs in this browser. Nothing is uploaded."),
      h("label", { class: "add-btn" }, "Choose videos", input),
      h("p", {}, "or drop them anywhere on this page"),
    );
  }

  private buildEditor(job: Job, kind: EditorKind): Editor {
    const key = job.key;
    const status = h("span", { class: "ed-status" });
    const moveBtn = h("button", { type: "button", class: "ghost", onclick: () => this.moveUp(key) }, "Move up");
    const cancelBtn = h("button", { type: "button", onclick: () => this.cancel(key) }, "Cancel");
    const head = h(
      "div",
      { class: "ed-head" },
      h("h1", { tabindex: "-1" }, job.name),
      status,
      moveBtn,
      cancelBtn,
      h("button", { type: "button", class: "ghost", onclick: () => this.remove(key) }, "Remove"),
    );
    const guard = h("div", { class: "notice warn guard-note", "aria-live": "polite", hidden: true });
    const el = h("section", { class: "editor", "aria-label": `Editor: ${job.name}` }, head, guard);
    const editor: Editor = {
      key,
      kind,
      el,
      head: (j) => {
        status.textContent = jobStatus({ job: j }).text;
        moveBtn.hidden = this.jobs.findIndex((x) => x.key === key) <= 0;
        cancelBtn.hidden = j.step !== "transcribing";
        const n = this.guardNotes.get(key);
        if (n) {
          guard.textContent = guardNotice(n);
          editor.shownGuard = true;
        }
        guard.hidden = !n;
      },
      patch: () => undefined,
    };

    if (kind === "refile") {
      const error = h("p", { class: "error", hidden: true, role: "alert" });
      const input = h("input", { type: "file", class: "visually-hidden", accept: "video/*,.mp4,.mov,.m4v,.webm", "aria-label": `Re-add ${job.name}` });
      input.addEventListener("change", () => {
        const f = input.files?.[0];
        input.value = "";
        if (f) this.reAdd(this.get(key) ?? job, f, error);
      });
      el.append(
        h(
          "div",
          { class: "notice warn" },
          h("p", {}, "Re-add the file to continue. Your decisions are saved on this device; the video itself never is."),
          h("label", { class: "add-btn" }, `Re-add ${job.name}`, input),
          error,
        ),
      );
      return editor;
    }

    if (kind === "failed") {
      const msg = h("p", {});
      el.append(
        h(
          "div",
          { class: "notice warn", role: "alert" },
          msg,
          h("button", { type: "button", class: "primary", onclick: () => this.retry(key) }, "Retry"),
        ),
      );
      editor.patch = (j) => (msg.textContent = `This step failed: ${j.error ?? "unknown error"}`);
      return editor;
    }

    if (kind === "wait") {
      const big = h("div", { class: "big" });
      const bar = h("i", {});
      const cap = h("div", { class: "notice warn", hidden: true });
      el.append(cap, h("div", { class: "status-panel" }, big, h("div", { class: "bar" }, bar)));
      editor.patch = (j) => {
        const msg = this.capWarning(j);
        cap.hidden = !msg;
        cap.textContent = msg ?? "";
        big.textContent = j.step === "analyzing" ? `Analyzing ${Math.round(j.progress * 100)}%` : "Queued: waits for the video ahead of it";
        bar.style.width = `${Math.round((j.step === "analyzing" ? j.progress : 0) * 100)}%`;
      };
      return editor;
    }

    if (kind === "export") {
      const view = new ExportView(key, {
        cancel: (k) => this.cancelExport(k),
        next: (k) => nextNeedingUser(this.jobs, k),
        open: (k) => this.openNext(k),
        shared: (k) => this.shared(k),
      });
      el.append(view.el);
      editor.patch = (j) =>
        view.render(j, {
          startedAt: this.exportReqs.get(key)?.startedAt ?? null,
          target: this.exportReqs.get(key)?.target.kind ?? null,
          result: this.results.get(key) ?? null,
        });
      return editor;
    }

    const player = this.playerFor(job);
    el.append(player.el);
    if (kind === "review") {
      const review = new CutReview(job, {
        update: (j) => this.commit(j),
        analysis: (k) => this.analyses.get(k) ?? null,
        sliderNote: (k) => this.sliderNote(k),
        capMessage: (j) => this.capMessage(j),
        submit: (k) => this.apply(k, { type: "submitCuts" }),
        exportJob: (k, withCaptions) => this.requestExport(k, withCaptions),
      }, player);
      el.append(review.el);
      editor.review = review;
      editor.patch = (j) => {
        review.render(j);
        player.setData({ cuts: j.cuts, duration: j.duration ?? 0, lines: j.lines, style: j.style });
      };
      return editor;
    }

    // captions: transcription progress, then caption review
    const captions = new CaptionReview(job, {
      update: (j) => this.commit(j),
      asr: (k) => this.asr.get(k) ?? null,
      capMessage: (j) => this.capMessage(j),
      exportJob: (k, withCaptions) => this.requestExport(k, withCaptions),
      backToCuts: (k) => this.apply(k, { type: "backToCuts" }),
      keepWords: (k, starts) => {
        const job = this.get(k);
        if (!job) return;
        const next = keepWords(job, starts);
        this.noteGuard(k, guardChanges(job.cuts, next.cuts)); // a kept word inside an approved cut shortens it
        this.commit(next);
      },
    }, player);
    el.append(captions.el);
    editor.captions = captions;
    editor.patch = (j) => {
      captions.render(j);
      player.setData(captions.playerData(j));
    };
    return editor;
  }

  // ---------- page-level input ----------

  private onKey(e: KeyboardEvent): void {
    if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
    const t = e.target as HTMLElement | null;
    if (t && (t.closest("input, textarea, select, [contenteditable]") || t.isContentEditable)) return;
    const player = this.player?.key === this.selected ? this.player.player : null;
    const k = e.key.toLowerCase();
    let handled = true;
    if (player && k === "j") player.seekBy(-2);
    else if (player && k === "k") player.toggle();
    else if (player && k === "l") player.playFaster();
    else handled = this.editor?.review?.onKey(e) ?? false;
    if (handled) e.preventDefault();
  }

  private bindDrop(): void {
    let depth = 0;
    const hasFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes("Files");
    window.addEventListener("dragenter", (e) => {
      if (!hasFiles(e)) return;
      depth++;
      document.body.classList.add("dragging");
    });
    window.addEventListener("dragleave", () => {
      depth = Math.max(0, depth - 1);
      if (!depth) document.body.classList.remove("dragging");
    });
    window.addEventListener("dragover", (e) => {
      if (hasFiles(e)) e.preventDefault();
    });
    window.addEventListener("drop", (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      document.body.classList.remove("dragging");
      const files = [...(e.dataTransfer?.files ?? [])];
      if (files.length) void this.addFiles(files);
    });
  }

  private banner(text: string): void {
    if ([...this.banners.children].some((b) => b.textContent === text)) return;
    this.banners.append(h("div", { class: "banner" }, text));
  }

  private flashTimer: ReturnType<typeof setTimeout> | undefined;
  private showFlash(text: string): void {
    this.flash.textContent = text;
    this.flash.hidden = false;
    clearTimeout(this.flashTimer);
    this.flashTimer = setTimeout(() => (this.flash.hidden = true), 6000);
  }
}

async function probeDuration(file: File): Promise<number | null> {
  const input = openInput(file);
  try {
    return await input.computeDuration();
  } catch {
    return null;
  } finally {
    input.dispose();
  }
}
