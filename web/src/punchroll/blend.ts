// Punch and roll: matching a replacement take's level to the surrounding speech and blending the
// joins with short crossfades, so a punched-in word does not jump in volume or click.
//
// Pure and synchronous: the same parameter object renders identically in the browser preview and in
// any export, and the input arrays are never mutated. Unit tested in blend.test.ts.

/** The largest gain change derived from the surrounding level, in either direction (+/-12 dB). */
export const MAX_GAIN_DB = 12;
/** The gain bounds that correspond to MAX_GAIN_DB: 10^(12/20) rounds to 4, 10^(-12/20) to 0.25. */
export const MIN_GAIN = 0.25;
export const MAX_GAIN = 4;

/** The default crossfade at each join, in milliseconds. */
export const DEFAULT_FADE_MS = 10;

/** The highest sample value the gained take may reach (-0.1 dBFS), leaving headroom for the joins. */
export const PEAK_LIMIT = 0.99;

/** The shared render parameters of a punch-and-roll replacement, computed once and used by both preview and export. */
export interface BlendParameters {
  /** Linear gain applied to the take. */
  gain: number;
  /** The same gain in dB. */
  gainDb: number;
  /** Crossfade length at each join, in milliseconds. */
  fadeMs: number;
  /** The largest gain that keeps the take's own peak under PEAK_LIMIT. */
  peakCeiling: number;
}

/** Root mean square of samples; 0 for silence or an empty array. */
function rms(samples: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i]! * samples[i]!;
  return samples.length ? Math.sqrt(sum / samples.length) : 0;
}

/** The loudest absolute sample; 0 for silence or an empty array. */
function peak(samples: Float32Array): number {
  let p = 0;
  for (let i = 0; i < samples.length; i++) {
    const x = Math.abs(samples[i]!);
    if (x > p) p = x;
  }
  return p;
}

/**
 * Derives the gain and fade for a replacement take. The gain matches the take's RMS to the nearby
 * context (before and after pooled together, so a long silent stretch does not drag the average
 * down), bounded to +/-12 dB; silence on either side means there is no level to match to and gives
 * unity gain. `manualGainDb` overrides the derived gain, still bounded. Either way the gain is
 * capped so the gained take's peak stays under PEAK_LIMIT: `peakCeiling` reports that cap.
 */
export function computeBlendParameters({
  before,
  after,
  take,
  manualGainDb,
  fadeMs,
}: {
  before: Float32Array;
  after: Float32Array;
  take: Float32Array;
  manualGainDb?: number;
  fadeMs?: number;
}): BlendParameters {
  const takePeak = peak(take);
  const peakCeiling = takePeak > 0 ? PEAK_LIMIT / takePeak : Infinity;

  let gain = 1;
  if (manualGainDb !== undefined) {
    gain = Math.pow(10, manualGainDb / 20);
  } else {
    const takeRms = rms(take);
    let sum = 0;
    let count = 0;
    for (const part of [before, after]) {
      for (let i = 0; i < part.length; i++) {
        sum += part[i]! * part[i]!;
        count++;
      }
    }
    const contextRms = count ? Math.sqrt(sum / count) : 0;
    // Silence on either side: no level to match to, so unity gain.
    if (takeRms > 0 && contextRms > 0) gain = contextRms / takeRms;
  }

  // Bound the derived or manual gain to +/-12 dB.
  gain = Math.min(MAX_GAIN, Math.max(MIN_GAIN, gain));
  // The peak ceiling wins over the bound: a take that would clip is turned down further.
  gain = Math.min(gain, peakCeiling);

  return {
    gain,
    gainDb: 20 * Math.log10(gain),
    fadeMs: fadeMs ?? DEFAULT_FADE_MS,
    peakCeiling,
  };
}

export interface ReplacementRender {
  samples: Float32Array;
  /** The gain actually applied to the take. */
  gain: number;
  /** The crossfade length used at each join, in output samples (capped for short takes). */
  fadeSamples: number;
  durationSeconds: number;
  /** The loudest absolute sample of the rendered output. */
  peak: number;
}

/**
 * Renders `before`, the gained take, and `after` into one buffer, with an equal-power (sin/cos)
 * crossfade of `parameters.fadeMs` at both joins. The fades overlap the audio either side, so the
 * rendered length is before + take + after - 2*fadeSamples. The fade is capped so a very short
 * take still renders: it may not exceed half the take's length, nor before's or after's length.
 * `takeSampleRate` differing from `sampleRate` resamples the take (linear interpolation),
 * preserving its duration. Pure: the input arrays are not mutated.
 */
export function renderReplacement({
  before,
  take,
  after,
  sampleRate,
  takeSampleRate,
  parameters,
}: {
  before: Float32Array;
  take: Float32Array;
  after: Float32Array;
  sampleRate: number;
  takeSampleRate?: number;
  parameters: BlendParameters;
}): ReplacementRender {
  // Resample the take to the output rate when it was recorded at a different rate, preserving its
  // duration; otherwise copy so the gain below never touches the caller's array.
  let gained: Float32Array;
  if (takeSampleRate !== undefined && takeSampleRate !== sampleRate && take.length > 0) {
    const outLength = Math.max(1, Math.round((take.length * sampleRate) / takeSampleRate));
    const resampled = new Float32Array(outLength);
    const step = takeSampleRate / sampleRate;
    for (let i = 0; i < outLength; i++) {
      const pos = i * step;
      const i0 = Math.floor(pos);
      const i1 = Math.min(take.length - 1, i0 + 1);
      const frac = pos - i0;
      resampled[i] = take[i0]! * (1 - frac) + take[i1]! * frac;
    }
    gained = resampled;
  } else {
    gained = take.slice();
  }

  const gain = parameters.gain;
  if (gain !== 1) {
    for (let i = 0; i < gained.length; i++) gained[i] = gained[i]! * gain;
  }

  // The crossfade length, capped so both joins fit: the take must be at least two fades long, and
  // before and after must each cover one fade.
  const wanted = Math.round((parameters.fadeMs / 1000) * sampleRate);
  const fadeSamples = Math.max(0, Math.min(wanted, before.length, after.length, Math.floor(gained.length / 2)));

  // Stitch: before, crossfade into the take, the take's middle, crossfade into after, after.
  const outLength = before.length + gained.length + after.length - 2 * fadeSamples;
  const out = new Float32Array(Math.max(0, outLength));
  let o = 0;

  // The part of `before` before the first fade.
  const beforeKept = before.length - fadeSamples;
  out.set(before.subarray(0, beforeKept), o);
  o += beforeKept;

  // First join: the tail of `before` crossfaded into the head of the take.
  for (let k = 0; k < fadeSamples; k++) {
    const angle = (Math.PI / 2) * ((k + 0.5) / fadeSamples);
    out[o + k] = before[beforeKept + k]! * Math.cos(angle) + gained[k]! * Math.sin(angle);
  }
  o += fadeSamples;

  // The middle of the take, between the two fades.
  const takeMiddle = gained.length - 2 * fadeSamples;
  if (takeMiddle > 0) {
    out.set(gained.subarray(fadeSamples, fadeSamples + takeMiddle), o);
    o += takeMiddle;
  }

  // Second join: the tail of the take crossfaded into the head of `after`.
  for (let k = 0; k < fadeSamples; k++) {
    const angle = (Math.PI / 2) * ((k + 0.5) / fadeSamples);
    out[o + k] = gained[fadeSamples + takeMiddle + k]! * Math.cos(angle) + after[k]! * Math.sin(angle);
  }
  o += fadeSamples;

  // The part of `after` after the second fade.
  if (after.length > fadeSamples) {
    out.set(after.subarray(fadeSamples), o);
  }

  return {
    samples: out,
    gain,
    fadeSamples,
    durationSeconds: out.length / sampleRate,
    peak: peak(out),
  };
}
