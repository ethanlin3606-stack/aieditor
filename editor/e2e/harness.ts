// Test page for e2e/media.spec.ts: exposes window.harness, which drives the media worker through its client.
import { decideMode } from "../src/core/capabilities";
import type { Cut } from "../src/core/cuts";
import { analyze, exportVideo, pcm16k, type ExportOpts } from "../src/media/client";
import { transcribe } from "../src/asr/client";
import { detectCaps } from "../src/media/caps";

async function load(url: string): Promise<File> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`fetch ${url}: ${res.status}`);
  return new File([await res.blob()], url.split("/").pop() ?? "in.mp4", { type: "video/mp4" });
}

async function toBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

const CUTS: Cut[] = [
  { id: "a", start: 2.0, end: 3.0, state: "approved", edited: false },
  { id: "b", start: 6.0, end: 7.5, state: "approved", edited: false },
];

async function exportOpts(file: File, cuts: Cut[] = CUTS): Promise<ExportOpts> {
  const mode = decideMode(await detectCaps());
  const a = await analyze(file);
  return {
    cuts,
    duration: a.duration,
    lines: [],
    style: { preset: "bold-pop", size: 6, y: 0.8, color: "#ffffff", accent: "#ffd400" },
    mode,
  };
}

/** Aborts on the first progress event when `cancel` is set. */
function cancelling(cancel: boolean) {
  const ctrl = new AbortController();
  let progress = 0;
  const onProgress = (p: number) => {
    progress = p;
    if (cancel && !ctrl.signal.aborted) ctrl.abort();
  };
  return { ctrl, onProgress, last: () => progress };
}

export const harness = {
  async caps() {
    const caps = await detectCaps();
    return { caps, mode: decideMode(caps) };
  },

  async analyze(url: string) {
    let progress = 0;
    const r = await analyze(await load(url), (p) => (progress = p));
    return { ...r, db: Array.from(r.db), progress };
  },

  /**
   * Runs transcribe(); with `fake` set it uses the __FAKE_ASR__ hook, otherwise the real model.
   * `light` forces light mode's model on wasm (as on a phone).
   */
  async transcribe(url: string, fake?: { text: string; start: number; end: number }[], light = false) {
    (globalThis as { __FAKE_ASR__?: unknown }).__FAKE_ASR__ = fake;
    const file = await load(url);
    let { caps, mode } = await harness.caps();
    if (light) {
      caps = { ...caps, fsAccess: false, webgpu: false };
      mode = decideMode(caps);
    }
    const phases: string[] = [];
    const info = { model: mode.model, webgpu: caps.webgpu };
    try {
      const { words } = await transcribe(file, mode, caps, (p) => phases.push(`${p.phase}:${p.value.toFixed(2)}`));
      return { words, phases, ...info, error: null as string | null };
    } catch (e) {
      if (fake) throw e;
      return { words: [], phases, ...info, error: `${(e as Error)?.name}: ${(e as Error)?.message ?? e}` };
    }
  },

  async pcm(url: string, start: number, end: number) {
    const pcm = await pcm16k(await load(url), start, end);
    let sum = 0;
    for (const v of pcm) sum += v * v;
    return { length: pcm.length, rms: Math.sqrt(sum / Math.max(1, pcm.length)) };
  },

  async exportBuffer(url: string, cancel = false, cuts?: Cut[]) {
    const file = await load(url);
    const opts = await exportOpts(file, cuts);
    const c = cancelling(cancel);
    try {
      const blob = await exportVideo(file, opts, { kind: "buffer" }, c.onProgress, c.ctrl.signal);
      if (!blob) throw new Error("no blob");
      return { base64: await toBase64(blob), progress: c.last(), error: undefined as string | undefined };
    } catch (e) {
      return { base64: "", progress: c.last(), error: (e as Error).name };
    }
  },

  /** Exports into an origin-private file (a real FileSystemFileHandle); reports whether it still exists. */
  async exportFile(url: string, name: string, cancel: boolean) {
    const file = await load(url);
    const opts = await exportOpts(file);
    const dir = await navigator.storage.getDirectory();
    const handle = await dir.getFileHandle(name, { create: true });
    const c = cancelling(cancel);
    let error: string | undefined;
    try {
      await exportVideo(file, opts, { kind: "file", handle }, c.onProgress, c.ctrl.signal);
    } catch (e) {
      error = (e as Error).name;
    }
    let size = -1;
    let exists = true;
    try {
      size = (await (await dir.getFileHandle(name)).getFile()).size;
    } catch {
      exists = false;
    }
    if (exists) await dir.removeEntry(name);
    return { error, size, exists };
  },
};

(window as unknown as { harness: typeof harness }).harness = harness;
