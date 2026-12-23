// Punch and roll: replace a stretch of a recording with a new take, matching the take's level to
// the surrounding audio and crossfading both joins so there is no click. Pure functions, shared by
// the preview and the export so both render exactly the same samples.
//
// `computeBlendParameters` derives a gain from the RMS of the take versus the nearby context
// (before + after), bounded to +/-12 dB, with a manual override and a peak ceiling.
// `renderReplacement` applies that gain, resamples the take when its sample rate differs, and
// crossfades both joins (equal power, overlapping), so the result is exactly as long as a hard
// join would make it minus the overlap.

/** Default fade at each join, in milliseconds. */
export const DEFAULT_FADE_MS = 10;

/** The most gain either way: +/-12 dB. */
export const MAX_GAIN_DB = 12;

/** The lowest and highest linear gain, +/-12 dB. */
export const MIN_GAIN = 10 ** (-MAX_GAIN_DB / 20);
export const MAX_GAIN = 10 ** (MAX_GAIN_DB / 20);

/** The take's peak after gain may not exceed this. */
export const PEAK_CEILING = 0.99;

/** Below this RMS a stretch counts as silence. */
const SILENCE_RMS = 1e-6;

/** Root mean square of a stretch; 0 for an empty one. */
function rms(samples: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i]! * samples[i]!;
  return samples.length > 0 ? Math.sqrt(sum / samples.length) : 0;
}

/** Largest absolute sample; 0 for an empty stretch. */
function peakOf(samples: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const x = Math.abs(samples[i]!);
    if (x > peak) peak = x;
  }
  return peak;
}

export interface BlendParametersInput {
  /** The audio before the replaced stretch. */
  before: Float32Array;
  /** The audio after the replaced stretch. */
  after: Float32Array;
  /** The new take replacing the stretch. */
  take: Float32Array;
  /** Overrides the derived gain, in dB; still bounded to +/-12 dB. */
  manualGainDb?: number;
  /** Fade at each join, in milliseconds; defaults to 10. */
  fadeMs?: number;
}

export interface BlendParameters {
  /** Linear gain to apply to the take. */
  gain: number;
  /** The same gain in dB. */
  gainDb: number;
  /** Fade at each join, in milliseconds. */
  fadeMs: number;
  /** The take's peak after gain may not exceed this. */
  peakCeiling: number;
}

/**
 * Derives the render parameters: a gain that matches the take's RMS to the nearby context
 * (before + after, weighted by length), bounded to +/-12 dB, a manual override when given, and
 * the fade length. Silence in the take or on either side gives unity gain. The gain is also
 * capped so the gained take's peak stays under `PEAK_CEILING`.
 */
export function computeBlendParameters({ before, after, take, manualGainDb, fadeMs }: BlendParametersInput): BlendParameters {
  let gain = 1;
  const takeRms = rms(take);
  const beforeRms = rms(before);
  const afterRms = rms(after);
  if (takeRms > SILENCE_RMS && beforeRms > SILENCE_RMS && afterRms > SILENCE_RMS) {
    const contextRms = Math.sqrt(
      (beforeRms * beforeRms * before.length + afterRms * afterRms * after.length) / (before.length + after.length),
    );
    gain = contextRms / takeRms;
  }
  if (manualGainDb !== undefined) gain = 10 ** (manualGainDb / 20);
  gain = Math.max(MIN_GAIN, Math.min(MAX_GAIN, gain));
  // Keep the gained take under the peak ceiling, however loud the take is.
  const takePeak = peakOf(take);
  if (takePeak > 0) gain = Math.min(gain, PEAK_CEILING / takePeak);
  return { gain, gainDb: 20 * Math.log10(gain), fadeMs: fadeMs ?? DEFAULT_FADE_MS, peakCeiling: PEAK_CEILING };
}

export interface RenderReplacementInput {
  before: Float32Array;
  take: Float32Array;
  after: Float32Array;
  /** Sample rate of `before` and `after`, in Hz. */
  sampleRate: number;
  /** Sample rate of `take` when it differs; the take is resampled to `sampleRate`. */
  takeSampleRate?: number;
  parameters: BlendParameters;
}

export interface RenderReplacementResult {
  samples: Float32Array;
  gain: number;
  fadeSamples: number;
  durationSeconds: number;
  peak: number;
}

/** Resamples `input` from `fromRate` to `toRate` with linear interpolation, preserving duration. */
function resample(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  const length = Math.round((input.length * toRate) / fromRate);
  const out = new Float32Array(length);
  const ratio = fromRate / toRate;
  for (let i = 0; i < length; i++) {
    const pos = i * ratio;
    const i0 = Math.min(input.length - 1, Math.floor(pos));
    const i1 = Math.min(input.length - 1, i0 + 1);
    const frac = pos - i0;
    out[i] = input[i0]! * (1 - frac) + input[i1]! * frac;
  }
  return out;
}

/**
 * Renders the replacement: `before`, then the gained (and resampled) `take`, then `after`, with an
 * equal-power crossfade at both joins. Each crossfade overlaps `fadeSamples` at the join, so the
 * result is `before + take + after - 2 * fadeSamples` samples long. The fade is capped so a very
 * short take still renders (both fades fit on the take without overlapping). Inputs are not
 * mutated; the same parameters always produce the same samples.
 */
export function renderReplacement({ before, take, after, sampleRate, takeSampleRate, parameters }: RenderReplacementInput): RenderReplacementResult {
  const resampled = takeSampleRate !== undefined && takeSampleRate !== sampleRate
    ? resample(take, takeSampleRate, sampleRate)
    : take;
  const gained = new Float32Array(resampled.length);
  for (let i = 0; i < resampled.length; i++) gained[i] = resampled[i]! * parameters.gain;

  // Both joins need room: the take holds both fades without overlapping, and each side holds its own.
  const want = Math.round((parameters.fadeMs / 1000) * sampleRate);
  const fadeSamples = Math.max(0, Math.min(want, before.length, Math.floor(gained.length / 2), after.length));

  const left = before.length - fadeSamples;   // where the first crossfade starts in the output
  const takeStart = left + fadeSamples;       // where the gained take's body starts
  const takeEnd = takeStart + gained.length - 2 * fadeSamples; // where the second crossfade starts
  const total = takeEnd + fadeSamples + (after.length - fadeSamples);
  const samples = new Float32Array(total);

  // Before, up to the first crossfade.
  samples.set(before.subarray(0, left), 0);
  // First crossfade: the tail of `before` fading out under the head of the gained take fading in.
  for (let k = 0; k < fadeSamples; k++) {
    const angle = (Math.PI / 2) * (k + 0.5) / fadeSamples;
    samples[left + k] = before[left + k]! * Math.cos(angle) + gained[k]! * Math.sin(angle);
  }
  // The body of the take, between the two crossfades.
  samples.set(gained.subarray(fadeSamples, gained.length - fadeSamples), takeStart);
  // Second crossfade: the tail of the gained take fading out under the head of `after` fading in.
  for (let k = 0; k < fadeSamples; k++) {
    const angle = (Math.PI / 2) * (k + 0.5) / fadeSamples;
    samples[takeEnd + k] = gained[gained.length - fadeSamples + k]! * Math.cos(angle) + after[k]! * Math.sin(angle);
  }
  // After, from beyond the second crossfade.
  samples.set(after.subarray(fadeSamples), takeEnd + fadeSamples);

  return {
    samples,
    gain: parameters.gain,
    fadeSamples,
    durationSeconds: total / sampleRate,
    peak: peakOf(samples),
  };
}
