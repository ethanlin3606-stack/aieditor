// The per-job audio cache: the 16 kHz mono PCM that analysis computes anyway, kept as Int16 in an OPFS
// file (AUDIO_DIR) so transcription reads its 30 s windows from disk instead of decoding the video again.
// Decoding from the middle of a file fails on some browsers ("Decoding error." on Opera GX); analysis
// decodes from the start and works, so the cache also avoids that.
//
// Layout: a 16-byte header, then little-endian Int16 samples at 16 kHz from source time 0.
//   bytes 0-3  "C16K" (written last, on finish: a file without it is incomplete and treated as missing)
//   bytes 4-7  sample rate (uint32)
//   bytes 8-15 sample count (float64)
import { AUDIO_DIR, removeTemp, tempHandle } from "./tempFiles";

export const CACHE_RATE = 16000;
export const CACHE_HEADER_BYTES = 16;
const MAGIC = [0x43, 0x31, 0x36, 0x4b]; // "C16K"
const BUFFER_SAMPLES = 1 << 16; // 128 KB of Int16 per write

/** The part of an OPFS FileSystemSyncAccessHandle this uses (workers only). */
export type SyncHandle = {
  write(data: ArrayBufferView, opts: { at: number }): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
};

/**
 * Streams Float32 chunks into the cache file through a sync access handle, a buffer at a time, so the
 * whole audio is never held in memory. Never throws from push(): a failed write (disk full, ...) only
 * turns caching off and removes the file; transcription then decodes the video as before.
 */
export class PcmCacheWriter {
  private readonly buf: Int16Array;
  private fill = 0;
  private samples = 0;
  private failed = false;
  private closed = false;

  constructor(
    private readonly handle: SyncHandle,
    private readonly remove: () => Promise<void>,
    bufferSamples = BUFFER_SAMPLES,
  ) {
    this.buf = new Int16Array(bufferSamples);
  }

  /** Opens (and empties) the cache file `name` in a worker; null where OPFS sync access isn't available. */
  static async open(name: string): Promise<PcmCacheWriter | null> {
    try {
      const file = (await tempHandle(name, AUDIO_DIR)) as FileSystemFileHandle & { createSyncAccessHandle?: () => Promise<SyncHandle> };
      if (typeof file.createSyncAccessHandle !== "function") return null;
      const handle = await file.createSyncAccessHandle();
      handle.truncate(0);
      // Placeholder header (no magic yet): an interrupted file is never read as complete.
      handle.write(new Uint8Array(CACHE_HEADER_BYTES), { at: 0 });
      return new PcmCacheWriter(handle, () => removeTemp(name, AUDIO_DIR));
    } catch (err) {
      console.warn("Audio cache unavailable; transcription will decode the video instead.", err);
      return null;
    }
  }

  push(chunk: Float32Array): void {
    if (this.failed || this.closed) return;
    for (let i = 0; i < chunk.length; i++) {
      const v = Math.max(-1, Math.min(1, chunk[i]));
      this.buf[this.fill++] = v < 0 ? Math.round(v * 0x8000) : Math.round(v * 0x7fff);
      if (this.fill === this.buf.length && !this.flushBuffer()) return;
    }
  }

  /** Writes the rest and the header, then closes. The file is only valid after this. */
  async finish(): Promise<void> {
    if (this.closed) return;
    if (!this.failed && this.flushBuffer()) {
      try {
        const header = new DataView(new ArrayBuffer(CACHE_HEADER_BYTES));
        MAGIC.forEach((b, i) => header.setUint8(i, b));
        header.setUint32(4, CACHE_RATE, true);
        header.setFloat64(8, this.samples, true);
        if (this.handle.write(header, { at: 0 }) !== CACHE_HEADER_BYTES) throw new Error("short write");
        this.handle.flush();
      } catch (err) {
        this.fail(err);
      }
    }
    this.close();
    if (this.failed) await this.remove();
  }

  /** Analysis was cancelled or failed: the file is incomplete, so it goes. */
  async abort(): Promise<void> {
    this.close();
    await this.remove();
  }

  private flushBuffer(): boolean {
    if (this.fill === 0) return true;
    try {
      const data = this.buf.subarray(0, this.fill);
      const n = this.handle.write(data, { at: CACHE_HEADER_BYTES + this.samples * 2 });
      if (n !== data.byteLength) throw new Error("Couldn't write the audio cache (is the storage full?)");
      this.samples += this.fill;
      this.fill = 0;
      return true;
    } catch (err) {
      this.fail(err);
      return false;
    }
  }

  private fail(err: unknown): void {
    if (!this.failed) console.warn("Audio cache write failed; transcription will decode the video instead.", err);
    this.failed = true;
  }

  private close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.handle.close();
    } catch {
      // Already closed.
    }
  }
}

/**
 * Mono 16 kHz PCM of [start, end) source seconds from a cache file (exactly round((end-start)*16000)
 * samples, silence past the end of the audio, as pcm16k returns), or null when `file` isn't a complete cache.
 */
export async function readPcmCache(file: Blob, start: number, end: number): Promise<Float32Array | null> {
  if (file.size < CACHE_HEADER_BYTES) return null;
  const header = new DataView(await file.slice(0, CACHE_HEADER_BYTES).arrayBuffer());
  if (MAGIC.some((b, i) => header.getUint8(i) !== b) || header.getUint32(4, true) !== CACHE_RATE) return null;
  const count = header.getFloat64(8, true);
  if (!Number.isInteger(count) || file.size < CACHE_HEADER_BYTES + count * 2) return null;
  const out = new Float32Array(Math.max(0, Math.round((end - start) * CACHE_RATE)));
  const from = Math.max(0, Math.round(start * CACHE_RATE));
  const to = Math.min(count, from + out.length);
  if (to > from) {
    const bytes = await file.slice(CACHE_HEADER_BYTES + from * 2, CACHE_HEADER_BYTES + to * 2).arrayBuffer();
    const view = new DataView(bytes);
    for (let i = 0; i < to - from; i++) {
      const v = view.getInt16(i * 2, true);
      out[i] = v < 0 ? v / 0x8000 : v / 0x7fff;
    }
  }
  return out;
}

/** The job's complete cache file, or null when it is missing (no OPFS, cleared, never written) or incomplete. */
export async function openPcmCache(name: string): Promise<Blob | null> {
  try {
    const storage = (globalThis.navigator as Navigator | undefined)?.storage;
    if (typeof storage?.getDirectory !== "function") return null;
    const dir = await (await storage.getDirectory()).getDirectoryHandle(AUDIO_DIR);
    const file = await (await dir.getFileHandle(name)).getFile();
    return (await readPcmCache(file, 0, 0)) ? file : null;
  } catch {
    return null;
  }
}
