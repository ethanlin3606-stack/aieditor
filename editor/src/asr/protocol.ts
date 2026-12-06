import type { Word } from "../core/captions";

export type AsrRequest = {
  type: "run";
  file: Blob;
  modelId: string;
  device: "webgpu" | "wasm";
};

export type AsrResponse =
  | { type: "progress"; phase: "download" | "transcribe"; value: number }
  | { type: "info"; message: string }
  | { type: "done"; words: Word[] }
  | { type: "error"; name: string; message: string };
