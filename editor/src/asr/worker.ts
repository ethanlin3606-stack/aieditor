// Module worker: runs Whisper over the original timeline in 30 s windows (1 s overlap).
// Reads the audio itself (the job's audio cache, else pcm16k), so no PCM is transferred between workers.
import { env, pipeline, type ProgressInfo } from "@huggingface/transformers";
// The onnxruntime wasm binary as bundled by Vite. Without this, transformers.js points onnxruntime at
// cdn.jsdelivr.net; the network is only for the site and the model. Only `wasm` is set: the bundled
// onnxruntime build embeds the matching (asyncify) JS factory, and transformers.js then skips its CDN cache path.
import ortWasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url";
import type { Word } from "../core/captions";
import type { Range } from "../core/types";
import { openInput, pcm16k } from "../media/analyze";
import { openPcmCache } from "../media/audioCache";
import { WINDOW_SEC } from "./merge";
import { WEBGPU_LOAD_ERROR, type AsrRequest, type AsrResponse, type AsrTestRun } from "./protocol";
import { transcribeWindows, windowReader, type Recognise } from "./windows";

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

/** Test hook: the given words (source time) instead of the model; listed windows fail. */
function fakeRecogniser(test: AsrTestRun): Recognise {
  return async (_pcm, { index, offset }) => {
    if (test.failWindows?.includes(index)) throw new Error(`Test: window ${index} fails.`);
    return test.words
      .filter((w) => w.start >= offset && w.start < offset + WINDOW_SEC)
      .map((w) => ({ text: w.text, start: w.start - offset, end: w.end - offset }));
  };
}

async function loadRecogniser(req: AsrRequest): Promise<Recognise> {
  // webgpu: fp32 encoder + q4 decoder; wasm: q8 everywhere.
  const load = (device: "webgpu" | "wasm") =>
    pipeline("automatic-speech-recognition", req.modelId, {
      device,
      dtype: (device === "webgpu" ? { encoder_model: "fp32", decoder_model_merged: "q4" } : "q8") as never,
      progress_callback: downloadReporter(),
    });
  const fail = (message: string) => Object.assign(new Error(message), { name: WEBGPU_LOAD_ERROR });
  let asr;
  if (req.device === "webgpu") {
    // A failed load poisons transformers.js' session chain for this worker, so no in-worker fallback:
    // report it and let the client retry on wasm in a fresh worker. Check for an adapter first, so a
    // browser that exposes navigator.gpu without a usable GPU doesn't download the WebGPU weights.
    const gpu = (navigator as Navigator & { gpu?: { requestAdapter(): Promise<unknown> } }).gpu;
    if (!(await gpu?.requestAdapter().catch(() => null))) throw fail("no WebGPU adapter");
    try {
      asr = await load("webgpu");
    } catch (err) {
      throw fail((err as Error)?.message ?? String(err));
    }
  } else {
    asr = await load("wasm");
  }
  // On WebGPU, a model that has never run successfully failing on its first window is a WebGPU problem,
  // not that window's: hand it to the client's wasm fallback instead of skipping every window.
  let worked = false;
  return async (pcm) => {
    let out;
    try {
      out = await asr(pcm, { return_timestamps: "word" });
    } catch (err) {
      if (req.device === "webgpu" && !worked) throw fail((err as Error)?.message ?? String(err));
      throw err;
    }
    worked = true;
    const chunks = ((Array.isArray(out) ? out[0] : out).chunks ?? []) as Chunk[];
    return chunks.map((c) => ({ text: c.text, start: c.timestamp[0], end: c.timestamp[1] ?? c.timestamp[0] }));
  };
}

async function run(req: AsrRequest): Promise<{ words: Word[]; skipped: Range[] }> {
  let duration = req.duration;
  if (duration === undefined) {
    const input = openInput(req.file);
    try {
      duration = await input.computeDuration();
    } finally {
      input.dispose();
    }
  }
  const recognise = req.test ? fakeRecogniser(req.test) : await loadRecogniser(req);
  post({ type: "progress", phase: "download", value: 1 });
  // Windows come from the audio cache written during analysis; decoding the video again (from the
  // middle, which some browsers can't do) is only the fallback when there is no cache.
  const cache = req.cache ? await openPcmCache(req.cache) : null;
  const reader = windowReader(cache, (start, end) => pcm16k(req.file, start, end));
  try {
    return await transcribeWindows(duration, reader.read, recognise, (value) => post({ type: "progress", phase: "transcribe", value }));
  } finally {
    post({ type: "info", message: `audio windows: ${reader.stats.cached} from the cache, ${reader.stats.decoded} decoded` });
  }
}

self.addEventListener("message", (e: MessageEvent<AsrRequest>) => {
  if (e.data.type !== "run") return;
  run(e.data).then(
    ({ words, skipped }) => post({ type: "done", words, skipped }),
    (err) => post({ type: "error", name: err?.name ?? "Error", message: err?.message ?? String(err) }),
  );
});
