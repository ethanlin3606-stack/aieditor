// Caption review: speech-model / transcription progress, then the caption lines (edit, split, merge,
// nudge), the style picker and the export / skip actions. The preview is the shared Player.
import { canMerge, captionAt, editText, mergeWithNext, nudge, splitLine, type CaptionLine } from "../core/captions";
import { backgroundWords, nothingToExport, type CaptionStyle, type Job } from "../core/queue";
import type { Range } from "../core/types";
import type { AsrProgress } from "../asr/client";
import { loadCaptionFont } from "./captionFont";
import { ALL_CUT } from "./cutReview";
import { fmtTime, h } from "./dom";
import type { Player } from "./player";

export type AsrState = AsrProgress;

export type CaptionHost = {
  /** Commit a changed job (saves and re-renders). */
  update(job: Job): void;
  /** Speech-model progress for a transcribing job (max so far per phase), or null before the first event. */
  asr(key: string): AsrState | null;
  /** A light-mode cap message when the output is too long for this browser, else null. */
  capMessage(job: Job): string | null;
  /** Starts an export (asks for a file first in full mode). Must be called straight from the click. */
  exportJob(key: string, captions: boolean): void;
  /** Back to cut review; the captions are kept (no re-transcribe) and split where a new cut crosses a line. */
  backToCuts(key: string): void;
  /** Keeps background words (by start time): shown in captions and protected from cuts. */
  keepWords(key: string, starts: number[]): void;
};

const NUDGE = 0.1;

/** Folds a progress event into the shown state: phases only move forward; values are the max so far. */
export function trackAsr(prev: AsrState | null, ev: AsrProgress): AsrState {
  if (!prev || (prev.phase === "download" && ev.phase === "transcribe")) return { ...ev };
  if (ev.phase !== prev.phase) return prev;
  return ev.value > prev.value ? { ...ev } : prev;
}

export function asrLabel(s: AsrState | null): string {
  if (!s) return "Preparing speech model…";
  const pct = `${Math.round(s.value * 100)}%`;
  return s.phase === "download" ? `Downloading speech model ${pct}` : `Transcribing ${pct}`;
}

/**
 * Where "Split" cuts a line of `nWords` words: before the word at the caret when the text still has one
 * token per word, else in the middle. Always leaves at least one word on each side.
 */
export function splitIndex(text: string, caret: number | null, nWords: number): number {
  const tokens = [...text.matchAll(/\S+/g)];
  let idx = Math.ceil(nWords / 2);
  if (caret !== null && tokens.length === nWords) idx = tokens.filter((t) => t.index + t[0].length <= caret).length;
  return Math.min(nWords - 1, Math.max(1, idx));
}

/** Whole seconds as m:ss (rounded down, or up with `up`). */
function clock(sec: number, up = false): string {
  const s = Math.max(0, up ? Math.ceil(sec - 1e-6) : Math.floor(sec + 1e-6));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** The note for a stretch of audio that couldn't be transcribed (it gets no captions). */
export function skippedText(r: Range): string {
  return `No captions for ${clock(r.start)}–${clock(r.end, true)} (that part couldn't be transcribed).`;
}

/** The heading over the words left out of the captions as background voices (kept on the job). */
export function backgroundHeading(n: number): string {
  return n === 1
    ? "1 word was left out as a background voice. Keep it if it is the main talker's speech."
    : `${n} words were left out as background voices. Keep any that are the main talker's speech.`;
}

type Preset = CaptionStyle["preset"];
const PRESETS: { id: Preset; label: string }[] = [
  { id: "bold-pop", label: "Bold pop" },
  { id: "highlight", label: "Highlight" },
  { id: "clean", label: "Clean subtitle" },
];
/** Applied when a preset is picked; size and colors stay the user's. */
const PRESET_Y: Record<Preset, number> = { "bold-pop": 0.75, highlight: 0.75, clean: 0.9 };

type Row = { li: HTMLLIElement; time: HTMLButtonElement; input: HTMLInputElement; split: HTMLButtonElement; merge: HTMLButtonElement };

export class CaptionReview {
  readonly el: HTMLElement;
  private job: Job;
  private readonly progress: HTMLElement;
  private readonly progressLabel: HTMLElement;
  private readonly progressBar: HTMLElement;
  private readonly presetBtns = new Map<Preset, HTMLButtonElement>();
  private readonly size: HTMLInputElement;
  private readonly sizeValue: HTMLElement;
  private readonly y: HTMLInputElement;
  private readonly yValue: HTMLElement;
  private readonly color: HTMLInputElement;
  private readonly accent: HTMLInputElement;
  private readonly linesSection: HTMLElement;
  private readonly count: HTMLElement;
  private readonly list: HTMLUListElement;
  private readonly rows = new Map<string, Row>();
  private readonly capNote: HTMLElement;
  private readonly exportBtn: HTMLButtonElement;
  private readonly backBtn: HTMLButtonElement;
  private readonly skipBtn: HTMLButtonElement;
  private readonly emptyNote: HTMLElement;
  private readonly skippedNote: HTMLElement;
  private readonly backgroundNote: HTMLElement;
  private readonly backgroundHead: HTMLElement;
  private readonly backgroundList: HTMLUListElement;
  private backgroundShown = "";
  private skippedShown = "";
  private sought = false;

  constructor(
    job: Job,
    private readonly host: CaptionHost,
    private readonly player: Player,
  ) {
    this.job = job;
    this.progressLabel = h("div", { class: "big" });
    this.progressBar = h("i", {});
    this.progress = h(
      "div",
      { class: "status-panel", role: "status" },
      this.progressLabel,
      h("div", { class: "bar" }, this.progressBar),
      h("p", { class: "note" }, "The speech model is downloaded once and then kept by this browser. Your video stays on this device."),
    );

    const presets = h("div", { class: "presets", role: "group", "aria-label": "Caption style" });
    for (const p of PRESETS) {
      const btn = h("button", { type: "button", "aria-pressed": "false", onclick: () => this.setStyle({ preset: p.id, y: PRESET_Y[p.id] }) }, p.label);
      this.presetBtns.set(p.id, btn);
      presets.append(btn);
    }
    this.size = h("input", { type: "range", min: 3, max: 12, step: 0.5, "aria-label": "Size" });
    this.size.addEventListener("input", () => this.setStyle({ size: Number(this.size.value) }));
    this.sizeValue = h("b", {});
    this.y = h("input", { type: "range", min: 0.1, max: 0.95, step: 0.01, "aria-label": "Position" });
    this.y.addEventListener("input", () => this.setStyle({ y: Number(this.y.value) }));
    this.yValue = h("b", {});
    this.color = h("input", { type: "color", "aria-label": "Text color" });
    this.color.addEventListener("input", () => this.setStyle({ color: this.color.value }));
    this.accent = h("input", { type: "color", "aria-label": "Highlight color" });
    this.accent.addEventListener("input", () => this.setStyle({ accent: this.accent.value }));
    const style = h(
      "div",
      { class: "settings caption-style" },
      presets,
      h("label", {}, h("span", {}, "Size ", this.sizeValue), this.size),
      h("label", {}, h("span", {}, "Position ", this.yValue), this.y),
      h("div", { class: "colors" }, h("label", {}, this.color, "Text"), h("label", {}, this.accent, "Highlight")),
    );

    this.count = h("span", {});
    this.list = h("ul", { class: "caption-list" });
    this.list.addEventListener("click", (e) => this.onListClick(e));
    this.list.addEventListener("input", (e) => this.onListInput(e));
    this.skippedNote = h("div", { class: "notice warn skipped", hidden: true });
    this.backgroundHead = h("p", {});
    this.backgroundList = h("ul", { class: "bg-word-list" });
    this.backgroundList.addEventListener("click", (e) => {
      const btn = (e.target as Element).closest<HTMLButtonElement>("button[data-start]");
      if (btn) this.host.keepWords(this.job.key, [Number(btn.dataset.start)]);
    });
    this.backgroundNote = h(
      "section",
      { class: "notice background-words", hidden: true, "aria-label": "Words left out as background voices" },
      h(
        "div",
        { class: "bg-word-head" },
        this.backgroundHead,
        h("button", { type: "button", class: "keep-all", onclick: () => this.host.keepWords(this.job.key, backgroundWords(this.job).map((w) => w.start)) }, "Keep all"),
      ),
      this.backgroundList,
    );
    this.linesSection = h("section", { class: "cuts captions", "aria-label": "Caption lines" }, h("h2", {}, "Captions ", this.count), this.list);

    this.capNote = h("div", { class: "notice warn", hidden: true });
    this.exportBtn = h("button", { type: "button", class: "primary", onclick: () => this.host.exportJob(this.job.key, true) }, "Export with captions →");
    this.backBtn = h("button", { type: "button", class: "ghost", onclick: () => this.host.backToCuts(this.job.key) }, "← Back to cuts");
    this.skipBtn = h("button", { type: "button", class: "ghost", onclick: () => this.host.exportJob(this.job.key, false) }, "Skip captions");
    this.emptyNote = h("div", { class: "notice warn", hidden: true, "aria-live": "polite" }, ALL_CUT);
    this.el = h(
      "div",
      { class: "caption-review" },
      this.progress,
      style,
      this.skippedNote,
      this.backgroundNote,
      this.linesSection,
      this.capNote,
      this.emptyNote,
      h(
        "div",
        { class: "actions" },
        this.backBtn,
        this.skipBtn,
        h("span", { class: "spacer" }),
        this.exportBtn,
      ),
    );
    this.el.style.display = "contents";
    this.player.onTime = (t) => this.markActive(t);
    // Draw the preview in the caption font as soon as it is ready (the first frame may predate it).
    loadCaptionFont().then(
      () => this.player.setData(this.playerData(this.job)),
      (err: unknown) => console.warn(err),
    );
    this.render(job);
  }

  destroy(): void {
    this.player.onTime = null;
  }

  playerData(job: Job) {
    return { cuts: job.cuts, duration: job.duration ?? 0, lines: job.lines, style: job.style };
  }

  render(job: Job): void {
    this.job = job;
    const transcribing = job.step === "transcribing";
    this.progress.hidden = !transcribing;
    if (transcribing) {
      const s = this.host.asr(job.key);
      this.progressLabel.textContent = asrLabel(s);
      this.progressBar.style.width = `${Math.round((s?.value ?? 0) * 100)}%`;
    }

    const st = job.style;
    for (const [id, btn] of this.presetBtns) btn.setAttribute("aria-pressed", String(st.preset === id));
    this.setInput(this.size, String(st.size));
    this.sizeValue.textContent = `${st.size}%`;
    this.setInput(this.y, String(st.y));
    this.yValue.textContent = `${Math.round(st.y * 100)}%`;
    this.setInput(this.color, st.color);
    this.setInput(this.accent, st.accent);
    this.accent.disabled = st.preset !== "highlight";

    // Stretches the speech model couldn't read: said plainly, one line each (always as text).
    const skipped = transcribing ? [] : (job.skipped ?? []);
    const shown = skipped.map(skippedText);
    if (shown.join("\n") !== this.skippedShown) {
      this.skippedShown = shown.join("\n");
      this.skippedNote.replaceChildren(...shown.map((t) => h("p", {}, t)));
    }
    this.skippedNote.hidden = !shown.length;
    // Words left out as background voices: each listed with its time (as text), with Keep / Keep all.
    const bg = transcribing ? [] : backgroundWords(job);
    const sig = bg.map((w) => `${w.start}|${w.text}`).join("\n");
    if (sig !== this.backgroundShown) {
      this.backgroundShown = sig;
      this.backgroundHead.textContent = bg.length ? backgroundHeading(bg.length) : "";
      this.backgroundList.replaceChildren(
        ...bg.map((w) => {
          const time = fmtTime(w.start);
          const btn = h("button", { type: "button", "aria-label": `Keep “${w.text}” at ${time}` }, "Keep");
          btn.dataset.start = String(w.start);
          return h("li", {}, h("span", { class: "bg-word-time" }, time), h("span", { class: "bg-word-text" }, w.text), btn);
        }),
      );
    }
    this.backgroundNote.hidden = !bg.length;

    const lines = job.lines ?? [];
    this.linesSection.hidden = transcribing;
    this.count.textContent = `(${lines.length} ${lines.length === 1 ? "line" : "lines"})`;
    this.renderRows(lines);
    if (!transcribing && !this.sought && lines.length) {
      // Park the preview on the first caption so style changes are visible right away.
      this.sought = true;
      if (!lines.some((l) => this.player.time >= l.start && this.player.time < l.end)) this.player.seek(lines[0].start + 0.05);
    }

    const cap = this.host.capMessage(job);
    this.capNote.hidden = !cap;
    this.capNote.textContent = cap ?? "";
    const empty = nothingToExport(job);
    this.emptyNote.hidden = !empty;
    this.exportBtn.disabled = transcribing || !!cap || empty || !lines.length;
    this.skipBtn.disabled = !!cap || empty;
    this.backBtn.hidden = job.step !== "review-captions";
    this.markActive(this.player.time);
  }

  private setInput(input: HTMLInputElement, value: string): void {
    if (document.activeElement !== input && input.value !== value) input.value = value;
  }

  private setStyle(patch: Partial<CaptionStyle>): void {
    this.host.update({ ...this.job, style: { ...this.job.style, ...patch } });
  }

  private setLines(lines: CaptionLine[]): void {
    this.host.update({ ...this.job, lines });
  }

  private renderRows(lines: CaptionLine[]): void {
    const ids = new Set(lines.map((l) => l.id));
    for (const [id, row] of this.rows) {
      if (!ids.has(id)) {
        row.li.remove();
        this.rows.delete(id);
      }
    }
    lines.forEach((line, i) => {
      let row = this.rows.get(line.id);
      if (!row) {
        row = this.makeRow(line.id);
        this.rows.set(line.id, row);
      }
      if (this.list.children[i] !== row.li) this.list.insertBefore(row.li, this.list.children[i] ?? null);
      row.time.textContent = `${fmtTime(line.start)}–${fmtTime(line.end)}`;
      row.time.setAttribute("aria-label", `Play caption ${i + 1} from ${fmtTime(line.start)}`);
      row.input.setAttribute("aria-label", `Caption ${i + 1} text`);
      this.setInput(row.input, line.text);
      row.split.disabled = line.words.length < 2;
      row.merge.disabled = !canMerge(lines, line.id, this.job.cuts);
    });
  }

  private makeRow(id: string): Row {
    const time = h("button", { type: "button", class: "ghost cap-time", "data-act": "seek" });
    const input = h("input", { type: "text", class: "cap-text", spellcheck: "true", autocomplete: "off" });
    const split = h("button", { type: "button", "data-act": "split", title: "Split this line at the cursor" }, "Split");
    const merge = h("button", { type: "button", "data-act": "merge", title: "Merge with the next line" }, "Merge ↓");
    const nudges = h(
      "span",
      { class: "nudges" },
      "Start",
      h("button", { type: "button", "data-act": "start-", "aria-label": "Start earlier" }, "−"),
      h("button", { type: "button", "data-act": "start+", "aria-label": "Start later" }, "+"),
      "End",
      h("button", { type: "button", "data-act": "end-", "aria-label": "End earlier" }, "−"),
      h("button", { type: "button", "data-act": "end+", "aria-label": "End later" }, "+"),
    );
    const li = h("li", { class: "caption-row" }, time, input, h("span", { class: "row-btns" }, split, merge, nudges));
    li.dataset.id = id;
    return { li, time, input, split, merge };
  }

  private onListInput(e: Event): void {
    const input = e.target as HTMLInputElement;
    const id = input.closest<HTMLElement>(".caption-row")?.dataset.id;
    if (id && input.classList.contains("cap-text")) this.setLines(editText(this.job.lines ?? [], id, input.value));
  }

  private onListClick(e: Event): void {
    const btn = (e.target as Element).closest<HTMLButtonElement>("button[data-act]");
    const id = btn?.closest<HTMLElement>(".caption-row")?.dataset.id;
    const lines = this.job.lines ?? [];
    const line = lines.find((l) => l.id === id);
    if (!btn || !line) return;
    const row = this.rows.get(line.id)!;
    const dur = this.job.duration ?? Infinity;
    switch (btn.dataset.act) {
      case "seek":
        this.player.pause();
        this.player.seek(line.start + 0.01);
        return;
      case "split":
        return this.setLines(splitLine(lines, line.id, splitIndex(row.input.value, row.input.selectionStart, line.words.length)));
      case "merge":
        if (canMerge(lines, line.id, this.job.cuts)) this.setLines(mergeWithNext(lines, line.id));
        return;
      // nudge() keeps the line inside [0, duration] and off its neighbours.
      case "start-":
        return this.setLines(nudge(lines, line.id, -NUDGE, 0, dur));
      case "start+":
        return this.setLines(nudge(lines, line.id, NUDGE, 0, dur));
      case "end-":
        return this.setLines(nudge(lines, line.id, 0, -NUDGE, dur));
      case "end+":
        return this.setLines(nudge(lines, line.id, 0, NUDGE, dur));
    }
  }

  /** Marks the row whose line is on screen at source time t (the same rule as the preview and export). */
  private markActive(t: number): void {
    const lines = this.job.lines ?? [];
    const on = captionAt(lines, t);
    for (const line of lines) {
      const row = this.rows.get(line.id);
      if (row) row.li.dataset.active = String(line === on);
    }
  }
}
