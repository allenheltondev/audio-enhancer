// Waveform peaks: reducing decoded audio to min/max buckets, a pyramid of coarser levels for
// zoomed-out views, and drawing the visible part on a canvas. Pure apart from the canvas context
// passed in. Unit tested in waveform.test.ts; loading lives in usePeaks.ts.
import type { Cut } from "../api/types";

/** Min/max of the audio per bucket of 1/rate seconds, mixed across channels. */
export interface Peaks {
  /** Buckets per second. */
  rate: number;
  min: Float32Array;
  max: Float32Array;
}

/** Base resolution: 5 ms buckets, about 5.8 MB for an hour (both arrays), plus as much again for the coarser levels. */
export const PEAK_RATE = 200;

/** Reduces samples (one array per channel, same length) to `rate` min/max buckets per second. */
export function reducePeaks(channels: readonly Float32Array[], sampleRate: number, rate = PEAK_RATE): Peaks {
  return new PeakBuilder(rate).add(channels, sampleRate, 0).peaks();
}

/** Collects min/max peaks from pieces of audio placed anywhere on the timeline. */
export class PeakBuilder {
  private min = new Float32Array(4096).fill(Infinity);
  private max = new Float32Array(4096).fill(-Infinity);
  private used = 0;
  constructor(readonly rate = PEAK_RATE) {}

  /** Adds samples (one array per channel) that start at `start` seconds; `skip` leading samples are ignored. */
  add(channels: readonly Float32Array[], sampleRate: number, start: number, skip = 0): this {
    const length = channels[0]?.length ?? 0;
    if (length <= skip) return this;
    const perSample = this.rate / sampleRate;
    const offset = start * this.rate;
    this.ensure(Math.floor(offset + (length - 1) * perSample) + 1);
    let i = skip;
    while (i < length) {
      const bucket = Math.floor(offset + i * perSample + 1e-9);
      // The samples falling in this bucket.
      const next = Math.min(length, Math.max(i + 1, Math.ceil((bucket + 1 - offset) / perSample - 1e-9)));
      if (bucket >= 0) {
        let lo = this.min[bucket]!;
        let hi = this.max[bucket]!;
        for (const channel of channels) {
          for (let k = i; k < next; k++) {
            const v = channel[k]!;
            if (v < lo) lo = v;
            if (v > hi) hi = v;
          }
        }
        this.min[bucket] = lo;
        this.max[bucket] = hi;
      }
      i = next;
    }
    return this;
  }

  private ensure(count: number) {
    if (count > this.used) this.used = count;
    if (count <= this.min.length) return;
    let size = this.min.length;
    while (size < count) size *= 2;
    const min = new Float32Array(size).fill(Infinity);
    const max = new Float32Array(size).fill(-Infinity);
    min.set(this.min);
    max.set(this.max);
    this.min = min;
    this.max = max;
  }

  /** The peaks so far; buckets nothing landed in read as silence. */
  peaks(): Peaks {
    const min = this.min.slice(0, this.used);
    const max = this.max.slice(0, this.used);
    for (let b = 0; b < this.used; b++) {
      if (min[b] === Infinity) min[b] = 0;
      if (max[b] === -Infinity) max[b] = 0;
    }
    return { rate: this.rate, min, max };
  }
}

/** The base peaks and successively halved levels, down to `smallest` buckets. Level k has rate / 2^k. */
export function buildLevels(base: Peaks, smallest = 256): Peaks[] {
  const levels = [base];
  let current = base;
  while (current.min.length > smallest) {
    const count = Math.ceil(current.min.length / 2);
    const min = new Float32Array(count);
    const max = new Float32Array(count);
    for (let b = 0; b < count; b++) {
      const a = 2 * b;
      const c = Math.min(a + 1, current.min.length - 1);
      min[b] = Math.min(current.min[a]!, current.min[c]!);
      max[b] = Math.max(current.max[a]!, current.max[c]!);
    }
    current = { rate: current.rate / 2, min, max };
    levels.push(current);
  }
  return levels;
}

/** The coarsest level whose buckets are no longer than `secondsPerPixel` (the base level when zoomed in past it). */
export function pickLevel(levels: readonly Peaks[], secondsPerPixel: number): Peaks {
  let chosen = levels[0]!;
  for (const level of levels) {
    if (1 / level.rate <= secondsPerPixel) chosen = level;
  }
  return chosen;
}

/** Min and max over [t0, t1) of a level; the bucket at t0 when the range is inside one bucket. */
export function rangePeak(level: Peaks, t0: number, t1: number): [number, number] {
  const n = level.min.length;
  const from = Math.max(0, Math.floor(t0 * level.rate));
  const to = Math.min(n, Math.max(from + 1, Math.ceil(t1 * level.rate)));
  let lo = 0;
  let hi = 0;
  for (let b = from; b < to; b++) {
    if (level.min[b]! < lo) lo = level.min[b]!;
    if (level.max[b]! > hi) hi = level.max[b]!;
  }
  return [lo, hi];
}

/** The loudest absolute sample, from the coarsest level, to scale the drawing. */
export function loudest(levels: readonly Peaks[]): number {
  const level = levels[levels.length - 1]!;
  let peak = 0;
  for (let b = 0; b < level.min.length; b++) peak = Math.max(peak, -level.min[b]!, level.max[b]!);
  return peak;
}

export interface DrawOptions {
  /** Scroll offset (px) and zoom (px per second) of the view; the canvas is the visible width. */
  left: number;
  zoom: number;
  width: number;
  height: number;
  /** Device pixel ratio the canvas is scaled by. */
  ratio: number;
  /** Cut ranges, sorted: drawn in `cutColor`. */
  cuts: readonly Cut[];
  color: string;
  cutColor: string;
  /** Total duration: nothing is drawn after it. */
  duration: number;
}

/** Draws the visible columns only: about one rectangle per CSS pixel of width, whatever the recording's length. */
export function drawWaveform(ctx: CanvasRenderingContext2D, levels: readonly Peaks[], o: DrawOptions) {
  ctx.setTransform(o.ratio, 0, 0, o.ratio, 0, 0);
  ctx.clearRect(0, 0, o.width, o.height);
  const step = 1 / o.zoom;
  const level = pickLevel(levels, step);
  const gain = (o.height / 2 - 2) / Math.max(0.05, loudest(levels));
  const mid = o.height / 2;
  const kept = new Path2D();
  const removed = new Path2D();
  let c = 0;
  for (let x = 0; x < o.width; x++) {
    const t0 = (o.left + x) / o.zoom;
    if (t0 >= o.duration) break;
    const t1 = Math.min(o.duration, t0 + step);
    while (c < o.cuts.length && o.cuts[c]!.end <= t0) c++;
    const cut = o.cuts[c];
    const inCut = !!cut && cut.start <= t0 && (t0 + t1) / 2 < cut.end;
    const [lo, hi] = rangePeak(level, t0, t1);
    const top = mid - hi * gain;
    const height = Math.max(1, (hi - lo) * gain);
    (inCut ? removed : kept).rect(x, top, 1, height);
  }
  ctx.fillStyle = o.color;
  ctx.fill(kept);
  ctx.fillStyle = o.cutColor;
  ctx.fill(removed);
}
