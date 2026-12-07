// Export screen: where the file goes (save picker in full mode, memory in light mode), progress with
// time left and Cancel, then Share / Download (light mode) and "Open next video in queue".
import type { Mode } from "../core/capabilities";
import { outputDuration } from "../core/cuts";
import type { Job } from "../core/queue";
import type { ExportTarget } from "../media/client";
import { opfsSupported, tempName } from "../media/tempFiles";
import { fmtDur, h } from "./dom";

/**
 * A finished export: written to a file the user picked; or ready to share/download ("buffer": a File in
 * OPFS when `temp` names it, else an in-memory Blob); or already shared (its temp file removed).
 */
export type ExportResult =
  | { kind: "file"; name: string }
  | { kind: "buffer"; name: string; blob: Blob; url: string; temp?: string }
  | { kind: "shared"; name: string };

export type ExportHost = {
  /** Stops a running export (the job returns to caption review) or takes a waiting one out of line. */
  cancel(key: string): void;
  /** The next job that waits on the user, if any. */
  next(key: string): Job | null;
  open(key: string): void;
  /** The share sheet took the file: its temporary copy can go. */
  shared(key: string): void;
};

/** "talk.mov" → "talk-cut.mp4". */
export function outputName(name: string, container: Mode["container"]): string {
  const dot = name.lastIndexOf(".");
  return `${dot > 0 ? name.slice(0, dot) : name}-cut.${container}`;
}

/** Seconds left from elapsed seconds and progress (0..1); null until there's enough to go on. */
export function timeLeft(elapsedSec: number, p: number): number | null {
  if (p < 0.02 || elapsedSec <= 0) return null;
  return Math.max(0, (elapsedSec * (1 - p)) / p);
}

/** Test hook: e2e runs force an in-memory export in full mode so the output can be inspected. */
const forceBuffer = () => (globalThis as { __FORCE_BUFFER_EXPORT__?: unknown }).__FORCE_BUFFER_EXPORT__ === true;

type SavePicker = (opts: {
  suggestedName: string;
  types: { description: string; accept: Record<string, string[]> }[];
}) => Promise<FileSystemFileHandle>;

/**
 * Where an export goes. Full mode asks for a file with the save picker, so call this straight from a
 * click (the picker needs the user's gesture). Resolves null when the user closes the picker.
 */
export async function pickTarget(mode: Mode, name: string): Promise<ExportTarget | null> {
  const picker = (window as unknown as { showSaveFilePicker?: SavePicker }).showSaveFilePicker;
  if (forceBuffer()) return { kind: "buffer" };
  // Light mode: stream into a temp file on disk (OPFS); memory only where the browser has no OPFS.
  if (mode.kind !== "full" || !picker) return opfsSupported() ? { kind: "opfs", name: tempName(mode.container) } : { kind: "buffer" };
  const mime = mode.container === "mp4" ? "video/mp4" : "video/webm";
  try {
    const handle = await picker.call(window, {
      suggestedName: outputName(name, mode.container),
      types: [{ description: mode.container === "mp4" ? "MP4 video" : "WebM video", accept: { [mime]: [`.${mode.container}`] } }],
    });
    return { kind: "file", handle };
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") return null;
    throw err;
  }
}

export type ExportInfo = { startedAt: number | null; result: ExportResult | null; target: ExportTarget["kind"] | null };

export class ExportView {
  readonly el: HTMLElement;
  private readonly title: HTMLElement;
  private readonly length: HTMLElement;
  private readonly detail: HTMLElement;
  private readonly bar: HTMLElement;
  private readonly barWrap: HTMLElement;
  private readonly cancelBtn: HTMLButtonElement;
  private readonly deliver: HTMLElement;
  private readonly nextBtn: HTMLButtonElement;
  private readonly nextNote: HTMLElement;
  private shownResult: ExportResult | null = null;

  constructor(
    private readonly key: string,
    private readonly host: ExportHost,
  ) {
    this.title = h("div", { class: "big" });
    this.length = h("p", { class: "note out-length" });
    this.detail = h("p", { class: "note" });
    this.bar = h("i", {});
    this.barWrap = h("div", { class: "bar" }, this.bar);
    this.cancelBtn = h("button", { type: "button", onclick: () => this.host.cancel(this.key) }, "Cancel");
    this.deliver = h("div", { class: "deliver" });
    this.nextBtn = h("button", { type: "button", class: "primary", onclick: () => this.openNext() }, "Open next video in queue");
    this.nextNote = h("p", { class: "note" }, "No other video in the queue needs you right now.");
    this.el = h(
      "div",
      { class: "status-panel export-panel", role: "status" },
      this.title,
      this.length,
      this.barWrap,
      this.detail,
      h("div", { class: "actions" }, this.cancelBtn),
      this.deliver,
      h("div", { class: "actions done-actions" }, this.nextBtn),
      this.nextNote,
    );
  }

  render(job: Job, info: ExportInfo): void {
    const done = job.step === "done";
    const running = job.step === "exporting";
    const pct = Math.round(job.progress * 100);
    this.title.textContent = done ? "Done" : running ? `Exporting ${pct}%` : "Waiting to export";
    const out = outputDuration(job.cuts, job.duration ?? 0);
    this.length.textContent = `Finished video: ${fmtDur(out)}`;
    this.length.dataset.seconds = String(out);
    this.barWrap.hidden = done;
    this.bar.style.width = `${running ? pct : done ? 100 : 0}%`;
    this.cancelBtn.hidden = done;
    this.cancelBtn.textContent = running ? "Cancel export" : "Don't export";

    let detail = "";
    if (running) {
      const left = info.startedAt === null ? null : timeLeft((performance.now() - info.startedAt) / 1000, job.progress);
      detail = left === null ? "Estimating time left…" : `About ${fmtDur(Math.ceil(left))} left`;
      if (info.target === "buffer") detail += " · the file is built in this browser's memory";
      if (info.target === "opfs") detail += " · the file is written to this browser's storage";
    } else if (!done) {
      detail = "Starts when the video ahead of it has finished its step.";
    } else if (info.result?.kind === "file") {
      detail = `Saved as “${info.result.name}”.`;
    } else if (info.result?.kind === "shared") {
      detail = `Shared “${info.result.name}”. The temporary copy on this device was removed.`;
    } else if (!info.result) {
      detail = "This export finished before the page was reloaded.";
    } else {
      detail = "Your video is ready.";
    }
    this.detail.textContent = detail;

    if (info.result !== this.shownResult) {
      this.shownResult = info.result;
      this.deliver.replaceChildren(...(info.result?.kind === "buffer" ? this.deliverButtons(info.result) : []));
    }
    this.deliver.hidden = !done;

    const next = done ? this.host.next(this.key) : null;
    this.nextBtn.parentElement!.hidden = !done;
    this.nextBtn.disabled = !next;
    this.nextNote.hidden = !done || !!next;
  }

  /** Share sheet where the browser can share files (phones), else a download link. */
  private deliverButtons(r: Extract<ExportResult, { kind: "buffer" }>): HTMLElement[] {
    const file = new File([r.blob], r.name, { type: r.blob.type });
    const download = h("a", { class: "button primary", href: r.url, download: r.name }, `Download ${r.name}`);
    const nav = navigator as Navigator & { canShare?: (d: ShareData) => boolean };
    if (!nav.canShare?.({ files: [file] }) || !nav.share) return [download];
    const error = h("p", { class: "error", hidden: true, role: "alert" });
    const share = h(
      "button",
      {
        type: "button",
        class: "primary",
        onclick: () => {
          error.hidden = true;
          nav.share({ files: [file], title: r.name }).then(() => this.host.shared(this.key), (err: unknown) => {
            if (err instanceof DOMException && err.name === "AbortError") return; // the user closed the sheet
            error.textContent = "Sharing didn't work. Use the download link instead.";
            error.hidden = false;
            download.hidden = false;
          });
        },
      },
      "Save or share video",
    );
    download.classList.remove("primary");
    download.hidden = true;
    return [share, download, error];
  }

  private openNext(): void {
    const next = this.host.next(this.key);
    if (next) this.host.open(next.key);
  }
}
