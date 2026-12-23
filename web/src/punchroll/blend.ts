// Punch and roll: replacing a stretch of a recording with a new take, level-matched to the
// surrounding audio and crossfaded at both joins. Pure and synchronous, so a preview and an export
// given the same parameters render identically. Unit tested in blend.test.ts.
//
// The take's gain is derived from RMS matching against the nearby context (the audio before and
// after the replaced stretch), bounded to [0.25, 4] (about +/-12 dB), with an optional manual
// override. The gained take never peaks above the ceiling. Each join is an equal-power crossfade
// that overlaps the end of one part with the start of the next, so the boundary step is spread
// over the fade rather than a hard click. The fade is capped where a part is too short to give
// it room.

/** The smallest gain: the take is turned down to a quarter of its level (about -12 dB). */
export const MIN_GAIN = 0.25;
/** The largest gain: the take is turned up fourfold (about +12 dB). */
export const MAX_GAIN = 4;

/** The highest the gained take may peak at, leaving headroom below full scale. */
export const PEAK_CEILING = 0.99;

/** The default crossfade at each join. */
export const DEFAULT_FADE_MS = 10;

/** The shared render parameters: computed once, used by both preview and export. */
export interface BlendParameters {
  /** Linear gain applied to the take. */
  gain: number;
  /** The same gain in dB. */
  gainDb: number;
  /** Requested crossfade length at each join, in milliseconds (capped to the samples at hand at render). */
  fadeMs: number;
  /** The highest the gained take may peak at. */
  peakCeiling: number;
}

function sumSquares(samples: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i]! * samples[i]!;
  return sum;
}

function rms(samples: Float32Array): number {
  return samples.length === 0 ? 0 : Math.sqrt(sumSquares(samples) / samples.length);
}

function peakOf(samples: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const x = Math.abs(samples[i]!);
    if (x > peak) peak = x;
  }
  return peak;
}

const clampGain = (gain: number) => Math.max(MIN_GAIN, Math.min(MAX_GAIN, gain));

/**
 * The gain and fade for a replacement. The take is matched to the surrounding audio's RMS
 * (before and after combined), bounded to [0.25, 4] (about +/-12 dB); `manualGainDb` overrides
 * the derived gain, still bounded. Silence on either side (or in the take) means there is no
 * level to match, so unity gain. The gained take is then capped so it never peaks above
 * `peakCeiling`.
 */
export function computeBlendParameters({ before, after, take, manualGainDb, fadeMs }: {
  before: Float32Array;
  after: Float32Array;
  take: Float32Array;
  manualGainDb?: number;
  fadeMs?: number;
}): BlendParameters {
  let gain: number;
  if (manualGainDb !== undefined) {
    gain = clampGain(10 ** (manualGainDb / 20));
  } else if (rms(before) === 0 || rms(after) === 0 || rms(take) === 0) {
    gain = 1; // silence on either side: nothing to match, unity gain
  } else {
    const contextLength = before.length + after.length;
    const contextRms = Math.sqrt((sumSquares(before) + sumSquares(after)) / contextLength);
    gain = clampGain(contextRms / rms(take));
  }

  // The gained take must not peak above the ceiling.
  const takePeak = peakOf(take);
  if (takePeak > 0 && gain * takePeak > PEAK_CEILING) gain = PEAK_CEILING / takePeak;

  return { gain, gainDb: 20 * Math.log10(gain), fadeMs: fadeMs ?? DEFAULT_FADE_MS, peakCeiling: PEAK_CEILING };
}

/** The result of rendering a replacement. */
export interface RenderResult {
  /** The rendered audio: before, the gained take, and after, crossfaded at both joins. */
  samples: Float32Array;
  /** The gain that was applied to the take. */
  gain: number;
  /** The crossfade length that was used at each join, in samples (capped from the requested fadeMs). */
  fadeSamples: number;
  /** The rendered length in seconds. */
  durationSeconds: number;
  /** The highest absolute sample in the render. */
  peak: number;
}

/** Linear-interpolation resampling from `fromRate` to `toRate`, preserving duration. */
function resample(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  const ratio = toRate / fromRate;
  const outLength = Math.max(0, Math.round(input.length * ratio));
  const output = new Float32Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const src = i / ratio;
    const i0 = Math.min(Math.floor(src), input.length - 1);
    const i1 = Math.min(i0 + 1, input.length - 1);
    const frac = src - i0;
    output[i] = input[i0]! * (1 - frac) + input[i1]! * frac;
  }
  return output;
}

/**
 * Renders the replacement: the gained take (resampled when `takeSampleRate` differs from
 * `sampleRate`) between `before` and `after`, with an equal-power crossfade overlapping each join.
 * The rendered length is before + take + after - 2 * fadeSamples; the fade is capped so very short
 * parts still render. The same `parameters` always produce the same samples, and no input is
 * mutated.
 */
export function renderReplacement({ before, take, after, sampleRate, takeSampleRate, parameters }: {
  before: Float32Array;
  take: Float32Array;
  after: Float32Array;
  sampleRate: number;
  takeSampleRate?: number;
  parameters: BlendParameters;
}): RenderResult {
  const { gain, fadeMs } = parameters;

  // The gained take, in a new array: the input is never mutated.
  const gained = new Float32Array(take.length);
  for (let i = 0; i < take.length; i++) gained[i] = take[i]! * gain;

  // Resample when the take was recorded at a different rate, preserving its duration.
  const rate = takeSampleRate ?? sampleRate;
  const sized = rate === sampleRate ? gained : resample(gained, rate, sampleRate);

  // The fade at each join, capped where a part is too short to give it room: both ends of the
  // take are consumed by the joins, and before and after must each spare fadeSamples.
  const requested = Math.max(0, Math.round((fadeMs / 1000) * sampleRate));
  const fadeSamples = Math.min(requested, before.length, after.length, Math.floor(sized.length / 2));

  const B = before.length;
  const T = sized.length;
  const A = after.length;
  const F = fadeSamples;
  const output = new Float32Array(Math.max(0, B + T + A - 2 * F));

  // Before the first join, at full volume.
  output.set(before.subarray(0, Math.max(0, B - F)), 0);
  // First join: the end of before crossfades into the start of the take.
  for (let k = 0; k < F; k++) {
    const angle = (Math.PI / 2) * (k + 0.5) / F;
    output[B - F + k] = before[B - F + k]! * Math.cos(angle) + sized[k]! * Math.sin(angle);
  }
  // The body of the take, between the joins, at full volume.
  if (T > 2 * F) output.set(sized.subarray(F, T - F), B);
  // Second join: the end of the take crossfades into the start of after.
  for (let k = 0; k < F; k++) {
    const angle = (Math.PI / 2) * (k + 0.5) / F;
    output[B + T - 2 * F + k] = sized[T - F + k]! * Math.cos(angle) + after[k]! * Math.sin(angle);
  }
  // After the second join, at full volume.
  if (A > F) output.set(after.subarray(F), B + T - F);

  return {
    samples: output,
    gain,
    fadeSamples: F,
    durationSeconds: output.length / sampleRate,
    peak: peakOf(output),
  };
}
