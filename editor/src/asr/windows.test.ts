import { describe, expect, it, vi } from "vitest";
import { transcribeWindows, windowReader } from "./windows";
import { WEBGPU_LOAD_ERROR } from "./protocol";

const loud = (n: number) => Float32Array.from({ length: n }, (_, i) => 0.5 * Math.sin(i / 3));
const read = vi.fn(async (start: number, end: number) => loud(Math.round((end - start) * 16000)));
/** One word 1 s into every window. */
const recognise = async () => [{ text: "hi", start: 1, end: 1.3 }];

describe("transcribeWindows", () => {
  it("runs every window and merges their words", async () => {
    const r = await transcribeWindows(70, read, recognise); // windows at 0, 29, 58
    expect(r.words.map((w) => w.start)).toEqual([1, 30, 59]);
    expect(r.skipped).toEqual([]);
  });

  it("skips a window that can't be read, records the time it owned, and carries on", async () => {
    const failing = vi.fn(async (start: number, end: number) => {
      if (start === 29) throw new Error("Decoding error.");
      return loud(Math.round((end - start) * 16000));
    });
    const progress: number[] = [];
    const r = await transcribeWindows(100, failing, recognise, (v) => progress.push(v)); // 0, 29, 58, 87
    expect(r.words.map((w) => w.start)).toEqual([1, 59, 88]);
    // Window 2 owns 29.5–58.5 (its neighbours own the other halves of the 1 s overlaps).
    expect(r.skipped).toEqual([{ start: 29.5, end: 58.5 }]);
    expect(progress.at(-1)).toBe(1);
  });

  it("skips a window the model fails on; neighbouring failures make one range, from 0 / to the end", async () => {
    const bad = new Set([0, 1, 3]);
    const r = await transcribeWindows(100, read, async (_pcm, win) => {
      if (bad.has(win.index)) throw new Error("model failed");
      return recognise();
    });
    expect(r.skipped).toEqual([
      { start: 0, end: 58.5 },
      { start: 87.5, end: 100 },
    ]);
    expect(r.words.map((w) => w.start)).toEqual([59]);
  });

  it("when every non-silent window fails, the run fails (so the job can be retried) instead of succeeding empty", async () => {
    const broken = async () => {
      throw new Error("Decoding error.");
    };
    await expect(transcribeWindows(70, read, broken)).rejects.toThrow(/Decoding error\./);
    // A silent window doesn't count as a success.
    let n = 0;
    const silentThenFail = async (s: number, e: number) => {
      if (n++ === 0) return new Float32Array(Math.round((e - s) * 16000));
      throw new Error("Decoding error.");
    };
    await expect(transcribeWindows(70, silentThenFail, recognise)).rejects.toThrow(/Decoding error\./);
  });

  it("an abort is never recorded as skipped: it rejects", async () => {
    const abort = async () => {
      throw new DOMException("Cancelled.", "AbortError");
    };
    await expect(transcribeWindows(70, abort, recognise)).rejects.toMatchObject({ name: "AbortError" });
    await expect(transcribeWindows(70, read, abort)).rejects.toMatchObject({ name: "AbortError" });
  });

  it("a WebGPU failure is passed on (the client retries on wasm), not skipped", async () => {
    const gpu = async () => {
      throw Object.assign(new Error("shader"), { name: WEBGPU_LOAD_ERROR });
    };
    await expect(transcribeWindows(70, read, gpu)).rejects.toMatchObject({ name: WEBGPU_LOAD_ERROR });
  });

  it("does not send silent windows to the model", async () => {
    const spy = vi.fn(recognise);
    const r = await transcribeWindows(10, async (s, e) => new Float32Array(Math.round((e - s) * 16000)), spy);
    expect(spy).not.toHaveBeenCalled();
    expect(r).toEqual({ words: [], skipped: [] });
  });
});

describe("windowReader", () => {
  async function cacheBlob(seconds: number) {
    const { PcmCacheWriter } = await import("../media/audioCache");
    let bytes = new Uint8Array(0);
    const handle = {
      write(d: ArrayBufferView, o: { at: number }) {
        const src = new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
        if (o.at + src.length > bytes.length) {
          const g = new Uint8Array(o.at + src.length);
          g.set(bytes);
          bytes = g;
        }
        bytes.set(src, o.at);
        return src.length;
      },
      truncate() {},
      flush() {},
      close() {},
    };
    const w = new PcmCacheWriter(handle, async () => undefined);
    w.push(loud(seconds * 16000));
    await w.finish();
    return new Blob([bytes]);
  }

  it("reads windows from the cache: the video is not decoded a second time", async () => {
    const decode = vi.fn(read);
    const reader = windowReader(await cacheBlob(70), decode);
    const r = await transcribeWindows(70, reader.read, recognise);
    expect(decode).not.toHaveBeenCalled();
    expect(reader.stats).toEqual({ cached: 3, decoded: 0 });
    expect(r.words).toHaveLength(3);
  });

  it("decodes the video only when there is no cache", async () => {
    const decode = vi.fn(read);
    const reader = windowReader(null, decode);
    await transcribeWindows(70, reader.read, recognise);
    expect(decode).toHaveBeenCalledTimes(3);
    expect(reader.stats).toEqual({ cached: 0, decoded: 3 });
  });
});
