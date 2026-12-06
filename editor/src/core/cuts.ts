import type { Range } from "./types";

export type CutState = "pending" | "approved" | "declined";
export type Cut = { id: string; start: number; end: number; state: CutState; edited: boolean };

const MIN_CUT = 0.05;
const EPS = 1e-9;

const byStart = (a: Range, b: Range) => a.start - b.start;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const overlaps = (a: Range, b: Range) => a.start < b.end && b.start < a.end;

/** Deterministic id from the (rounded) start time; callers dedupe via the counter suffix. */
function makeIds(starts: number[]): string[] {
  const seen = new Map<string, number>();
  return starts.map((s) => {
    const base = `c${Math.round(s * 1000)}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return n === 0 ? base : `${base}-${n}`;
  });
}

/** Shrinks each silence by `padding` (not at 0 or `duration`); drops cuts under 0.05 s. */
export function proposeCuts(silences: Range[], duration: number, padding: number): Cut[] {
  const ranges = [...silences]
    .sort(byStart)
    .map((s) => ({
      start: s.start <= 0 ? 0 : s.start + padding,
      end: s.end >= duration ? duration : s.end - padding,
    }))
    .filter((r) => r.end - r.start >= MIN_CUT - EPS);
  const ids = makeIds(ranges.map((r) => r.start));
  return ranges.map((r, i) => ({ id: ids[i], start: r.start, end: r.end, state: "pending", edited: false }));
}

/** Keeps edited / non-pending cuts; adds fresh pending proposals that don't overlap them. */
export function reproposeCuts(prev: Cut[], silences: Range[], duration: number, padding: number): Cut[] {
  const kept = prev.filter((c) => c.edited || c.state !== "pending");
  const taken = new Set(kept.map((c) => c.id));
  const fresh = proposeCuts(silences, duration, padding)
    .filter((c) => !kept.some((k) => overlaps(c, k)))
    .map((c) => {
      let id = c.id;
      for (let n = 1; taken.has(id); n++) id = `${c.id}-r${n}`;
      taken.add(id);
      return { ...c, id };
    });
  return [...kept, ...fresh].sort(byStart);
}

export function setState(cuts: Cut[], id: string, state: CutState): Cut[] {
  return cuts.map((c) => (c.id === id ? { ...c, state } : { ...c }));
}

/** Moves a cut's edges (clamped to [0, duration]); merges with any cut it now overlaps. */
export function setEdges(cuts: Cut[], id: string, start: number, end: number, duration: number): Cut[] {
  const target = cuts.find((c) => c.id === id);
  if (!target) return cuts.map((c) => ({ ...c }));
  let s = clamp(Math.min(start, end), 0, duration);
  let e = clamp(Math.max(start, end), 0, duration);
  let state: CutState = target.state;
  const rest: Cut[] = [];
  for (const c of cuts) {
    if (c.id === id) continue;
    if (overlaps({ start: s, end: e }, c)) {
      s = Math.min(s, c.start);
      e = Math.max(e, c.end);
      if (c.state === "approved") state = "approved";
    } else {
      rest.push({ ...c });
    }
  }
  // Growing may now touch further cuts; absorb until stable.
  const merged: Cut = { id, start: s, end: e, state, edited: true };
  const out = [...rest, merged].sort(byStart);
  const again = out.find((c) => c.id !== id && overlaps(c, merged));
  return again ? setEdges(out, id, s, e, duration) : out;
}

function approvedRanges(cuts: Cut[], duration: number): Range[] {
  const rs = cuts
    .filter((c) => c.state === "approved")
    .map((c) => ({ start: clamp(c.start, 0, duration), end: clamp(c.end, 0, duration) }))
    .filter((r) => r.end > r.start)
    .sort(byStart);
  const merged: Range[] = [];
  for (const r of rs) {
    const last = merged[merged.length - 1];
    if (last && r.start <= last.end) last.end = Math.max(last.end, r.end);
    else merged.push({ ...r });
  }
  return merged;
}

/** Source ranges that remain after removing approved cuts only. */
export function keptRanges(cuts: Cut[], duration: number): Range[] {
  const kept: Range[] = [];
  let pos = 0;
  for (const r of approvedRanges(cuts, duration)) {
    if (r.start > pos) kept.push({ start: pos, end: r.start });
    pos = r.end;
  }
  if (pos < duration) kept.push({ start: pos, end: duration });
  return kept;
}

export function outputDuration(cuts: Cut[], duration: number): number {
  return keptRanges(cuts, duration).reduce((sum, r) => sum + (r.end - r.start), 0);
}

/** Source time -> output time; null when t lies inside an approved cut. */
export function toOutputTime(cuts: Cut[], duration: number, t: number): number | null {
  let removed = 0;
  for (const r of approvedRanges(cuts, duration)) {
    if (t > r.start && t < r.end) return null;
    if (r.end <= t) removed += r.end - r.start;
  }
  return t - removed;
}

/** Output time -> source time. */
export function toSourceTime(cuts: Cut[], duration: number, outT: number): number {
  let acc = 0;
  const kept = keptRanges(cuts, duration);
  for (const r of kept) {
    const len = r.end - r.start;
    if (outT < acc + len) return r.start + (outT - acc);
    acc += len;
  }
  return kept.length ? kept[kept.length - 1].end : 0;
}
