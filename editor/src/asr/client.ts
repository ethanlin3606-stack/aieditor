// Promise API over the Whisper worker. Abort terminates the worker (the model stays in the browser cache).
import type { Caps, Mode } from "../core/capabilities";
import type { Word } from "../core/captions";
import { WEBGPU_LOAD_ERROR, type AsrRequest, type AsrResponse } from "./protocol";

export type AsrProgress = { phase: "download" | "transcribe"; value: number };

export async function transcribe(
  file: File | Blob,
  mode: Mode,
  caps: Caps,
  onProgress: (p: AsrProgress) => void,
  signal?: AbortSignal,
): Promise<Word[]> {
  if (signal?.aborted) throw new DOMException("Cancelled.", "AbortError");
  // Test hook: e2e tests inject words so CI never downloads a model.
  const fake = (globalThis as { __FAKE_ASR__?: unknown }).__FAKE_ASR__;
  if (Array.isArray(fake)) {
    onProgress({ phase: "download", value: 1 });
    onProgress({ phase: "transcribe", value: 1 });
    return fake as Word[];
  }
  if (caps.webgpu) {
    try {
      return await runWorker(file, mode.model, "webgpu", onProgress, signal);
    } catch (err) {
      if ((err as Error)?.name !== WEBGPU_LOAD_ERROR) throw err;
      // transformers.js can't create another session in a worker after one failed to load, so the wasm
      // fallback runs in a fresh worker (the model files are already in the browser cache by then).
      console.info(`[asr] WebGPU failed (${(err as Error).message}); falling back to wasm.`);
    }
  }
  return runWorker(file, mode.model, "wasm", onProgress, signal);
}

function runWorker(
  file: File | Blob,
  modelId: string,
  device: "webgpu" | "wasm",
  onProgress: (p: AsrProgress) => void,
  signal?: AbortSignal,
): Promise<Word[]> {
  if (signal?.aborted) return Promise.reject(new DOMException("Cancelled.", "AbortError"));
  return new Promise<Word[]>((resolve, reject) => {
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
      else if (msg.type === "done") (finish(), resolve(msg.words));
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
    } satisfies AsrRequest);
  });
}
