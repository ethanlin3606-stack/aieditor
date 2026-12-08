// Module worker: all decoding/encoding happens here, off the main thread.
import { analyze, pcm16k } from "./analyze";
import { exportVideo } from "./export";
import type { WorkerRequest, WorkerResponse } from "./protocol";

type Scope = {
  postMessage(msg: WorkerResponse, transfer?: Transferable[]): void;
  addEventListener(type: "message", fn: (e: MessageEvent<WorkerRequest>) => void): void;
};
const scope = self as unknown as Scope;
const running = new Map<number, AbortController>();

async function run(req: Exclude<WorkerRequest, { type: "cancel" }>, signal: AbortSignal) {
  const progress = (p: number) => scope.postMessage({ type: "progress", id: req.id, p });
  switch (req.type) {
    case "analyze": {
      const result = await analyze(req.file, progress, signal, req.cache);
      scope.postMessage({ type: "done", id: req.id, result }, [result.db.buffer]);
      return;
    }
    case "pcm": {
      const result = await pcm16k(req.file, req.start, req.end, signal);
      scope.postMessage({ type: "done", id: req.id, result }, [result.buffer]);
      return;
    }
    case "export": {
      const result = await exportVideo(req.file, req.opts, req.target, progress, signal);
      scope.postMessage({ type: "done", id: req.id, result: result ?? undefined });
      return;
    }
  }
}

scope.addEventListener("message", (e) => {
  const req = e.data;
  if (req.type === "cancel") {
    running.get(req.id)?.abort();
    return;
  }
  const ctrl = new AbortController();
  running.set(req.id, ctrl);
  run(req, ctrl.signal)
    .catch((err: unknown) => {
      const aborted = ctrl.signal.aborted;
      const name = aborted ? "AbortError" : err instanceof Error ? err.name : "Error";
      const message = err instanceof Error ? err.message : String(err);
      scope.postMessage({ type: "error", id: req.id, name, message });
    })
    .finally(() => running.delete(req.id));
});
