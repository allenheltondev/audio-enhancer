// Punch and roll: blending a replacement take into the audio around it. Pure: no React, no DOM.
// Unit tested in blend.test.ts.
//
// A replacement take sits between the audio before it and the audio after it. Two things make the
// joins inaudible:
//   - Gain: the take is scaled to the level of the audio around it (RMS of before + after), within
//     +/-12 dB, unless the user sets a manual gain (still bounded). After gain the take never peaks
//     above PEAK_CEILING, so a hot take is turned down rather than clipped.
//   - Fades: each join is a crossfade of FADE_MS (default 10 ms), so the level change at the join is
//     spread over the fade instead of being a hard step. A crossfade overlaps the audio it joins, so
//     the rendered length is before + take + after - 2 * fadeSamples. A take too short for its fades
//     gets shorter fades (at most half its length), so it still renders.
//
// computeBlendParameters decides the parameters once; renderReplacement is deterministic, so the
// same parameter object gives the same samples for preview and export. Inputs are never mutated.
import { peakOf } from "../recorder/wav";

/** The gain range: -12 dB to +12 dB. */
export const MIN_GAIN = 0.25;
export const MAX_GAIN = 4;
/** The take's peak after gain may not exceed this (full scale is 1). */
export const PEAK_CEILING = 0.99;
/** The length of each join's crossfade unless the caller asks for another (milliseconds). */
export const DEFAULT_FADE_MS = 10;

/** Audio below this RMS (about -80 dBFS) counts as silence: its level says nothing about loudness. */
const SILENCE_RMS = 1e-4;
/** Headroom under the ceiling that absorbs float32 rounding, so a rendered peak never exceeds it. */
const CEILING_HEADROOM = 1e-6;
/** Half the resampling filter's length, in source samples on each side of the output position. */
const RESAMPLE_HALF_WIDTH = 16;

export interface BlendInput {
  /** Audio before the punch, at the session sample rate. */
  before: Float32Array;
  /** Audio after the punch, at the session sample rate. */
  after: Float32Array;
  /** The replacement take, as recorded (in its own sample rate). */
  take: Float32Array;
  /** A manual gain in dB. It replaces the derived gain and is still bounded to +/-12 dB. */
  manualGainDb?: number;
  /** The crossfade length at each join, in milliseconds. */
  fadeMs?: number;
}

export interface BlendParameters {
  /** The take's gain, within [MIN_GAIN, MAX_GAIN] and limited so the take's peak stays under the ceiling. */
  gain: number;
  /** `gain` in dB. */
  gainDb: number;
  /** The crossfade length at each join, in milliseconds. */
  fadeMs: number;
  /** The highest value the take may reach after gain (PEAK_CEILING). */
  peakCeiling: number;
}

export interface RenderInput {
  before: Float32Array;
  take: Float32Array;
  after: Float32Array;
  /** The sample rate of before and after, and of the rendered output. */
  sampleRate: number;
  /** The take's sample rate. The take is resampled to `sampleRate`, keeping its duration. */
  takeSampleRate?: number;
  parameters: BlendParameters;
}

export interface Replacement {
  samples: Float32Array;
  /** The gain applied to the take, after the peak limit is re-checked on the resampled take. */
  gain: number;
  /** The length of each crossfade, in samples. */
  fadeSamples: number;
  durationSeconds: number;
  /** The highest absolute sample value in `samples`. */
  peak: number;
}

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

function sumOfSquares(samples: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i]! * samples[i]!;
  return sum;
}

function rmsOf(samples: Float32Array): number {
  return samples.length === 0 ? 0 : Math.sqrt(sumOfSquares(samples) / samples.length);
}

/**
 * The gain that makes the take as loud as the audio around it. Unity when either side or the take
 * is silent, since there is no level to match.
 */
function derivedGain(before: Float32Array, after: Float32Array, take: Float32Array): number {
  if (rmsOf(before) < SILENCE_RMS || rmsOf(after) < SILENCE_RMS) return 1;
  const takeRms = rmsOf(take);
  if (takeRms < SILENCE_RMS) return 1;
  const contextRms = Math.sqrt((sumOfSquares(before) + sumOfSquares(after)) / (before.length + after.length));
  return clamp(contextRms / takeRms, MIN_GAIN, MAX_GAIN);
}

/** The gain lowered, if needed, so `takePeak` times it stays under the ceiling. */
function limitToCeiling(gain: number, takePeak: number): number {
  if (!(takePeak > 0)) return gain;
  return Math.min(gain, (PEAK_CEILING - CEILING_HEADROOM) / takePeak);
}

/**
 * The blend parameters for a take: the gain (derived from the surrounding audio, or the manual one),
 * limited so the take's peak stays under PEAK_CEILING, and the crossfade length.
 *
 * The peak limit takes precedence over the gain range: a take peaking far above full scale (beyond
 * 4 x PEAK_CEILING) is turned down further than -12 dB rather than clipped.
 */
export function computeBlendParameters({ before, after, take, manualGainDb, fadeMs }: BlendInput): BlendParameters {
  const requested = manualGainDb !== undefined && Number.isFinite(manualGainDb)
    ? 10 ** (manualGainDb / 20)
    : derivedGain(before, after, take);
  const gain = limitToCeiling(clamp(requested, MIN_GAIN, MAX_GAIN), peakOf(take));
  return {
    gain,
    gainDb: 20 * Math.log10(gain),
    fadeMs: fadeMs === undefined || !Number.isFinite(fadeMs) ? DEFAULT_FADE_MS : Math.max(0, fadeMs),
    peakCeiling: PEAK_CEILING,
  };
}

/** Hann-windowed sinc resampling, with a cutoff at the lower of the two Nyquist frequencies. */
function resample(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  const outLength = Math.round((input.length * toRate) / fromRate);
  const out = new Float32Array(outLength);
  if (input.length === 0) return out;
  const step = fromRate / toRate; // source samples per output sample
  const cutoff = Math.min(1, toRate / fromRate); // relative to the source's Nyquist frequency
  const half = RESAMPLE_HALF_WIDTH;
  for (let j = 0; j < outLength; j++) {
    const x = j * step;
    const center = Math.floor(x);
    let sum = 0;
    let norm = 0;
    for (let k = center - half + 1; k <= center + half; k++) {
      if (k < 0 || k >= input.length) continue;
      const t = x - k;
      const sinc = t === 0 ? 1 : Math.sin(Math.PI * cutoff * t) / (Math.PI * cutoff * t);
      const weight = cutoff * sinc * (0.5 + 0.5 * Math.cos((Math.PI * t) / half));
      sum += input[k]! * weight;
      norm += weight;
    }
    // Normalized over the taps that exist, so the level holds at the edges.
    out[j] = norm === 0 ? 0 : sum / norm;
  }
  return out;
}

/** The raised-cosine weight of the incoming audio at sample `i` of a `length`-sample crossfade. */
const fadeIn = (i: number, length: number) => 0.5 - 0.5 * Math.cos((Math.PI * (i + 0.5)) / length);

function assertRate(name: string, rate: number) {
  if (!(rate > 0) || !Number.isFinite(rate)) throw new RangeError(`${name} must be a positive number, got ${rate}`);
}

/**
 * The rendered replacement: before, then the take (resampled and gained) crossfaded into the audio
 * before and after it. Deterministic for a given input and parameter object.
 */
export function renderReplacement({
  before, take, after, sampleRate, takeSampleRate = sampleRate, parameters,
}: RenderInput): Replacement {
  assertRate("sampleRate", sampleRate);
  assertRate("takeSampleRate", takeSampleRate);

  const resampled = takeSampleRate === sampleRate ? take : resample(take, takeSampleRate, sampleRate);
  // Re-checked on the resampled take, which can differ slightly from the original's peak.
  const gain = limitToCeiling(clamp(parameters.gain, MIN_GAIN, MAX_GAIN), peakOf(resampled));

  const fadeSamples = Math.max(0, Math.min(
    Math.round((parameters.fadeMs * sampleRate) / 1000),
    before.length,
    after.length,
    Math.floor(resampled.length / 2), // the two crossfades must not overlap inside the take
  ));
  const takeLength = resampled.length;
  const samples = new Float32Array(before.length + takeLength + after.length - 2 * fadeSamples);

  // Before, up to where the first crossfade starts.
  const beforeBody = before.length - fadeSamples;
  samples.set(before.subarray(0, beforeBody), 0);
  let o = beforeBody;
  // The first crossfade: the end of before fades out as the start of the take fades in.
  for (let i = 0; i < fadeSamples; i++) {
    const w = fadeIn(i, fadeSamples);
    samples[o++] = before[beforeBody + i]! * (1 - w) + resampled[i]! * gain * w;
  }
  // The take between the two crossfades.
  for (let k = fadeSamples; k < takeLength - fadeSamples; k++) samples[o++] = resampled[k]! * gain;
  // The second crossfade: the end of the take fades out as the start of after fades in.
  for (let i = 0; i < fadeSamples; i++) {
    const w = fadeIn(i, fadeSamples);
    samples[o++] = resampled[takeLength - fadeSamples + i]! * gain * (1 - w) + after[i]! * w;
  }
  // After, from where the second crossfade ends.
  samples.set(after.subarray(fadeSamples), o);

  return {
    samples,
    gain,
    fadeSamples,
    durationSeconds: samples.length / sampleRate,
    peak: peakOf(samples),
  };
}
