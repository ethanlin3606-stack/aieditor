// Module worker: runs Whisper over the original timeline in 30 s windows (1 s overlap).
// Reads the file itself (pcm16k), so no PCM is transferred between workers.
import { env, pipeline, type ProgressInfo } from "@huggingface/transformers";
// The onnxruntime wasm binary as bundled by Vite. Without this, transformers.js points onnxruntime at
// cdn.jsdelivr.net; the network is only for the site and the model. Only `wasm` is set: the bundled
// onnxruntime build embeds the matching (asyncify) JS factory, and transformers.js then skips its CDN cache path.
import ortWasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url";
import type { Word } from "../core/captions";
import { openInput, pcm16k } from "../media/analyze";
import { isSilentWindow, mergeWindows, OVERLAP_SEC, WINDOW_SEC, windowOffsets } from "./merge";
import { WEBGPU_LOAD_ERROR, type AsrRequest, type AsrResponse } from "./protocol";

const ortWasm = (env.backends.onnx as { wasm?: { wasmPaths?: unknown } }).wasm;
if (ortWasm) ortWasm.wasmPaths = { wasm: new URL(ortWasmUrl, self.location.href).href };

const post = (m: AsrResponse) => (self as unknown as Worker).postMessage(m);

type Chunk = { text: string; timestamp: [number, number | null] };

/** Aggregates per-file download progress into one 0..1 value. */
function downloadReporter() {
  const files = new Map<string, { loaded: number; total: number }>();
  return (info: ProgressInfo) => {
    if (info.status !== "progress" && info.status !== "done") return;
    if (info.status === "progress") files.set(info.file, { loaded: info.loaded, total: info.total });
    else {
      const f = files.get(info.file);
      if (f) files.set(info.file, { loaded: f.total, total: f.total });
    }
    let loaded = 0;
    let total = 0;
    for (const f of files.values()) (loaded += f.loaded), (total += f.total);
    if (total > 0) post({ type: "progress", phase: "download", value: Math.min(1, loaded / total) });
  };
}

async function run(req: AsrRequest): Promise<Word[]> {
  const input = openInput(req.file);
  let duration: number;
  try {
    duration = await input.computeDuration();
  } finally {
    input.dispose();
  }
  // webgpu: fp32 encoder + q4 decoder; wasm: q8 everywhere.
  const load = (device: "webgpu" | "wasm") =>
    pipeline("automatic-speech-recognition", req.modelId, {
      device,
      dtype: (device === "webgpu" ? { encoder_model: "fp32", decoder_model_merged: "q4" } : "q8") as never,
      progress_callback: downloadReporter(),
    });
  let asr;
  if (req.device === "webgpu") {
    // A failed load poisons transformers.js' session chain for this worker, so no in-worker fallback:
    // report it and let the client retry on wasm in a fresh worker. Check for an adapter first, so a
    // browser that exposes navigator.gpu without a usable GPU doesn't download the WebGPU weights.
    const gpu = (navigator as Navigator & { gpu?: { requestAdapter(): Promise<unknown> } }).gpu;
    const fail = (message: string) => Object.assign(new Error(message), { name: WEBGPU_LOAD_ERROR });
    if (!(await gpu?.requestAdapter().catch(() => null))) throw fail("no WebGPU adapter");
    try {
      asr = await load("webgpu");
    } catch (err) {
      throw fail((err as Error)?.message ?? String(err));
    }
  } else {
    asr = await load("wasm");
  }
  post({ type: "progress", phase: "download", value: 1 });

  const offsets = windowOffsets(duration);
  const windows: { offset: number; words: Word[] }[] = [];
  post({ type: "progress", phase: "transcribe", value: 0 });
  for (let i = 0; i < offsets.length; i++) {
    const offset = offsets[i];
    const pcm = await pcm16k(req.file, offset, Math.min(offset + WINDOW_SEC, duration));
    let words: Word[] = [];
    if (!isSilentWindow(pcm)) {
      const out = await asr(pcm, { return_timestamps: "word" });
      const chunks = ((Array.isArray(out) ? out[0] : out).chunks ?? []) as Chunk[];
      words = chunks.map((c) => ({
        text: c.text,
        start: c.timestamp[0],
        end: c.timestamp[1] ?? c.timestamp[0],
      }));
    }
    windows.push({ offset, words });
    post({ type: "progress", phase: "transcribe", value: (i + 1) / offsets.length });
  }
  return mergeWindows(windows, OVERLAP_SEC);
}

self.addEventListener("message", (e: MessageEvent<AsrRequest>) => {
  if (e.data.type !== "run") return;
  run(e.data).then(
    (words) => post({ type: "done", words }),
    (err) => post({ type: "error", name: err?.name ?? "Error", message: err?.message ?? String(err) }),
  );
});
