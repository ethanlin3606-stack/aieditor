import { activeWordIndex, type CaptionLine } from "../core/captions";
import type { CaptionStyle } from "../core/queue";
import { CAPTION_FAMILY } from "./captionFont";

export type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

const FONT_FAMILY = `${CAPTION_FAMILY}, sans-serif`;
const OUTLINE = "rgba(0, 0, 0, 0.9)";
const BOX = "rgba(0, 0, 0, 0.55)";
const MAX_WIDTH = 0.9; // of the frame width
const LINE_HEIGHT = 1.2;

/**
 * Draws one caption line onto a w×h frame. Shared by the preview and the export so they look identical.
 * `srcT` is the source time, used to pick the active word in the "highlight" preset.
 */
export function drawCaption(
  ctx: Ctx2D,
  w: number,
  h: number,
  lineAtT: CaptionLine | null,
  style: CaptionStyle,
  srcT: number,
): void {
  if (!lineAtT) return;
  const tokens = lineAtT.text.split(/\s+/).filter(Boolean);
  if (!tokens.length) return;

  const clean = style.preset === "clean";
  const px = Math.max(1, Math.round((h * style.size * (clean ? 0.75 : 1)) / 100));
  const active = style.preset === "highlight" ? activeWordIndex(lineAtT, srcT) : -1;

  ctx.save();
  ctx.font = `800 ${px}px ${FONT_FAMILY}`;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.lineJoin = "round";

  // Greedy word wrap into rows that fit MAX_WIDTH of the frame.
  const space = ctx.measureText(" ").width;
  const widths = tokens.map((t) => ctx.measureText(t).width);
  const rows: { first: number; last: number; width: number }[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const row = rows[rows.length - 1];
    if (row && row.width + space + widths[i] <= w * MAX_WIDTH) {
      row.last = i;
      row.width += space + widths[i];
    } else {
      rows.push({ first: i, last: i, width: widths[i] });
    }
  }

  const rowH = px * LINE_HEIGHT;
  const top = style.y * h - (rows.length * rowH) / 2;

  if (clean) {
    const pad = px * 0.35;
    const boxW = Math.max(...rows.map((r) => r.width)) + pad * 2;
    ctx.fillStyle = BOX;
    ctx.beginPath();
    ctx.roundRect(w / 2 - boxW / 2, top - pad, boxW, rows.length * rowH + pad * 2, pad);
    ctx.fill();
  } else {
    ctx.strokeStyle = OUTLINE;
    ctx.lineWidth = Math.max(2, px * 0.18);
  }

  rows.forEach((row, r) => {
    const y = top + rowH * (r + 0.5);
    let x = w / 2 - row.width / 2;
    for (let i = row.first; i <= row.last; i++) {
      if (!clean) ctx.strokeText(tokens[i], x, y);
      ctx.fillStyle = i === active ? style.accent : style.color;
      ctx.fillText(tokens[i], x, y);
      x += widths[i] + space;
    }
  });
  ctx.restore();
}
