import { describe, expect, it } from "vitest";
import { CACHE_HEADER_BYTES, PcmCacheWriter, readPcmCache, type SyncHandle } from "./audioCache";

/** An in-memory stand-in for an OPFS sync access handle. */
function fakeHandle(opts: { failAfterBytes?: number } = {}) {
  let bytes = new Uint8Array(0);
  let written = 0;
  const h = {
    closed: false,
    flushed: 0,
    writes: 0,
    write(data: ArrayBufferView, o: { at: number }): number {
      h.writes++;
      const src = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      if (opts.failAfterBytes !== undefined && written + src.length > opts.failAfterBytes) return 0;
      written += src.length;
      if (o.at + src.length > bytes.length) {
        const grown = new Uint8Array(o.at + src.length);
        grown.set(bytes);
        bytes = grown;
      }
      bytes.set(src, o.at);
      return src.length;
    },
    truncate(n: number) {
      bytes = bytes.slice(0, n);
    },
    flush() {
      h.flushed++;
    },
    close() {
      h.closed = true;
    },
    blob: () => new Blob([bytes]),
    size: () => bytes.length,
  };
  return h satisfies SyncHandle;
}

const ramp = (n: number, from = 0) => Float32Array.from({ length: n }, (_, i) => ((from + i) % 200) / 200 - 0.5);

describe("PcmCacheWriter", () => {
  it("streams Int16 samples after a header and marks the file complete on finish", async () => {
    const h = fakeHandle();
    const removed: string[] = [];
    const w = new PcmCacheWriter(h, async () => void removed.push("x"), 1000);
    w.push(ramp(1500));
    w.push(ramp(700, 1500));
    // Buffered in chunks: the first 1000 samples are already on "disk" before finish.
    expect(h.size()).toBeGreaterThanOrEqual(CACHE_HEADER_BYTES + 2000);
    // Not complete yet: a reader treats it as missing.
    expect(await readPcmCache(h.blob(), 0, 0.1)).toBeNull();
    await w.finish();
    expect(h.closed).toBe(true);
    expect(h.size()).toBe(CACHE_HEADER_BYTES + 2200 * 2);
    expect(removed).toEqual([]);
    const pcm = (await readPcmCache(h.blob(), 0, 2200 / 16000))!;
    expect(pcm).toHaveLength(2200);
    const want = ramp(2200);
    for (let i = 0; i < 2200; i += 97) expect(pcm[i]).toBeCloseTo(want[i], 3);
  });

  it("clamps samples to the Int16 range", async () => {
    const h = fakeHandle();
    const w = new PcmCacheWriter(h, async () => undefined);
    w.push(Float32Array.from([2, -2, 1, -1]));
    await w.finish();
    const pcm = (await readPcmCache(h.blob(), 0, 4 / 16000))!;
    expect(pcm[0]).toBeCloseTo(1, 3);
    expect(pcm[1]).toBeCloseTo(-1, 3);
  });

  it("abort closes and removes the file", async () => {
    const h = fakeHandle();
    let removed = 0;
    const w = new PcmCacheWriter(h, async () => void removed++);
    w.push(ramp(100));
    await w.abort();
    expect(h.closed).toBe(true);
    expect(removed).toBe(1);
  });

  it("a failed write (e.g. disk full) stops caching quietly and removes the file; finish doesn't mark it complete", async () => {
    const h = fakeHandle({ failAfterBytes: CACHE_HEADER_BYTES + 400 });
    let removed = 0;
    const w = new PcmCacheWriter(h, async () => void removed++, 100);
    expect(() => w.push(ramp(1000))).not.toThrow();
    const writes = h.writes;
    w.push(ramp(1000)); // ignored once failed
    expect(h.writes).toBe(writes);
    await w.finish();
    expect(removed).toBe(1);
    expect(await readPcmCache(h.blob(), 0, 0.01)).toBeNull();
  });
});

describe("readPcmCache", () => {
  async function cache(n: number) {
    const h = fakeHandle();
    const w = new PcmCacheWriter(h, async () => undefined);
    w.push(ramp(n));
    await w.finish();
    return h.blob();
  }

  it("reads exactly round((end-start)*16000) samples from the right offset", async () => {
    const blob = await cache(48000); // 3 s
    const pcm = (await readPcmCache(blob, 1, 2))!;
    expect(pcm).toHaveLength(16000);
    const want = ramp(48000);
    expect(pcm[0]).toBeCloseTo(want[16000], 3);
    expect(pcm[15999]).toBeCloseTo(want[31999], 3);
  });

  it("pads with silence past the end of the audio (like pcm16k)", async () => {
    const blob = await cache(16000); // 1 s of audio, asked for 0.5–1.5 s
    const pcm = (await readPcmCache(blob, 0.5, 1.5))!;
    expect(pcm).toHaveLength(16000);
    expect(pcm[7999]).not.toBe(0);
    expect(pcm[8000]).toBe(0);
    expect(pcm[15999]).toBe(0);
  });

  it("is null for something that isn't a complete cache", async () => {
    expect(await readPcmCache(new Blob([new Uint8Array(4)]), 0, 1)).toBeNull();
    expect(await readPcmCache(new Blob([new Uint8Array(CACHE_HEADER_BYTES + 10)]), 0, 1)).toBeNull();
  });
});
