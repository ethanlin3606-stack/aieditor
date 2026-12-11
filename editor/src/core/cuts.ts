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

/** A word's time span (core/captions' Word without its text). */
type Span = { start: number; end: number };

/** Whether a word touches the inside of a cut (a zero-length word counts when strictly inside). */
const wordIn = (w: Span, c: Range) => w.start < c.end && Math.max(w.end, w.start) > c.start;

/**
 * The word guard: once a job has words, no cut may cover one. A cut overlapping words keeps its longest
 * word-free piece whose pause between neighbouring words (or the start / `duration`) is at least
 * `minPause`, with `padding` kept next to each word where it fits (the piece keeps at least 0.05 s); it
 * is dropped when no piece sits in such a pause. Word times spill a little into pauses, so up to
 * `padding` on each side is tolerated (a word spilling less than the padding doesn't touch the cut at
 * all, so a little more mustn't drop it). Cuts touching no word are returned as they are (same object).
 * `words` need not be sorted.
 */
export function guardWords(cuts: Cut[], words: Span[], minPause: number, padding: number, duration = Infinity): Cut[] {
  if (!words.length) return cuts;
  const ws = [...words].sort(byStart);
  // Running max of word ends, so the words touching a cut are found without scanning them all.
  const maxEnd: number[] = [];
  ws.forEach((w, i) => maxEnd.push(Math.max(i ? maxEnd[i - 1] : -Infinity, w.end, w.start)));
  const minGap = minPause - 2 * padding - EPS;
  const out: Cut[] = [];
  for (const c of cuts) {
    let hi = 0; // becomes the first word starting at or after the cut's end
    for (let top = ws.length; hi < top; ) {
      const m = (hi + top) >> 1;
      if (ws[m].start < c.end) hi = m + 1;
      else top = m;
    }
    let first = hi;
    while (first > 0 && maxEnd[first - 1] > c.start) first--;
    const near = ws.slice(first, hi);
    const inside = near.filter((w) => wordIn(w, c));
    if (!inside.length) {
      out.push(c);
      continue;
    }
    // Where the pause around the cut's own edges begins and ends (the nearest words outside the cut).
    let before = first > 0 ? maxEnd[first - 1] : 0;
    for (const w of near) if (!wordIn(w, c)) before = Math.max(before, w.end);
    const after = hi < ws.length ? ws[hi].start : duration;
    type Piece = { start: number; end: number; gap: number; padStart: boolean; padEnd: boolean };
    const pieces: Piece[] = [];
    let pos = c.start;
    let afterWord = false;
    for (const w of inside) {
      pieces.push({ start: pos, end: w.start, gap: w.start - (afterWord ? pos : before), padStart: afterWord, padEnd: true });
      pos = Math.max(pos, w.end);
      afterWord = true;
    }
    pieces.push({ start: pos, end: c.end, gap: after - pos, padStart: true, padEnd: false });
    let best: Piece | null = null;
    for (const p of pieces) {
      const len = p.end - p.start;
      if (p.gap >= minGap && len >= MIN_CUT - EPS && (!best || len > best.end - best.start)) best = p;
    }
    if (!best) continue;
    const sides = Number(best.padStart) + Number(best.padEnd);
    const pad = sides ? Math.max(0, Math.min(padding, (best.end - best.start - MIN_CUT) / sides)) : 0;
    out.push({ ...c, start: best.start + (best.padStart ? pad : 0), end: best.end - (best.padEnd ? pad : 0) });
  }
  return out;
}

/** How many approved or edited cuts in `before` the guard shortened or removed (for a notice). */
export function guardChanges(before: Cut[], after: Cut[]): number {
  const byId = new Map(after.map((c) => [c.id, c]));
  return before.filter((c) => {
    if (c.state !== "approved" && !c.edited) return false;
    const a = byId.get(c.id);
    return !a || Math.abs(a.start - c.start) > EPS || Math.abs(a.end - c.end) > EPS;
  }).length;
}

/**
 * Where a dragged or nudged edge of `cut` may go: not past the nearest word on either side of the cut
 * (its middle decides which side a word is on). `start`/`end` are the wanted edges.
 */
export function clampToWords(words: Span[], cut: Range, start: number, end: number): { start: number; end: number } {
  const mid = (cut.start + cut.end) / 2;
  let lo = -Infinity;
  let hi = Infinity;
  for (const w of words) {
    if (w.start < mid) lo = Math.max(lo, w.end);
    else hi = Math.min(hi, w.start);
  }
  if (lo >= hi) return { start, end };
  return { start: Math.max(start, lo), end: Math.min(end, hi) };
}

/**
 * The share (0..1) of `r` that lies inside `ranges` (sorted, non-overlapping), e.g. how much of a cut is
 * background voices. A zero-length `r` is 1 when inside one of them, else 0.
 */
export function coveredFraction(r: Range, ranges: Range[]): number {
  const len = r.end - r.start;
  if (len <= 0) return ranges.some((x) => r.start >= x.start && r.start < x.end) ? 1 : 0;
  // Binary search for the first range ending after r.start.
  let lo = 0;
  for (let hi = ranges.length; lo < hi; ) {
    const m = (lo + hi) >> 1;
    if (ranges[m].end <= r.start) lo = m + 1;
    else hi = m;
  }
  let inside = 0;
  for (let i = lo; i < ranges.length && ranges[i].start < r.end; i++) inside += Math.min(r.end, ranges[i].end) - Math.max(r.start, ranges[i].start);
  return Math.max(0, Math.min(1, inside / len));
}
