// Pure streaming helpers for audio analysis/export. No DOM or Mediabunny here, so they are unit-testable.
import { rmsWindows } from "../core/silence";

/** Averages the channel planes into one mono plane (returns the plane itself when mono). */
export function downmix(planes: Float32Array[]): Float32Array {
  if (planes.length === 1) return planes[0];
  const n = planes[0]?.length ?? 0;
  const out = new Float32Array(n);
  for (const p of planes) for (let i = 0; i < n; i++) out[i] += p[i];
  const k = 1 / planes.length;
  for (let i = 0; i < n; i++) out[i] *= k;
  return out;
}

/**
 * Linear-interpolating resampler for a continuous signal fed in chunks.
 * Output sample k sits at input position k * inRate / outRate, so there is no drift.
 */
export class LinearResampler {
  private prev = 0; // input sample at global index `base - 1`
  private base = 0; // global index of the first sample of the next chunk
  private produced = 0;

  constructor(
    private readonly inRate: number,
    private readonly outRate: number,
  ) {}

  push(chunk: Float32Array): Float32Array {
    const n = chunk.length;
    if (n === 0) return new Float32Array(0);
    const last = this.base + n - 1;
    const maxOut = Math.ceil(((n + 1) * this.outRate) / this.inRate) + 1;
    const out = new Float32Array(maxOut);
    let count = 0;
    const at = (k: number) => (k < this.base ? this.prev : chunk[k - this.base]);
    for (;;) {
      const pos = (this.produced * this.inRate) / this.outRate;
      const i = Math.floor(pos);
      const f = pos - i;
      if (f === 0) {
        if (i > last) break;
        out[count++] = at(i);
      } else {
        if (i + 1 > last) break;
        out[count++] = at(i) * (1 - f) + at(i + 1) * f;
      }
      this.produced++;
    }
    this.prev = chunk[n - 1];
    this.base += n;
    return out.subarray(0, count);
  }
}

/** Splits a streamed signal into exact consecutive windows; same values as `rmsWindows` on the whole signal. */
export class StreamWindower {
  private readonly size: number;
  private readonly carry: Float32Array;
  private carried = 0;
  private readonly parts: Float32Array[] = [];
  private total = 0;

  constructor(
    private readonly sampleRate: number,
    private readonly windowMs = 10,
  ) {
    this.size = Math.max(1, Math.round((sampleRate * windowMs) / 1000));
    this.carry = new Float32Array(this.size);
  }

  /** Number of finished windows so far. */
  get count(): number {
    return this.total;
  }

  push(samples: Float32Array): void {
    let off = 0;
    if (this.carried > 0) {
      const take = Math.min(this.size - this.carried, samples.length);
      this.carry.set(samples.subarray(0, take), this.carried);
      this.carried += take;
      off = take;
      if (this.carried === this.size) {
        this.emit(rmsWindows(this.carry, this.sampleRate, this.windowMs));
        this.carried = 0;
      }
    }
    const whole = Math.floor((samples.length - off) / this.size) * this.size;
    if (whole > 0) this.emit(rmsWindows(samples.subarray(off, off + whole), this.sampleRate, this.windowMs));
    off += whole;
    const rest = samples.length - off;
    if (rest > 0) {
      this.carry.set(samples.subarray(off), this.carried);
      this.carried += rest;
    }
  }

  /** Flushes the final partial window and returns all windows (dBFS). */
  finish(): Float32Array {
    if (this.carried > 0) {
      this.emit(rmsWindows(this.carry.subarray(0, this.carried), this.sampleRate, this.windowMs));
      this.carried = 0;
    }
    const out = new Float32Array(this.total);
    let pos = 0;
    for (const p of this.parts) {
      out.set(p, pos);
      pos += p.length;
    }
    this.parts.length = 0;
    this.parts.push(out);
    return out;
  }

  private emit(db: Float32Array) {
    this.parts.push(db);
    this.total += db.length;
  }
}

/** At most `maxBuckets` values, each the max dB of its bucket of windows (for drawing the waveform). */
export function loudnessSummary(db: Float32Array, maxBuckets: number): number[] {
  if (db.length === 0) return [];
  const per = Math.max(1, Math.ceil(db.length / maxBuckets));
  const out: number[] = [];
  for (let from = 0; from < db.length; from += per) {
    let m = -Infinity;
    const to = Math.min(db.length, from + per);
    for (let i = from; i < to; i++) if (db[i] > m) m = db[i];
    out.push(m);
  }
  return out;
}

/** In place: linear fade-in over the first `n` frames and/or fade-out over the last `n` (clamped to half). */
export function fadeEdges(planes: Float32Array[], n: number, fadeIn: boolean, fadeOut: boolean): void {
  for (const p of planes) {
    const len = p.length;
    const k = Math.min(n, Math.floor(len / 2));
    if (k <= 0) continue;
    for (let i = 0; i < k; i++) {
      if (fadeIn) p[i] *= i / k;
      if (fadeOut) p[len - 1 - i] *= i / k;
    }
  }
}
