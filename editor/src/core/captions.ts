import { keptRanges, toOutputTime, type Cut } from "./cuts";

/** `db`: the word's own loudness (see core/silence spanDb), when the analysis was in memory to measure it. */
export type Word = { text: string; start: number; end: number; db?: number };
/** start/end are in source time. */
export type CaptionLine = { id: string; words: Word[]; text: string; start: number; end: number };
export type GroupOpts = { maxWords: number; maxDur: number };

const MAX_GAP = 0.6;
const DEFAULT_OPTS: GroupOpts = { maxWords: 3, maxDur: 1.2 };

const joinText = (words: Word[]) => words.map((x) => x.text).join(" ");

function lineId(start: number): string {
  return `l${Math.round(start * 1000)}`;
}

/** Makes ids unique by suffixing repeats (deterministic). */
function dedupeIds(lines: CaptionLine[]): CaptionLine[] {
  const seen = new Map<string, number>();
  return lines.map((l) => {
    const n = seen.get(l.id) ?? 0;
    seen.set(l.id, n + 1);
    return n === 0 ? l : { ...l, id: `${l.id}-${n}` };
  });
}

function makeLine(words: Word[]): CaptionLine {
  return {
    id: lineId(words[0].start),
    words,
    text: joinText(words),
    start: words[0].start,
    end: words[words.length - 1].end,
  };
}

/**
 * A background word: its own loudness is below `backgroundBelowDb` (the main talker's level minus the
 * "Background voices" setting; null is Off). A word with no measured loudness never is.
 */
export function isBackgroundWord(w: Word, backgroundBelowDb: number | null): boolean {
  return backgroundBelowDb !== null && w.db !== undefined && w.db < backgroundBelowDb;
}

/** The words that are not background (same objects, same order). */
export function foregroundWords(words: Word[], backgroundBelowDb: number | null): Word[] {
  return backgroundBelowDb === null ? words : words.filter((w) => !isBackgroundWord(w, backgroundBelowDb));
}

/**
 * Groups words into short lines; new line at maxWords, maxDur, a gap > 0.6 s, or an approved cut between
 * words. Background words (see isBackgroundWord) are left out.
 */
export function groupWords(words: Word[], cuts: Cut[], opts: GroupOpts = DEFAULT_OPTS, backgroundBelowDb: number | null = null): CaptionLine[] {
  const approved = cuts.filter((c) => c.state === "approved");
  const groups: Word[][] = [];
  let cur: Word[] = [];
  for (const word of foregroundWords(words, backgroundBelowDb)) {
    if (cur.length) {
      const prev = cur[cur.length - 1];
      const split =
        cur.length >= opts.maxWords ||
        word.end - cur[0].start > opts.maxDur ||
        word.start - prev.end > MAX_GAP ||
        cutBetween(approved, prev, word);
      if (split) {
        groups.push(cur);
        cur = [];
      }
    }
    cur.push(word);
  }
  if (cur.length) groups.push(cur);
  return dedupeIds(groups.map(makeLine));
}

/** Replaces the displayed text; word timings are kept as they were. */
export function editText(lines: CaptionLine[], id: string, text: string): CaptionLine[] {
  return lines.map((l) => (l.id === id ? { ...l, text } : l));
}

/** Splits a line before word `atWordIndex` (1..words.length-1); otherwise returns `lines` unchanged. */
export function splitLine(lines: CaptionLine[], id: string, atWordIndex: number): CaptionLine[] {
  const i = lines.findIndex((l) => l.id === id);
  if (i < 0) return lines;
  const line = lines[i];
  if (atWordIndex < 1 || atWordIndex >= line.words.length) return lines;
  const head = makeLine(line.words.slice(0, atWordIndex));
  const tail = makeLine(line.words.slice(atWordIndex));
  if (line.text !== joinText(line.words)) {
    // The user edited the text: keep it. Same word count -> split at the same index;
    // otherwise all edited text goes to the first half and the second keeps its original words.
    const tokens = line.text.split(/\s+/).filter(Boolean);
    if (tokens.length === line.words.length) {
      head.text = tokens.slice(0, atWordIndex).join(" ");
      tail.text = tokens.slice(atWordIndex).join(" ");
    } else {
      head.text = line.text;
    }
  }
  return dedupeIds([...lines.slice(0, i), { ...head, id: line.id }, tail, ...lines.slice(i + 1)]);
}

/** Whether an approved cut lies wholly between two consecutive words (the same rule groupWords splits on). */
const cutBetween = (approved: Cut[], prev: Word, next: Word) => approved.some((c) => c.start < next.start && c.end > prev.end);

/**
 * After the cuts changed (back from captions to cut review): lines that no approved cut crosses are
 * returned as they are, edits and nudges included. A line that now crosses one is split there, like
 * splitLine: edited text is split by word when it still has one token per word, otherwise it all stays
 * on the first piece. The pieces keep the line's outer (possibly nudged) start and end.
 */
export function splitAtCuts(lines: CaptionLine[], cuts: Cut[]): CaptionLine[] {
  const approved = cuts.filter((c) => c.state === "approved");
  if (!approved.length) return lines;
  let changed = false;
  const out: CaptionLine[] = [];
  for (const line of lines) {
    const at: number[] = [];
    for (let k = 1; k < line.words.length; k++) if (cutBetween(approved, line.words[k - 1], line.words[k])) at.push(k);
    if (!at.length) {
      out.push(line);
      continue;
    }
    changed = true;
    const bounds = [0, ...at, line.words.length];
    const pieces = bounds.slice(0, -1).map((from, i) => makeLine(line.words.slice(from, bounds[i + 1])));
    if (line.text !== joinText(line.words)) {
      const tokens = line.text.split(/\s+/).filter(Boolean);
      if (tokens.length === line.words.length) pieces.forEach((p, i) => (p.text = tokens.slice(bounds[i], bounds[i + 1]).join(" ")));
      else pieces[0].text = line.text;
    }
    pieces[0] = { ...pieces[0], id: line.id, start: line.start };
    pieces[pieces.length - 1].end = line.end;
    out.push(...pieces);
  }
  return changed ? dedupeIds(out) : lines;
}

const wordId = (w: Word) => `${w.start}|${w.end}|${w.text}`;

/**
 * After the cuts or the "Background voices" setting changed (back from captions to cut review): lines
 * whose words are all still foreground are kept as they are (edits and nudges included); the other lines'
 * foreground words, and words no longer background, are grouped afresh between them (edits on a line
 * that lost words are lost). Then lines crossing an approved cut are split (splitAtCuts). Returns `lines`
 * itself when nothing changes.
 */
export function refreshLines(lines: CaptionLine[], words: Word[], cuts: Cut[], backgroundBelowDb: number | null): CaptionLine[] {
  const fg = foregroundWords([...words].sort((a, b) => a.start - b.start), backgroundBelowDb);
  const fgIds = new Set(fg.map(wordId));
  const kept = lines.filter((l) => l.words.every((x) => fgIds.has(wordId(x))));
  const inKept = new Set(kept.flatMap((l) => l.words.map(wordId)));
  if (kept.length === lines.length && fg.every((x) => inKept.has(wordId(x)))) return splitAtCuts(lines, cuts);
  // Loose words are grouped in runs between kept words, so a new line never spans a kept one.
  const fresh: CaptionLine[] = [];
  let run: Word[] = [];
  const flush = () => {
    if (run.length) fresh.push(...groupWords(run, cuts));
    run = [];
  };
  for (const x of fg) {
    if (inKept.has(wordId(x))) flush();
    else run.push(x);
  }
  flush();
  return splitAtCuts(dedupeIds([...kept, ...fresh].sort((a, b) => a.start - b.start)), cuts);
}

/** Merges a line with the one after it; no-op for the last line. */
export function mergeWithNext(lines: CaptionLine[], id: string): CaptionLine[] {
  const i = lines.findIndex((l) => l.id === id);
  if (i < 0 || i >= lines.length - 1) return lines;
  const a = lines[i];
  const b = lines[i + 1];
  const words = [...a.words, ...b.words];
  const merged: CaptionLine = {
    id: a.id,
    words,
    text: `${a.text} ${b.text}`,
    start: a.start,
    end: b.end,
  };
  return [...lines.slice(0, i), merged, ...lines.slice(i + 2)];
}

/** Whether a line can merge with the next one: there is a next line and no approved cut lies between them. */
export function canMerge(lines: CaptionLine[], id: string, cuts: Cut[]): boolean {
  const i = lines.findIndex((l) => l.id === id);
  if (i < 0 || i >= lines.length - 1) return false;
  const a = lines[i];
  const b = lines[i + 1];
  return !cuts.some((c) => c.state === "approved" && c.start < b.start && c.end > a.end);
}

/**
 * Shifts a line's start/end by the given seconds. Never overlaps a neighbour: the start stops at the
 * previous line's end (or 0) and the end at the next line's start (or `maxEnd`). The end never goes
 * before the start. An edge that already overlaps (older saved edits) is not jumped, only kept from growing.
 */
export function nudge(lines: CaptionLine[], id: string, dStart: number, dEnd: number, maxEnd = Infinity): CaptionLine[] {
  const i = lines.findIndex((l) => l.id === id);
  if (i < 0) return lines;
  const l = lines[i];
  const minStart = Math.min(l.start, i > 0 ? lines[i - 1].end : 0);
  const maxStop = Math.max(l.end, i < lines.length - 1 ? lines[i + 1].start : maxEnd);
  const start = Math.min(Math.max(minStart, l.start + dStart), l.end);
  const end = Math.max(start, Math.min(maxStop, l.end + dEnd));
  return lines.map((x, k) => (k === i ? { ...l, start, end } : x));
}

/**
 * The caption on screen at source time `t` (start inclusive, end exclusive); null in a gap. If lines
 * overlap, the later-starting one wins. The preview and the export both use this, so they always agree.
 */
export function captionAt(lines: readonly CaptionLine[], t: number): CaptionLine | null {
  let best: CaptionLine | null = null;
  for (const l of lines) if (t >= l.start && t < l.end && (!best || l.start > best.start)) best = l;
  return best;
}

/** Maps lines to output time through approved cuts: drops lines fully inside a cut, clips ones that straddle. */
export function linesForOutput(
  lines: CaptionLine[],
  cuts: Cut[],
  duration: number,
): { line: CaptionLine; start: number; end: number }[] {
  const kept = keptRanges(cuts, duration);
  const result: { line: CaptionLine; start: number; end: number }[] = [];
  for (const line of lines) {
    const pieces = kept
      .map((r) => ({ start: Math.max(r.start, line.start), end: Math.min(r.end, line.end) }))
      .filter((p) => p.end > p.start || (p.end === p.start && line.end === line.start));
    if (!pieces.length) continue;
    const start = toOutputTime(cuts, duration, pieces[0].start);
    const end = toOutputTime(cuts, duration, pieces[pieces.length - 1].end);
    if (start === null || end === null) continue;
    result.push({ line, start, end });
  }
  return result;
}

/** Index of the word being spoken at source time `srcT` (the previous word is held across gaps). */
export function activeWordIndex(line: CaptionLine, srcT: number): number {
  let idx = 0;
  for (let i = 0; i < line.words.length; i++) {
    if (line.words[i].start <= srcT) idx = i;
    else break;
  }
  return idx;
}
