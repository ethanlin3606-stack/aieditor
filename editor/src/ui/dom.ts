// Tiny DOM helpers. Strings always go in as text nodes (never innerHTML), so file names are safe.

type Attrs = Record<string, string | number | boolean | null | undefined | ((ev: Event) => void)>;
export type Child = Node | string | null | undefined | false;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (typeof v === "function") el.addEventListener(k.replace(/^on/, ""), v);
    else if (k === "class") el.className = String(v);
    else if (k in el && typeof v !== "string") (el as unknown as Record<string, unknown>)[k] = v;
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  append(el, ...children);
  return el;
}

export function append(el: Element, ...children: Child[]): void {
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c);
}

/** Seconds → "0:02.1" (or "0:02.10" with digits = 2). */
export function fmtTime(sec: number, digits = 1): string {
  const f = 10 ** digits;
  const s = Math.round(Math.max(0, sec) * f) / f;
  const m = Math.floor(s / 60);
  const rest = s - m * 60;
  return `${m}:${rest.toFixed(digits).padStart(3 + digits, "0")}`;
}

/** Seconds → "9.0 s" under a minute, else "14:02" / "1:02:03". */
export function fmtDur(sec: number): string {
  const s = Math.max(0, sec);
  if (s < 59.95) return `${s.toFixed(1)} s`;
  const total = Math.round(s);
  const hh = Math.floor(total / 3600);
  const mm = Math.floor((total % 3600) / 60);
  const ss = String(total % 60).padStart(2, "0");
  return hh ? `${hh}:${String(mm).padStart(2, "0")}:${ss}` : `${mm}:${ss}`;
}

export const errorText = (err: unknown): string =>
  err instanceof Error ? err.message || err.name : typeof err === "string" ? err : String(err);
