import type { Analysis } from "./analyze";
import type { ExportOpts, ExportTarget } from "./export";

/** Main thread -> media worker. */
export type WorkerRequest =
  | { type: "analyze"; id: number; file: Blob; cache?: string }
  | { type: "pcm"; id: number; file: Blob; start: number; end: number }
  | { type: "export"; id: number; file: Blob; opts: ExportOpts; target: ExportTarget }
  | { type: "cancel"; id: number };

/** Media worker -> main thread. */
export type WorkerResponse =
  | { type: "progress"; id: number; p: number }
  | { type: "done"; id: number; result: Analysis | Float32Array | Blob | undefined }
  | { type: "error"; id: number; name: string; message: string };
