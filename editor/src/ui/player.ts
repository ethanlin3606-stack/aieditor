// Preview player: a <video> that skips approved cuts by seeking, with captions drawn on an overlay canvas.
import type { CaptionLine } from "../core/captions";
import type { Cut } from "../core/cuts";
import type { CaptionStyle } from "../core/queue";
import { drawCaption } from "./drawCaption";
import { fmtTime, h } from "./dom";

export type PlayerData = { cuts: Cut[]; duration: number; lines?: CaptionLine[]; style: CaptionStyle };

const AUDITION_PAD = 2; // seconds before/after a cut when auditioning it
const EPS = 0.02;

/** Auditioning one cut: phase 1 plays the span as-is, phase 2 plays it again with the cut skipped. */
type Audition = { cut: Cut; from: number; to: number; phase: 1 | 2 };

export class Player {
  readonly el: HTMLElement;
  readonly video: HTMLVideoElement;
  private readonly stage: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly timeLabel: HTMLElement;
  private readonly playBtn: HTMLButtonElement;
  private data: PlayerData | null = null;
  private audition: Audition | null = null;
  private raf = 0;
  private resize: ResizeObserver;
  /** Called with the current source time whenever it changes (for the timeline playhead). */
  onTime: ((t: number) => void) | null = null;

  constructor() {
    this.video = h("video", { playsinline: "", preload: "auto", "aria-label": "Video preview" });
    this.canvas = h("canvas", { "aria-hidden": "true" });
    this.stage = h("div", { class: "stage" }, this.video, this.canvas);
    this.playBtn = h("button", { type: "button", onclick: () => this.toggle() }, "Play");
    this.timeLabel = h("span", { class: "time" }, "0:00.0");
    this.el = h(
      "div",
      { class: "player" },
      this.stage,
      h(
        "div",
        { class: "transport" },
        this.playBtn,
        h("button", { type: "button", class: "primary", onclick: () => this.previewWhole() }, "Preview whole video"),
        this.timeLabel,
      ),
    );
    this.stage.addEventListener("click", () => this.toggle());
    const v = this.video;
    v.addEventListener("play", () => this.startLoop());
    v.addEventListener("pause", () => this.renderState());
    v.addEventListener("timeupdate", () => this.frame());
    v.addEventListener("seeked", () => this.frame());
    v.addEventListener("loadedmetadata", () => this.layout());
    this.resize = new ResizeObserver(() => this.layout());
    this.resize.observe(this.stage);
  }

  setSource(url: string | null): void {
    if (url === null) {
      this.video.removeAttribute("src");
      this.video.load();
    } else if (this.video.getAttribute("src") !== url) {
      this.video.src = url;
    }
  }

  setData(data: PlayerData): void {
    this.data = data;
    this.frame();
  }

  get time(): number {
    return this.video.currentTime;
  }

  seek(t: number): void {
    this.audition = null;
    this.video.currentTime = Math.max(0, Math.min(t, this.duration()));
  }

  seekBy(d: number): void {
    this.seek(this.video.currentTime + d);
  }

  /** Plays from the start with approved cuts skipped and captions drawn. */
  previewWhole(): void {
    this.audition = null;
    this.video.playbackRate = 1;
    this.video.currentTime = 0;
    void this.video.play().catch(() => undefined);
  }

  /** 2 s before → through the cut → 2 s after; then the same span with the cut skipped. */
  playCut(cut: Cut): void {
    const from = Math.max(0, cut.start - AUDITION_PAD);
    const to = Math.min(this.duration(), cut.end + AUDITION_PAD);
    this.audition = { cut, from, to, phase: 1 };
    this.video.playbackRate = 1;
    this.video.currentTime = from;
    void this.video.play().catch(() => undefined);
  }

  toggle(): void {
    if (this.video.paused) void this.video.play().catch(() => undefined);
    else this.video.pause();
  }

  pause(): void {
    this.video.pause();
    this.video.playbackRate = 1;
  }

  /** L: play; pressed again while playing, speeds up to 1.5× then 2×. */
  playFaster(): void {
    if (this.video.paused) {
      this.video.playbackRate = 1;
      void this.video.play().catch(() => undefined);
    } else {
      this.video.playbackRate = this.video.playbackRate >= 1.5 ? 2 : 1.5;
    }
  }

  destroy(): void {
    cancelAnimationFrame(this.raf);
    this.resize.disconnect();
    this.onTime = null;
    this.video.pause();
    this.setSource(null);
  }

  private duration(): number {
    const d = this.video.duration;
    return Number.isFinite(d) ? d : (this.data?.duration ?? 0);
  }

  private startLoop(): void {
    this.renderState();
    cancelAnimationFrame(this.raf);
    const tick = () => {
      this.frame();
      if (!this.video.paused) this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }

  private renderState(): void {
    this.playBtn.textContent = this.video.paused ? "Play" : "Pause";
  }

  /** Skip checks (while playing), caption overlay and time label. */
  private frame(): void {
    const v = this.video;
    if (!v.paused && !v.seeking) this.skip();
    const t = v.currentTime;
    this.timeLabel.textContent = `${fmtTime(t)} / ${fmtTime(this.duration())}`;
    this.draw(t);
    this.onTime?.(t);
  }

  private skip(): void {
    const v = this.video;
    const t = v.currentTime;
    const a = this.audition;
    if (a) {
      if (t >= a.to - EPS || v.ended) {
        if (a.phase === 1) {
          a.phase = 2;
          v.currentTime = a.from;
          if (v.ended) void v.play().catch(() => undefined);
        } else {
          this.audition = null;
          v.pause();
        }
        return;
      }
      if (a.phase === 2 && t >= a.cut.start - EPS && t < a.cut.end - EPS) v.currentTime = a.cut.end;
      return;
    }
    const cut = this.data?.cuts.find((c) => c.state === "approved" && t >= c.start - EPS && t < c.end - EPS);
    if (!cut) return;
    if (cut.end >= this.duration() - EPS) v.pause();
    v.currentTime = cut.end;
  }

  /** Positions the overlay canvas exactly over the letterboxed video picture. */
  private layout(): void {
    const box = this.stage.getBoundingClientRect();
    const vw = this.video.videoWidth || 16;
    const vh = this.video.videoHeight || 9;
    const scale = Math.min(box.width / vw, box.height / vh) || 0;
    const w = vw * scale;
    const hgt = vh * scale;
    const c = this.canvas;
    c.style.width = `${w}px`;
    c.style.height = `${hgt}px`;
    c.style.left = `${(box.width - w) / 2}px`;
    c.style.top = `${(box.height - hgt) / 2}px`;
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.max(1, Math.round(w * dpr));
    c.height = Math.max(1, Math.round(hgt * dpr));
    this.draw(this.video.currentTime);
  }

  private draw(t: number): void {
    const ctx = this.canvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    const lines = this.data?.lines;
    if (!lines?.length || !this.data) return;
    const line = lines.find((l) => t >= l.start && t < l.end) ?? null;
    drawCaption(ctx, this.canvas.width, this.canvas.height, line, this.data.style, t);
  }
}
