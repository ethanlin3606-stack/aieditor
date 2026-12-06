// The app: mode check, queue state, the heavy-step scheduler, autosave wiring and the editor panel.
import { checkLightCap, decideMode, type Caps, type Mode } from "../core/capabilities";
import { groupWords } from "../core/captions";
import { outputDuration, proposeCuts, reproposeCuts } from "../core/cuts";
import { advance, jobKey, newJob, nextHeavy, type HeavyStep, type Job, type JobEvent } from "../core/queue";
import { detectSilences } from "../core/silence";
import { transcribe } from "../asr/client";
import { openInput } from "../media/analyze";
import { detectCaps } from "../media/caps";
import { analyze } from "../media/client";
import { deleteJob, flushSaves, loadJobs, onSaveError, saveJob } from "../store/db";
import { CutReview, type AnalysisData } from "./cutReview";
import { errorText, h } from "./dom";
import { Player } from "./player";
import { jobStatus, QueueView } from "./queue";

/** What a heavy-step runner gets. `progress` is ignored once the run is cancelled or its job removed. */
export type RunCtx = { job: Job; file: File; signal: AbortSignal; progress: (p: number) => void };
/** Runs one heavy step and resolves with the fields to merge into the job on "finish". */
export type Runner = (ctx: RunCtx) => Promise<Partial<Job>>;

type Running = { key: string; step: HeavyStep; ctrl: AbortController };
type EditorKind = "refile" | "wait" | "review" | "after" | "failed";
type Editor = {
  key: string;
  kind: EditorKind;
  el: HTMLElement;
  head: (job: Job) => void;
  patch: (job: Job) => void;
  review?: CutReview;
};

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
  private editor: Editor | null = null;
  private player: { key: string; player: Player } | null = null;
  private readonly queue: QueueView;
  private readonly main: HTMLElement;
  private readonly banners: HTMLElement;
  private readonly flash: HTMLElement;

  /** Heavy steps this build can run. Task 8 adds `exporting` here. */
  private readonly runners: Partial<Record<HeavyStep, Runner>> = {
    analyzing: (ctx) => this.runAnalysis(ctx),
    transcribing: (ctx) => this.runTranscription(ctx),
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
      this.commit(advance(job, ev));
    } catch (err) {
      console.warn(err);
    }
  }

  private select(key: string): void {
    this.selected = key;
    this.render();
  }

  private capMessage(job: Job): string | null {
    if (this.mode.maxOutputSec === null) return null;
    const est = job.duration !== undefined ? outputDuration(job.cuts, job.duration) : this.fileDur.get(job.key);
    return est === undefined ? null : checkLightCap(this.mode, est);
  }

  /** Over the light-mode cap before analysis: keep the job, but don't queue heavy work for it. */
  private isHeld(job: Job): boolean {
    return job.step === "queued" && this.capMessage(job) !== null;
  }

  private attach(file: File): void {
    const key = jobKey(file);
    this.files.set(key, file);
    if (!this.urls.has(key)) this.urls.set(key, URL.createObjectURL(file));
  }

  private async addFiles(all: File[]): Promise<void> {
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
      const existing = this.get(key);
      if (existing) {
        if (existing.needsFile) this.commit({ ...existing, needsFile: false });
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
      error.textContent = `That isn't the same file. Pick “${job.name}” as it was when you added it (same name, size and date).`;
      error.hidden = false;
      return;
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
    this.apply(key, { type: "cancel" });
  }

  private moveUp(key: string): void {
    const i = this.jobs.findIndex((j) => j.key === key);
    if (i <= 0) return;
    [this.jobs[i - 1], this.jobs[i]] = [this.jobs[i], this.jobs[i - 1]];
    this.render();
  }

  // ---------- scheduler ----------

  private schedule(): void {
    if (this.running) return;
    const eligible = this.jobs.filter((j) => !(j.pendingHeavy && !this.runners[j.pendingHeavy]) && !this.isHeld(j));
    const next = nextHeavy(eligible);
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

  private async runAnalysis({ job, file, signal, progress }: RunCtx): Promise<Partial<Job>> {
    const a = await analyze(file, progress, signal);
    if (!signal.aborted) this.analyses.set(job.key, { db: a.db, windowSec: a.windowSec });
    const s = job.settings;
    const silences = detectSilences(a.db, a.windowSec, { minPause: s.minPause, sensitivity: s.sensitivity });
    // A re-analysis keeps the user's decisions; a first one proposes from scratch.
    const cuts = job.cuts.length
      ? reproposeCuts(job.cuts, silences, a.duration, s.padding)
      : proposeCuts(silences, a.duration, s.padding);
    return { duration: a.duration, loudness: a.loudness, cuts };
  }

  private async runTranscription({ job, file, signal, progress }: RunCtx): Promise<Partial<Job>> {
    let best = 0; // model download progress can go backwards; show the max so far
    const words = await transcribe(
      file,
      this.mode,
      this.caps,
      ({ phase, value }) => {
        const p = phase === "download" ? 0.25 * value : 0.25 + 0.75 * value;
        if (p > best) progress((best = p));
      },
      signal,
    );
    return { words, lines: groupWords(words, job.cuts) };
  }

  // ---------- rendering ----------

  private render(): void {
    this.queue.update(
      this.jobs.map((job) => ({ job, blocked: this.isHeld(job) ? this.capMessage(job) : null })),
      this.selected,
    );
    this.renderEditor();
  }

  private kindOf(job: Job): EditorKind {
    if (job.needsFile) return "refile";
    if (job.step === "queued" || job.step === "analyzing") return "wait";
    if (job.step === "review-cuts") return "review";
    if (job.step === "failed") return "failed";
    return "after";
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
    }
    this.editor.head(job);
    this.editor.patch(job);
  }

  private dropEditor(): void {
    this.editor?.review?.destroy();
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
      h("h1", {}, job.name),
      status,
      moveBtn,
      cancelBtn,
      h("button", { type: "button", class: "ghost", onclick: () => this.remove(key) }, "Remove"),
    );
    const el = h("section", { class: "editor", "aria-label": `Editor: ${job.name}` }, head);
    const editor: Editor = {
      key,
      kind,
      el,
      head: (j) => {
        status.textContent = jobStatus({ job: j, blocked: this.isHeld(j) ? this.capMessage(j) : null }).text;
        moveBtn.hidden = this.jobs.findIndex((x) => x.key === key) <= 0;
        cancelBtn.hidden = j.step !== "transcribing";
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
          h("button", { type: "button", class: "primary", onclick: () => this.apply(key, { type: "retry" }) }, "Retry"),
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
        const msg = this.isHeld(j) ? this.capMessage(j) : null;
        cap.hidden = !msg;
        cap.textContent = msg ?? "";
        big.textContent =
          j.step === "analyzing"
            ? `Analyzing ${Math.round(j.progress * 100)}%`
            : msg
              ? "Not started: too long for this browser"
              : "Queued: waits for the video ahead of it";
        bar.style.width = `${Math.round((j.step === "analyzing" ? j.progress : 0) * 100)}%`;
      };
      return editor;
    }

    const player = this.playerFor(job);
    el.append(player.el);
    if (kind === "review") {
      const review = new CutReview(job, {
        update: (j) => this.commit(j),
        analysis: (k) => this.analyses.get(k) ?? null,
        capMessage: (j) => this.capMessage(j),
        submit: (k) => this.apply(k, { type: "submitCuts" }),
      }, player);
      el.append(review.el);
      editor.review = review;
      editor.patch = (j) => {
        review.render(j);
        player.setData({ cuts: j.cuts, duration: j.duration ?? 0, lines: j.lines, style: j.style });
      };
      return editor;
    }

    // after: transcribing / review-captions (the caption screens are Task 8)
    const big = h("div", { class: "big" });
    const bar = h("i", {});
    const barWrap = h("div", { class: "bar" }, bar);
    el.append(h("div", { class: "status-panel", role: "status" }, big, barWrap));
    editor.patch = (j) => {
      player.setData({ cuts: j.cuts, duration: j.duration ?? 0, lines: j.lines, style: j.style });
      barWrap.hidden = j.step !== "transcribing" && j.step !== "exporting";
      bar.style.width = `${Math.round(j.progress * 100)}%`;
      big.textContent =
        j.step === "transcribing"
          ? `Transcribing… ${Math.round(j.progress * 100)}%`
          : j.step === "review-captions"
            ? "Captions ready (next step coming soon)"
            : jobStatus({ job: j, blocked: null }).text;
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
