import type { Word } from "../core/captions";
import type { Range } from "../core/types";

/** Test hook (e2e): the worker runs its real window loop and audio reading, with these words instead of the model; windows listed in failWindows throw. */
export type AsrTestRun = { words: Word[]; failWindows?: number[] };

export type AsrRequest = {
  type: "run";
  file: Blob;
  modelId: string;
  device: "webgpu" | "wasm";
  /** The job's audio cache file (media/audioCache); windows are decoded from `file` only when it is missing. */
  cache?: string;
  /** Source duration in seconds, when known (saves opening the file). */
  duration?: number;
  test?: AsrTestRun;
};

export type AsrResponse =
  | { type: "progress"; phase: "download" | "transcribe"; value: number }
  | { type: "info"; message: string }
  | { type: "done"; words: Word[]; skipped: Range[] }
  | { type: "error"; name: string; message: string };

/** Error name for "the model could not be loaded on WebGPU": the client retries on wasm in a fresh worker. */
export const WEBGPU_LOAD_ERROR = "WebGpuLoadError";
