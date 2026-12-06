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

/**
 * Assembles one kept range's audio from decoded pieces of any size: exactly `totalFrames` frames out
 * (extra dropped, missing padded with silence), with a linear fade of `fadeFrames` at the start
 * (running across pieces) and/or at the end (the last `fadeFrames` are held back until `finish`).
 */
export class RangeAudio {
  private pushed = 0; // frames accepted so far (≤ totalFrames)
  private tail: Float32Array[] | null = null; // frames not yet released

  constructor(
    private readonly totalFrames: number,
    private readonly fadeFrames: number,
    private readonly fadeIn: boolean,
    private readonly fadeOut: boolean,
  ) {}

  /** Adds a piece (one plane per channel); returns the pieces safe to emit now. */
  push(planes: Float32Array[]): Float32Array[][] {
    const n = Math.min(planes[0]?.length ?? 0, this.totalFrames - this.pushed);
    if (n <= 0) return [];
    const piece = planes.map((p) => Float32Array.from(p.subarray(0, n)));
    if (this.fadeIn && this.pushed < this.fadeFrames) {
      const upto = Math.min(n, this.fadeFrames - this.pushed);
      for (const p of piece) for (let i = 0; i < upto; i++) p[i] *= (this.pushed + i) / this.fadeFrames;
    }
    this.pushed += n;
    const all = this.tail ? concatPlanes(this.tail, piece) : piece;
    const hold = this.fadeOut ? Math.min(this.fadeFrames, all[0].length) : 0;
    const release = all[0].length - hold;
    this.tail = hold > 0 ? all.map((p) => p.subarray(release)) : null;
    return release > 0 ? [all.map((p) => p.subarray(0, release))] : [];
  }

  /** The rest of the range: the faded tail plus silence up to `totalFrames`. */
  finish(channels: number): Float32Array[] {
    const tail = this.tail ?? Array.from({ length: Math.max(1, channels) }, () => new Float32Array(0));
    this.tail = null;
    if (this.fadeOut) {
      for (const p of tail) {
        const k = Math.min(this.fadeFrames, p.length);
        for (let i = 0; i < k; i++) p[p.length - 1 - i] *= i / this.fadeFrames;
      }
    }
    const pad = this.totalFrames - this.pushed;
    return pad > 0 ? concatPlanes(tail, tail.map(() => new Float32Array(pad))) : tail;
  }
}

function concatPlanes(a: Float32Array[], b: Float32Array[]): Float32Array[] {
  return a.map((p, c) => {
    const out = new Float32Array(p.length + b[c].length);
    out.set(p);
    out.set(b[c], p.length);
    return out;
  });
}
