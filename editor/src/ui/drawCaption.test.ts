import { describe, expect, it } from "vitest";
import type { CaptionLine } from "../core/captions";
import type { CaptionStyle } from "../core/queue";
import { drawCaption, type Ctx2D } from "./drawCaption";

type Call = { op: string; text?: string; fill?: string; x?: number; y?: number; font?: string };

function fakeCtx() {
  const calls: Call[] = [];
  const ctx = {
    font: "",
    fillStyle: "" as unknown,
    strokeStyle: "" as unknown,
    lineWidth: 1,
    lineJoin: "miter",
    textAlign: "start",
    textBaseline: "alphabetic",
    save: () => calls.push({ op: "save" }),
    restore: () => calls.push({ op: "restore" }),
    measureText: (t: string) => ({ width: t.length * 10 }),
    fillText(text: string, x: number, y: number) {
      calls.push({ op: "fill", text, fill: String(this.fillStyle), x, y, font: this.font });
    },
    strokeText(text: string, x: number, y: number) {
      calls.push({ op: "stroke", text, x, y });
    },
    beginPath: () => calls.push({ op: "beginPath" }),
    roundRect: () => calls.push({ op: "roundRect" }),
    fill() {
      calls.push({ op: "box", fill: String(this.fillStyle) });
    },
  };
  return { ctx: ctx as unknown as Ctx2D, calls };
}

const line: CaptionLine = {
  id: "l0",
  text: "hello big world",
  start: 0,
  end: 3,
  words: [
    { text: "hello", start: 0, end: 1 },
    { text: "big", start: 1, end: 2 },
    { text: "world", start: 2, end: 3 },
  ],
};
const style = (preset: CaptionStyle["preset"]): CaptionStyle => ({ preset, size: 5, y: 0.8, color: "#fff", accent: "#ff0" });

describe("drawCaption", () => {
  it("draws nothing without a line", () => {
    const { ctx, calls } = fakeCtx();
    drawCaption(ctx, 1000, 1000, null, style("bold-pop"), 0);
    expect(calls.filter((c) => c.op === "fill")).toEqual([]);
  });

  it("bold-pop outlines and fills every word in the text colour with Montserrat 800", () => {
    const { ctx, calls } = fakeCtx();
    drawCaption(ctx, 1000, 1000, line, style("bold-pop"), 1.5);
    const fills = calls.filter((c) => c.op === "fill");
    expect(fills.map((c) => c.text)).toEqual(["hello", "big", "world"]);
    expect(new Set(fills.map((c) => c.fill))).toEqual(new Set(["#fff"]));
    expect(calls.filter((c) => c.op === "stroke")).toHaveLength(3);
    expect(fills[0].font).toBe("800 50px Montserrat, sans-serif");
    expect(fills[0].y).toBeCloseTo(800, 0);
  });

  it("highlight colours the active word with the accent", () => {
    const { ctx, calls } = fakeCtx();
    drawCaption(ctx, 1000, 1000, line, style("highlight"), 1.5);
    const fills = calls.filter((c) => c.op === "fill");
    expect(fills.map((c) => [c.text, c.fill])).toEqual([
      ["hello", "#fff"],
      ["big", "#ff0"],
      ["world", "#fff"],
    ]);
  });

  it("clean draws a box behind smaller text and no outline", () => {
    const { ctx, calls } = fakeCtx();
    drawCaption(ctx, 1000, 1000, line, style("clean"), 1.5);
    expect(calls.some((c) => c.op === "box")).toBe(true);
    expect(calls.filter((c) => c.op === "stroke")).toEqual([]);
    const fills = calls.filter((c) => c.op === "fill");
    expect(fills[0].font).not.toContain("50px");
  });

  it("wraps long lines to fit the frame width", () => {
    const { ctx, calls } = fakeCtx();
    drawCaption(ctx, 120, 1000, line, style("bold-pop"), 0);
    const ys = new Set(calls.filter((c) => c.op === "fill").map((c) => c.y));
    expect(ys.size).toBeGreaterThan(1);
  });
});
