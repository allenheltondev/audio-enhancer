// Punch-and-roll replacement: a take that re-records a stretch of speech is matched in level to the speech
// around it, then joined to that speech with short crossfades. Both steps are pure functions over Float32Array
// samples. The preview and the export call renderReplacement with the same parameters, so they render the same
// samples. Unit tested in blend.test.ts.
import { peakOf } from "../recorder/wav";

/** Lowest and highest linear gain a take can get: ±12 dB around unity. */
export const MIN_GAIN = 0.25;
export const MAX_GAIN = 4;

/** The take's peak after gain must not exceed this (full scale is 1). */
export const PEAK_CEILING = 0.99;

/** Crossfade length at each join when none is given. */
export const DEFAULT_FADE_MS = 10;

/** A side quieter than this RMS (about -80 dBFS) counts as silence. */
const SILENCE_RMS = 1e-4;

/** Gain math aims a hair under the ceiling, so float32 samples never round above it. */
const LIMIT_MARGIN = 1 - 1e-6;

export interface BlendInput {
  /** Audio just before the replaced stretch. */
  before: Float32Array;
  /** Audio just after the replaced stretch. */
  after: Float32Array;
  /** The replacement take. */
  take: Float32Array;
  /** Replaces the derived gain. Still bounded to ±12 dB and to the peak ceiling. */
  manualGainDb?: number;
  /** Crossfade length at each join, in milliseconds. */
  fadeMs?: number;
}

export interface BlendParameters {
  /** Linear gain for the take: within MIN_GAIN..MAX_GAIN and keeps the take under peakCeiling. */
  gain: number;
  /** The same gain in decibels. */
  gainDb: number;
  /** Crossfade length at each join, in milliseconds. */
  fadeMs: number;
  /** The take's peak after gain must not exceed this. */
  peakCeiling: number;
}

export interface ReplacementInput {
  before: Float32Array;
  take: Float32Array;
  after: Float32Array;
  /** Rate of the output, and of before and after. */
  sampleRate: number;
  /** Rate of the take. Defaults to sampleRate. A different rate is resampled, keeping the take's duration. */
  takeSampleRate?: number;
  parameters: BlendParameters;
}

export interface Replacement {
  samples: Float32Array;
  /** Gain applied to the take. */
  gain: number;
  /** Length of each crossfade in samples: the requested fade, capped so that very short takes still render. */
  fadeSamples: number;
  durationSeconds: number;
  /** Peak of the take after gain, the value PEAK_CEILING limits. */
  peak: number;
}

/**
 * Works out the gain for a take from the speech either side of it. The take is matched in RMS to the combined
 * before and after audio, bounded to MIN_GAIN..MAX_GAIN, then lowered if its peak would pass the ceiling.
 * Silence on either side, or in the take, gives unity gain. A manual gain replaces the derived one.
 */
export function computeBlendParameters({ before, after, take, manualGainDb, fadeMs = DEFAULT_FADE_MS }: BlendInput): BlendParameters {
  if (!Number.isFinite(fadeMs) || fadeMs < 0) throw new RangeError(`fadeMs must be 0 or more, got ${fadeMs}`);
  if (manualGainDb !== undefined && !Number.isFinite(manualGainDb)) throw new RangeError(`manualGainDb must be a finite number, got ${manualGainDb}`);
  const derived = manualGainDb === undefined ? derivedGain(before, after, take) : clampGain(10 ** (manualGainDb / 20));
  const gain = limitPeak(derived, peakOf(take), PEAK_CEILING);
  return { gain, gainDb: 20 * Math.log10(gain), fadeMs, peakCeiling: PEAK_CEILING };
}

/**
 * Renders before, then the take (resampled if needed and scaled by the gain), then after. Each join is a
 * raised-cosine crossfade over the audio either side of it, so the output is
 * before.length + take.length + after.length - 2 * fadeSamples long. The fade is capped to the length of
 * each side and to half the take. The inputs are not changed.
 */
export function renderReplacement({ before, take, after, sampleRate, takeSampleRate = sampleRate, parameters }: ReplacementInput): Replacement {
  if (!(sampleRate > 0) || !Number.isFinite(sampleRate)) throw new RangeError(`sampleRate must be positive, got ${sampleRate}`);
  if (!(takeSampleRate > 0) || !Number.isFinite(takeSampleRate)) throw new RangeError(`takeSampleRate must be positive, got ${takeSampleRate}`);
  if (!(parameters.fadeMs >= 0) || !Number.isFinite(parameters.fadeMs)) throw new RangeError(`fadeMs must be 0 or more, got ${parameters.fadeMs}`);

  // A fresh copy, so scaling it below never touches the caller's take.
  const scaled = resample(take, takeSampleRate, sampleRate);
  const gain = limitPeak(parameters.gain, peakOf(scaled), parameters.peakCeiling);
  for (let i = 0; i < scaled.length; i++) scaled[i] = scaled[i]! * gain;

  const B = before.length;
  const T = scaled.length;
  const A = after.length;
  const fadeSamples = Math.max(0, Math.min(Math.round((parameters.fadeMs * sampleRate) / 1000), B, A, Math.floor(T / 2)));
  const F = fadeSamples;

  const out = new Float32Array(B + T + A - 2 * F);
  out.set(before);
  // The last F samples of before fade out as the take's first F fade in.
  for (let k = 0; k < F; k++) {
    const pos = B - F + k;
    const g = fadeIn(k, F);
    out[pos] = before[pos]! * (1 - g) + scaled[k]! * g;
  }
  // The take between its two fades plays at full level.
  for (let j = F; j < T - F; j++) out[B - F + j] = scaled[j]!;
  // The take's last F samples fade out as after's first F fade in.
  for (let k = 0; k < F; k++) {
    const j = T - F + k;
    const g = fadeIn(k, F);
    out[B - F + j] = scaled[j]! * (1 - g) + after[k]! * g;
  }
  // The rest of after plays at full level.
  for (let k = F; k < A; k++) out[B + T - 2 * F + k] = after[k]!;

  return { samples: out, gain, fadeSamples: F, durationSeconds: out.length / sampleRate, peak: peakOf(scaled) };
}

/** Gain that matches the take's RMS to the combined before and after audio, or unity when a side is silent. */
function derivedGain(before: Float32Array, after: Float32Array, take: Float32Array): number {
  if (isSilent(before) || isSilent(after) || isSilent(take)) return 1;
  const context = Math.sqrt((sumSquares(before) + sumSquares(after)) / (before.length + after.length));
  return clampGain(context / rms(take));
}

function clampGain(gain: number): number {
  return Math.min(MAX_GAIN, Math.max(MIN_GAIN, gain));
}

/** Lowers the gain if the peak after it would pass the ceiling (with the float32 margin). */
function limitPeak(gain: number, peak: number, ceiling: number): number {
  const limit = ceiling * LIMIT_MARGIN;
  return peak * gain > limit ? limit / peak : gain;
}

/** Weight of the incoming audio at step k of an n-step crossfade: rises from near 0 to near 1. The outgoing weight is one minus this. */
function fadeIn(k: number, n: number): number {
  return 0.5 - 0.5 * Math.cos((Math.PI * (k + 0.5)) / n);
}

/** Linear-interpolation resample to a new array. Linear interpolation never exceeds the source peak. */
function resample(samples: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate) return samples.slice();
  const n = samples.length;
  const m = Math.round((n * toRate) / fromRate);
  const out = new Float32Array(m);
  const step = fromRate / toRate;
  for (let j = 0; j < m; j++) {
    const x = Math.min(n - 1, j * step);
    const i = Math.floor(x);
    const a = samples[i]!;
    const b = samples[Math.min(n - 1, i + 1)]!;
    out[j] = a + (b - a) * (x - i);
  }
  return out;
}

function sumSquares(samples: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i]! * samples[i]!;
  return sum;
}

function rms(samples: Float32Array): number {
  return samples.length === 0 ? 0 : Math.sqrt(sumSquares(samples) / samples.length);
}

function isSilent(samples: Float32Array): boolean {
  return rms(samples) < SILENCE_RMS;
}
