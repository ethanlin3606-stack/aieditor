// Promise API over the media worker. Progress via callbacks; cancellation via AbortSignal.
import type { Analysis } from "./analyze";
import type { ExportOpts, ExportTarget } from "./export";
import type { WorkerRequest, WorkerResponse } from "./protocol";

export type { Analysis } from "./analyze";
export type { ExportOpts, ExportTarget } from "./export";

type Pending = { resolve: (v: unknown) => void; reject: (e: unknown) => void; onProgress?: (p: number) => void };

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, Pending>();

function getWorker(): Worker {
  if (worker) return worker;
  worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
  worker.addEventListener("message", (e: MessageEvent<WorkerResponse>) => {
    const msg = e.data;
    const p = pending.get(msg.id);
    if (!p) return;
    if (msg.type === "progress") {
      p.onProgress?.(msg.p);
      return;
    }
    pending.delete(msg.id);
    if (msg.type === "done") p.resolve(msg.result);
    else p.reject(toError(msg.name, msg.message));
  });
  worker.addEventListener("error", (e) => {
    const err = new Error(`Media worker crashed: ${e.message}`);
    for (const p of pending.values()) p.reject(err);
    pending.clear();
    worker = null;
  });
  return worker;
}

function toError(name: string, message: string): Error {
  if (name === "AbortError") return new DOMException(message, "AbortError");
  const err = new Error(message);
  err.name = name;
  return err;
}

type Body = WorkerRequest extends infer R ? (R extends { type: "cancel" } ? never : Omit<R, "id">) : never;

function call<T>(body: Body, onProgress?: (p: number) => void, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) return Promise.reject(new DOMException("Cancelled.", "AbortError"));
  const w = getWorker();
  const id = nextId++;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => w.postMessage({ type: "cancel", id } satisfies WorkerRequest);
    signal?.addEventListener("abort", onAbort, { once: true });
    const done = () => signal?.removeEventListener("abort", onAbort);
    pending.set(id, {
      resolve: (v) => (done(), resolve(v as T)),
      reject: (e) => (done(), reject(e)),
      onProgress,
    });
    // Blobs/Files and file handles are passed by reference, not copied.
    w.postMessage({ ...body, id } as WorkerRequest);
  });
}

/**
 * Streams the file's audio into 10 ms loudness windows (see core/silence). With `cache`, the 16 kHz mono
 * audio is also written to that audio cache file (media/audioCache) for transcription, in the same pass.
 */
export function analyze(file: Blob, onProgress?: (p: number) => void, signal?: AbortSignal, cache?: string): Promise<Analysis> {
  return call<Analysis>({ type: "analyze", file, cache }, onProgress, signal);
}

/** Mono 16 kHz PCM of [start, end) seconds, for ASR. */
export function pcm16k(file: Blob, start: number, end: number, signal?: AbortSignal): Promise<Float32Array> {
  return call<Float32Array>({ type: "pcm", file, start, end }, undefined, signal);
}

/**
 * Exports the edited video. Resolves with the Blob for a "buffer" target (or an "opfs" target whose temp
 * file couldn't be opened), or nothing for a "file" target (written straight to the handle) and an "opfs"
 * target (written to the temp file; read it with tempFile()). Rejects with a DOMException "AbortError"
 * when `signal` aborts; an aborted or failed export leaves no file behind.
 */
export function exportVideo(
  file: Blob,
  opts: ExportOpts,
  target: ExportTarget,
  onProgress?: (p: number) => void,
  signal?: AbortSignal,
): Promise<Blob | void> {
  return call<Blob | undefined>({ type: "export", file, opts, target }, onProgress, signal);
}
