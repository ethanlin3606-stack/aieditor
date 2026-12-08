// Cut review: loudness wave + timeline with draggable cut edges, live settings, summary and the cut list.
import { clampToWords, outputDuration, reproposeCuts, setEdges, setState, type Cut, type CutState } from "../core/cuts";
import { nothingToExport, type Job } from "../core/queue";
import { detectSilences, type SilenceAnalysis } from "../core/silence";
import { fmtDur, fmtTime, h } from "./dom";
import type { Player } from "./player";

/** Loudness with its noise floor computed once per analysis (see core/silence). */
export type AnalysisData = SilenceAnalysis;

export type ReviewHost = {
  /** Commit a changed job (saves and re-renders). */
  update(job: Job): void;
  /** The in-memory loudness for live re-proposals; null after a reload until re-analysed. */
  analysis(key: string): AnalysisData | null;
  /** Why the sliders are locked (e.g. "Re-reading audio… 40%"), or null when they work. */
  sliderNote(key: string): string | null;
  /** A light-mode cap message when the output is too long for this browser, else null. */
  capMessage(job: Job): string | null;
  submit(key: string): void;
  /** Export without captions (asks for a file first in full mode). Must be called straight from the click. */
  exportJob(key: string, captions: boolean): void;
};

export const NO_AUDIO = "This video has no sound, so there are no pauses to cut and nothing to caption.";
/** Told on the next screen when the word guard shortened or removed approved or adjusted cuts. */
export function guardNotice(n: number): string {
  return n === 1
    ? "1 cut you approved or adjusted was shortened or removed because speech was found there."
    : `${n} cuts you approved or adjusted were shortened or removed because speech was found there.`;
}

export const ALL_CUT = "Everything is cut, so there is nothing to export. Decline or shorten a cut to keep some of the video.";

const NUDGE = 0.05;
const WAVE_FLOOR_DB = -60;

type Slider = { key: keyof Job["settings"]; label: string; min: number; max: number; step: number; fmt: (v: number) => string };
const SLIDERS: Slider[] = [
  { key: "minPause", label: "Min pause", min: 0.2, max: 10, step: 0.05, fmt: (v) => `${v.toFixed(2)} s` },
  { key: "padding", label: "Padding", min: 0, max: 1, step: 0.01, fmt: (v) => `${v.toFixed(2)} s` },
  { key: "sensitivity", label: "Sensitivity", min: 0, max: 1, step: 0.05, fmt: (v) => `${Math.round(v * 100)}%` },
];

export class CutReview {
  readonly el: HTMLElement;
  private job: Job;
  private selected: string | null = null;
  private readonly wave: HTMLCanvasElement;
  private readonly timeline: HTMLElement;
  private readonly playhead: HTMLElement;
  private readonly blocks = new Map<string, HTMLElement>();
  private readonly rows = new Map<string, HTMLLIElement>();
  private readonly list: HTMLUListElement;
  private readonly summary: HTMLElement;
  private readonly capNote: HTMLElement;
  private readonly sliderNote: HTMLElement;
  private readonly inputs = new Map<keyof Job["settings"], { input: HTMLInputElement; value: HTMLElement }>();
  private readonly nextBtn: HTMLButtonElement;
  private readonly skipBtn: HTMLButtonElement;
  private readonly gateNote: HTMLElement;
  private readonly resize: ResizeObserver;
  private dragging = false;
  /** Slider values not yet applied: input events are coalesced to one re-proposal per animation frame. */
  private pendingSettings: Partial<Job["settings"]> | null = null;
  private settingsFrame = 0;

  constructor(
    job: Job,
    private readonly host: ReviewHost,
    private readonly player: Player,
  ) {
    this.job = job;
    this.wave = h("canvas", { class: "wave", "aria-hidden": "true" });
    this.playhead = h("div", { class: "playhead" });
    this.timeline = h("div", { class: "timeline", role: "group", "aria-label": "Cuts on the timeline" }, this.playhead);
    this.timeline.addEventListener("click", (e) => {
      if ((e.target as Element).closest(".handle")) return;
      const block = (e.target as Element).closest<HTMLElement>(".cut-block");
      if (block?.dataset.id) this.select(block.dataset.id, true);
      else this.player.seek(this.timeAt(e.clientX));
    });

    const settings = h("div", { class: "settings" });
    for (const s of SLIDERS) {
      const value = h("b", {});
      const input = h("input", { type: "range", min: s.min, max: s.max, step: s.step, "aria-label": s.label });
      input.addEventListener("input", () => this.changeSetting(s.key, Number(input.value)));
      settings.append(h("label", {}, h("span", {}, `${s.label} `, value), input));
      this.inputs.set(s.key, { input, value });
    }
    this.sliderNote = h("p", { class: "note", hidden: true });
    settings.append(this.sliderNote);

    this.summary = h("div", { class: "summary", "aria-live": "polite" });
    this.capNote = h("div", { class: "notice warn", hidden: true });
    this.list = h("ul", { class: "cut-list" });
    this.list.addEventListener("click", (e) => this.onListClick(e));

    this.nextBtn = h("button", { type: "button", class: "primary", onclick: () => (this.flushSettings(), this.host.submit(this.job.key)) }, "Next: captions →");
    this.skipBtn = h(
      "button",
      { type: "button", class: "ghost", onclick: () => (this.flushSettings(), this.host.exportJob(this.job.key, false)) },
      "Skip captions → Export",
    );
    this.gateNote = h("div", { class: "notice", hidden: true, "aria-live": "polite" });
    this.el = h(
      "div",
      { class: "review" },
      h("div", { class: "track" }, this.wave, this.timeline),
      settings,
      this.summary,
      this.gateNote,
      this.capNote,
      h("section", { class: "cuts", "aria-label": "Cuts" }, h("h2", {}, "Cuts"), this.list),
      h(
        "div",
        { class: "actions" },
        h("button", { type: "button", onclick: () => this.approveAllPending() }, "Approve all"),
        h("button", { type: "button", onclick: () => this.declineAll() }, "Decline all"),
        h("span", { class: "spacer" }),
        this.skipBtn,
        this.nextBtn,
      ),
      h(
        "p",
        { class: "keys" },
        "Keys: ",
        h("kbd", {}, "J"),
        " back 2 s · ",
        h("kbd", {}, "K"),
        " play/pause · ",
        h("kbd", {}, "L"),
        " play/faster · ",
        h("kbd", {}, "A"),
        " approve · ",
        h("kbd", {}, "D"),
        " decline · ",
        h("kbd", {}, "←"),
        h("kbd", {}, "→"),
        " previous/next cut",
      ),
    );
    this.el.style.display = "contents";
    this.resize = new ResizeObserver(() => this.drawWave());
    this.resize.observe(this.wave);
    this.player.onTime = (t) => this.movePlayhead(t);
    this.render(job);
  }

  destroy(): void {
    cancelAnimationFrame(this.settingsFrame);
    this.pendingSettings = null;
    this.resize.disconnect();
    this.player.onTime = null;
  }

  render(job: Job): void {
    const waveChanged = job.loudness !== this.job.loudness;
    this.job = job;
    if (!job.cuts.some((c) => c.id === this.selected)) this.selected = job.cuts[0]?.id ?? null;
    if (waveChanged) this.drawWave();
    if (!this.dragging) this.renderBlocks();
    this.renderRows();
    this.renderSettings();
    this.renderSummary();
  }

  /** Keyboard shortcuts for the review (J/K/L are handled by the app for any player). */
  onKey(e: KeyboardEvent): boolean {
    const key = e.key.toLowerCase();
    const cuts = this.job.cuts;
    const i = cuts.findIndex((c) => c.id === this.selected);
    if (key === "a" && this.selected) this.setCut(this.selected, "approved");
    else if (key === "d" && this.selected) this.setCut(this.selected, "declined");
    else if (e.key === "ArrowRight" && cuts.length) this.select(cuts[Math.min(cuts.length - 1, i + 1)].id, true);
    else if (e.key === "ArrowLeft" && cuts.length) this.select(cuts[Math.max(0, i - 1)].id, true);
    else return false;
    return true;
  }

  // ---------- state changes ----------

  private commit(cuts: Cut[]): void {
    this.host.update({ ...this.job, cuts });
  }

  private setCut(id: string, state: CutState): void {
    this.flushSettings();
    this.commit(setState(this.job.cuts, id, state));
  }

  /** Approve all: only pending cuts change; declined ones stay declined. */
  private approveAllPending(): void {
    this.flushSettings();
    const ids = this.job.cuts.filter((c) => c.state === "pending").map((c) => c.id);
    this.commit(ids.reduce((cuts, id) => setState(cuts, id, "approved"), this.job.cuts));
  }

  /** Decline all: every cut. */
  private declineAll(): void {
    this.flushSettings();
    this.commit(this.job.cuts.reduce((cuts, c) => setState(cuts, c.id, "declined"), this.job.cuts));
  }

  private select(id: string, seek: boolean): void {
    this.selected = id;
    const cut = this.job.cuts.find((c) => c.id === id);
    if (seek && cut) this.player.seek(Math.max(0, cut.start - 1));
    this.renderBlocks();
    this.renderRows();
    this.rows.get(id)?.scrollIntoView({ block: "nearest" });
  }

  private changeSetting(key: keyof Job["settings"], value: number): void {
    this.pendingSettings = { ...this.pendingSettings, [key]: value };
    this.settingsFrame ||= requestAnimationFrame(() => this.applySettings());
  }

  /** Applies a pending slider change now, so a click right after a drag acts on the re-proposed cuts. */
  private flushSettings(): void {
    if (!this.settingsFrame) return;
    cancelAnimationFrame(this.settingsFrame);
    this.applySettings();
  }

  private applySettings(): void {
    this.settingsFrame = 0;
    const patch = this.pendingSettings;
    this.pendingSettings = null;
    const job = this.job;
    const a = this.host.analysis(job.key);
    if (!patch || !a || job.duration === undefined) return;
    const settings = { ...job.settings, ...patch };
    const silences = detectSilences(a.db, a.windowSec, { minPause: settings.minPause, sensitivity: settings.sensitivity, floorDb: a.floorDb });
    this.host.update({ ...job, settings, cuts: reproposeCuts(job.cuts, silences, job.duration, settings.padding) });
  }

  private onListClick(e: Event): void {
    this.flushSettings();
    const btn = (e.target as Element).closest<HTMLButtonElement>("button[data-act]");
    const row = (e.target as Element).closest<HTMLLIElement>(".cut-row");
    const id = row?.dataset.id;
    if (!id) return;
    const cut = this.job.cuts.find((c) => c.id === id);
    if (!cut) return;
    if (!btn) return this.select(id, false);
    this.selected = id;
    const d = this.job.duration ?? cut.end;
    switch (btn.dataset.act) {
      case "play":
        this.select(id, false);
        this.player.playCut(cut);
        break;
      case "approve":
        this.setCut(id, cut.state === "approved" ? "pending" : "approved");
        break;
      case "decline":
        this.setCut(id, cut.state === "declined" ? "pending" : "declined");
        break;
      case "s-":
      case "s+":
      case "e-":
      case "e+": {
        const delta = btn.dataset.act.endsWith("+") ? NUDGE : -NUDGE;
        const wanted = btn.dataset.act.startsWith("s") ? [cut.start + delta, cut.end] : [cut.start, cut.end + delta];
        const { start: s, end: en } = this.clamp(cut, wanted[0], wanted[1]);
        if (en - s >= NUDGE - 1e-9 && (s !== cut.start || en !== cut.end)) this.commit(setEdges(this.job.cuts, id, s, en, d));
        break;
      }
    }
  }

  /** Once there are words, a dragged or nudged edge stops at the nearest word (see core/cuts). */
  private clamp(cut: Cut, start: number, end: number): { start: number; end: number } {
    const words = this.job.words;
    return words?.length ? clampToWords(words, cut, start, end) : { start, end };
  }

  // ---------- rendering ----------

  private renderSettings(): void {
    const hasDb = !!this.host.analysis(this.job.key);
    for (const s of SLIDERS) {
      const { input, value } = this.inputs.get(s.key)!;
      const v = this.job.settings[s.key];
      if (document.activeElement !== input) input.value = String(v);
      input.disabled = !hasDb;
      value.textContent = s.fmt(v);
    }
    const note = hasDb ? null : this.host.sliderNote(this.job.key);
    this.sliderNote.hidden = !note;
    this.sliderNote.textContent = note ?? "";
  }

  private renderSummary(): void {
    const job = this.job;
    const dur = job.duration ?? 0;
    const out = outputDuration(job.cuts, dur);
    const approved = job.cuts.filter((c) => c.state === "approved").length;
    this.summary.replaceChildren(
      `${fmtDur(dur)} → ${fmtDur(out)}`,
      h("small", {}, job.cuts.length ? `(${approved} of ${job.cuts.length} cuts approved)` : job.hasAudio === false ? "(no sound)" : "(no pauses found)"),
    );
    const cap = this.host.capMessage(job);
    this.capNote.hidden = !cap;
    this.capNote.textContent = cap ?? "";
    const noAudio = job.hasAudio === false;
    const empty = nothingToExport(job);
    const gate = empty ? ALL_CUT : noAudio ? NO_AUDIO : null;
    this.gateNote.hidden = !gate;
    this.gateNote.textContent = gate ?? "";
    this.gateNote.classList.toggle("warn", empty);
    const blocked = !!cap || empty || job.pendingHeavy !== null;
    // Without sound there is nothing to transcribe: export is the way on (no model download).
    this.nextBtn.hidden = noAudio;
    this.nextBtn.disabled = blocked;
    this.nextBtn.textContent = job.pendingHeavy === "transcribing" ? "Waiting to transcribe…" : "Next: captions →";
    this.skipBtn.disabled = blocked;
    this.skipBtn.textContent = noAudio ? "Export →" : "Skip captions → Export";
    this.skipBtn.classList.toggle("primary", noAudio);
    this.skipBtn.classList.toggle("ghost", !noAudio);
  }

  private pct(t: number): string {
    const d = this.job.duration || 1;
    return `${(Math.max(0, Math.min(d, t)) / d) * 100}%`;
  }

  private timeAt(clientX: number): number {
    const r = this.timeline.getBoundingClientRect();
    return (Math.max(0, Math.min(r.width, clientX - r.left)) / (r.width || 1)) * (this.job.duration ?? 0);
  }

  private movePlayhead(t: number): void {
    this.playhead.style.left = this.pct(t);
  }

  private renderBlocks(): void {
    const ids = new Set(this.job.cuts.map((c) => c.id));
    for (const [id, el] of this.blocks) if (!ids.has(id)) (el.remove(), this.blocks.delete(id));
    this.job.cuts.forEach((cut, i) => {
      let el = this.blocks.get(cut.id);
      if (!el) {
        el = h(
          "div",
          { class: "cut-block" },
          // Pointer-only; the cut list's nudge buttons are the keyboard/screen-reader route to the same edits.
          h("div", { class: "handle start", "aria-hidden": "true" }),
          h("div", { class: "handle end", "aria-hidden": "true" }),
        );
        el.dataset.id = cut.id;
        for (const hd of el.querySelectorAll<HTMLElement>(".handle")) this.bindHandle(hd, cut.id, hd.classList.contains("start"));
        this.timeline.insertBefore(el, this.playhead);
        this.blocks.set(cut.id, el);
      }
      el.dataset.state = cut.state;
      el.dataset.selected = String(cut.id === this.selected);
      el.style.left = this.pct(cut.start);
      el.style.width = `calc(${this.pct(cut.end)} - ${this.pct(cut.start)})`;
      el.title = `Cut ${i + 1}: ${fmtTime(cut.start)}–${fmtTime(cut.end)} (${cut.state})`;
    });
  }

  private bindHandle(handle: HTMLElement, id: string, isStart: boolean): void {
    handle.addEventListener("pointerdown", (e) => {
      this.flushSettings();
      const cut = this.job.cuts.find((c) => c.id === id);
      const block = this.blocks.get(id);
      if (!cut || !block) return;
      e.preventDefault();
      e.stopPropagation();
      handle.setPointerCapture(e.pointerId);
      this.dragging = true;
      this.selected = id;
      let start = cut.start;
      let end = cut.end;
      const move = (ev: PointerEvent) => {
        const t = this.timeAt(ev.clientX);
        if (isStart) start = Math.min(t, end - NUDGE);
        else end = Math.max(t, start + NUDGE);
        ({ start, end } = this.clamp(cut, start, end));
        block.style.left = this.pct(start);
        block.style.width = `calc(${this.pct(end)} - ${this.pct(start)})`;
        this.player.seek(isStart ? start : end);
      };
      const up = () => {
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", up);
        handle.removeEventListener("pointercancel", up);
        this.dragging = false;
        if (start !== cut.start || end !== cut.end) this.commit(setEdges(this.job.cuts, id, start, end, this.job.duration ?? end));
        else this.render(this.job);
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", up);
      handle.addEventListener("pointercancel", up);
    });
  }

  private renderRows(): void {
    const ids = new Set(this.job.cuts.map((c) => c.id));
    for (const [id, el] of this.rows) if (!ids.has(id)) (el.remove(), this.rows.delete(id));
    this.job.cuts.forEach((cut, i) => {
      let row = this.rows.get(cut.id);
      const n = i + 1;
      if (!row) {
        const btn = (act: string, text: string, label: string, cls = "") =>
          h("button", { type: "button", "data-act": act, "aria-label": label, class: cls }, text);
        row = h(
          "li",
          { class: "cut-row" },
          h("span", { class: "cut-label" }),
          btn("play", "▶", `Play cut ${n}`),
          h("button", { type: "button", "data-act": "approve", class: "approve" }, "✓ Approve"),
          h("button", { type: "button", "data-act": "decline", class: "decline" }, "✗ Decline"),
          h(
            "span",
            { class: "nudges" },
            "Start",
            btn("s-", "◂", `Start of cut ${n} 0.05 s earlier`),
            btn("s+", "▸", `Start of cut ${n} 0.05 s later`),
            "End",
            btn("e-", "◂", `End of cut ${n} 0.05 s earlier`),
            btn("e+", "▸", `End of cut ${n} 0.05 s later`),
          ),
        );
        row.dataset.id = cut.id;
        this.rows.set(cut.id, row);
      }
      if (this.list.children[i] !== row) this.list.insertBefore(row, this.list.children[i] ?? null);
      row.dataset.state = cut.state;
      row.dataset.selected = String(cut.id === this.selected);
      const label = row.querySelector(".cut-label") as HTMLElement;
      label.replaceChildren(h("b", {}, `#${n}`), `${fmtTime(cut.start, 2)}–${fmtTime(cut.end, 2)} (${(cut.end - cut.start).toFixed(2)} s)`);
      row.querySelector(".approve")!.setAttribute("aria-pressed", String(cut.state === "approved"));
      row.querySelector(".decline")!.setAttribute("aria-pressed", String(cut.state === "declined"));
    });
  }

  private drawWave(): void {
    const c = this.wave;
    const rect = c.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.max(1, Math.round(rect.width * dpr));
    c.height = Math.max(1, Math.round(rect.height * dpr));
    const ctx = c.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, c.width, c.height);
    const data = this.job.loudness ?? [];
    if (!data.length) return;
    ctx.fillStyle = getComputedStyle(c).getPropertyValue("--wave").trim() || "#4b505a";
    const mid = c.height / 2;
    const cols = Math.min(c.width, data.length * 4);
    const colW = c.width / cols;
    for (let x = 0; x < cols; x++) {
      const from = Math.floor((x / cols) * data.length);
      const to = Math.max(from + 1, Math.floor(((x + 1) / cols) * data.length));
      let peak = -Infinity;
      for (let k = from; k < to && k < data.length; k++) peak = Math.max(peak, data[k]);
      const v = Math.max(0, Math.min(1, (peak - WAVE_FLOOR_DB) / -WAVE_FLOOR_DB));
      const bar = Math.max(1, v * mid * 0.95);
      ctx.fillRect(x * colW, mid - bar, Math.max(1, colW - 1), bar * 2);
    }
  }
}
