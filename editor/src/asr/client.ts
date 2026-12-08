// Promise API over the Whisper worker. Abort terminates the worker (the model stays in the browser cache).
import type { Caps, Mode } from "../core/capabilities";
import type { Word } from "../core/captions";
import type { Range } from "../core/types";
import { WEBGPU_LOAD_ERROR, type AsrRequest, type AsrResponse, type AsrTestRun } from "./protocol";

export type AsrProgress = { phase: "download" | "transcribe"; value: number };
/** Words in source time, and the source ranges that had to be skipped (no captions there). */
export type AsrResult = { words: Word[]; skipped: Range[] };
/** Where the worker reads the audio: the job's audio cache file (else it decodes `file`), and the duration if known. */
export type AsrSource = { cache?: string; duration?: number };

export async function transcribe(
  file: File | Blob,
  mode: Mode,
  caps: Caps,
  onProgress: (p: AsrProgress) => void,
  signal?: AbortSignal,
  source: AsrSource = {},
): Promise<AsrResult> {
  if (signal?.aborted) throw new DOMException("Cancelled.", "AbortError");
  // Test hook: e2e tests inject words so CI never downloads a model.
  const fake = (globalThis as { __FAKE_ASR__?: unknown }).__FAKE_ASR__;
  if (Array.isArray(fake)) {
    onProgress({ phase: "download", value: 1 });
    onProgress({ phase: "transcribe", value: 1 });
    return { words: fake as Word[], skipped: [] };
  }
  // Test hook: the real worker loop and audio reading, with given words instead of the model (and forced window failures).
  const test = (globalThis as { __FAKE_ASR_RUN__?: AsrTestRun }).__FAKE_ASR_RUN__;
  if (test) return runWorker(file, mode.model, "wasm", onProgress, signal, source, test);
  if (caps.webgpu) {
    try {
      return await runWorker(file, mode.model, "webgpu", onProgress, signal, source);
    } catch (err) {
      if ((err as Error)?.name !== WEBGPU_LOAD_ERROR) throw err;
      // transformers.js can't create another session in a worker after one failed to load, so the wasm
      // fallback runs in a fresh worker (the model files are already in the browser cache by then).
      console.info(`[asr] WebGPU failed (${(err as Error).message}); falling back to wasm.`);
    }
  }
  return runWorker(file, mode.model, "wasm", onProgress, signal, source);
}

function runWorker(
  file: File | Blob,
  modelId: string,
  device: "webgpu" | "wasm",
  onProgress: (p: AsrProgress) => void,
  signal: AbortSignal | undefined,
  source: AsrSource,
  test?: AsrTestRun,
): Promise<AsrResult> {
  if (signal?.aborted) return Promise.reject(new DOMException("Cancelled.", "AbortError"));
  return new Promise<AsrResult>((resolve, reject) => {
    const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    const finish = () => {
      signal?.removeEventListener("abort", onAbort);
      worker.terminate();
    };
    const onAbort = () => (finish(), reject(new DOMException("Cancelled.", "AbortError")));
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.addEventListener("message", (e: MessageEvent<AsrResponse>) => {
      const msg = e.data;
      if (msg.type === "progress") onProgress({ phase: msg.phase, value: msg.value });
      else if (msg.type === "info") console.info(`[asr] ${msg.message}`);
      else if (msg.type === "done") (finish(), resolve({ words: msg.words, skipped: msg.skipped }));
      else {
        finish();
        const err = new Error(msg.message);
        err.name = msg.name;
        reject(err);
      }
    });
    worker.addEventListener("error", (e) => (finish(), reject(new Error(`Whisper worker crashed: ${e.message}`))));
    worker.postMessage({
      type: "run",
      file,
      modelId,
      device,
      cache: source.cache,
      duration: source.duration,
      test,
    } satisfies AsrRequest);
  });
}
