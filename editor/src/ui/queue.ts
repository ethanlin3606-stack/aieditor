// The queue: a side list on wide screens, top tabs under 700 px. Patched in place (keyed by job key).
import type { Job } from "../core/queue";
import { h } from "./dom";

export type QueueEntry = { job: Job };

const pct = (p: number) => `${Math.round(p * 100)}%`;

/** One-line status + whether the job is waiting on the user. */
export function jobStatus({ job }: QueueEntry): { text: string; attention: boolean; progress: number | null } {
  if (job.needsFile) return { text: "Re-add the file to continue", attention: true, progress: null };
  switch (job.step) {
    case "queued":
      return { text: "Queued", attention: false, progress: null };
    case "analyzing":
      return { text: `Analyzing ${pct(job.progress)}`, attention: false, progress: job.progress };
    case "review-cuts":
      return job.pendingHeavy === "transcribing"
        ? { text: "Waiting to transcribe", attention: false, progress: null }
        : job.pendingHeavy === "exporting"
          ? { text: "Waiting to export", attention: false, progress: null }
          : { text: "Review cuts", attention: true, progress: null };
    case "transcribing":
      return { text: `Transcribing ${pct(job.progress)}`, attention: false, progress: job.progress };
    case "review-captions":
      return job.pendingHeavy === "exporting"
        ? { text: "Waiting to export", attention: false, progress: null }
        : { text: "Captions ready", attention: true, progress: null };
    case "exporting":
      return { text: `Exporting ${pct(job.progress)}`, attention: false, progress: job.progress };
    case "done":
      return { text: "Done", attention: false, progress: null };
    case "failed":
      return { text: "Failed: retry?", attention: true, progress: null };
  }
}

/** The next job after `currentKey` (wrapping around) that is waiting on the user, or null. */
export function nextNeedingUser(jobs: Job[], currentKey: string): Job | null {
  const i = jobs.findIndex((j) => j.key === currentKey);
  const order = [...jobs.slice(i + 1), ...jobs.slice(0, Math.max(0, i))];
  return order.find((job) => job.key !== currentKey && jobStatus({ job }).attention) ?? null;
}

export class QueueView {
  readonly el: HTMLElement;
  readonly input: HTMLInputElement;
  private readonly list: HTMLUListElement;
  private readonly items = new Map<string, HTMLButtonElement>();

  constructor(onSelect: (key: string) => void, onFiles: (files: File[]) => void) {
    this.list = h("ul", { class: "queue-list" });
    this.input = h("input", {
      type: "file",
      id: "add-input",
      class: "visually-hidden",
      multiple: true,
      accept: "video/*,.mp4,.mov,.m4v,.webm",
    });
    this.input.addEventListener("change", () => {
      const files = [...(this.input.files ?? [])];
      this.input.value = "";
      if (files.length) onFiles(files);
    });
    this.el = h(
      "nav",
      { class: "queue", "aria-label": "Video queue" },
      h("h2", {}, "Queue"),
      this.list,
      h("label", { class: "add-btn" }, "+ Add videos", this.input),
    );
    this.list.addEventListener("click", (e) => {
      const btn = (e.target as Element).closest<HTMLButtonElement>(".queue-item");
      if (btn?.dataset.key) onSelect(btn.dataset.key);
    });
  }

  update(entries: QueueEntry[], selected: string | null): void {
    const keys = new Set(entries.map((e) => e.job.key));
    for (const [key, el] of this.items) {
      if (!keys.has(key)) {
        el.parentElement?.remove();
        this.items.delete(key);
      }
    }
    entries.forEach((entry, i) => {
      const { job } = entry;
      let btn = this.items.get(job.key);
      if (!btn) {
        btn = h(
          "button",
          { type: "button", class: "queue-item" },
          h("span", { class: "q-name" }, h("i", { class: "dot", "aria-hidden": "true" }), h("span", {})),
          h("span", { class: "q-status" }),
          h("span", { class: "bar", hidden: true }, h("i", {})),
        );
        btn.dataset.key = job.key;
        this.items.set(job.key, btn);
      }
      const li = btn.parentElement ?? h("li", {}, btn);
      if (this.list.children[i] !== li) this.list.insertBefore(li, this.list.children[i] ?? null);
      const st = jobStatus(entry);
      btn.dataset.step = job.step;
      btn.dataset.attention = String(st.attention);
      btn.setAttribute("aria-current", String(job.key === selected));
      (btn.querySelector(".q-name > span") as HTMLElement).textContent = job.name;
      (btn.querySelector(".q-status") as HTMLElement).textContent = st.text;
      const bar = btn.querySelector(".bar") as HTMLElement;
      bar.hidden = st.progress === null;
      (bar.firstElementChild as HTMLElement).style.width = pct(st.progress ?? 0);
    });
  }
}
