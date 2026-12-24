// Punch and roll: the blend that joins a replacement take into the recording between the audio before and
// after it. Pure: no audio context, no DOM. Preview and export both call renderReplacement with the same
// parameters, so they produce the same samples. Unit tested in blend.test.ts.

/** Gain is matched to the nearby speech but never moves the take by more than this many dB either way. */
export const MAX_GAIN_DB = 12;
/** The take's peak after gain must not exceed this, so the join never clips. */
export const PEAK_CEILING = 0.99;
/** Each join is crossfaded over this long unless the audio is too short for it. */
export const DEFAULT_FADE_MS = 10;
/** RMS below this (-100 dBFS) counts as silence: there is no level to match to. */
const SILENCE_RMS = 1e-5;

export interface BlendParameters {
  /** Linear gain applied to the take, within [0.25, 4] for derived and manual gains. */
  gain: number;
  /** The same gain in dB. */
  gainDb: number;
  /** Crossfade length at each join, in milliseconds. */
  fadeMs: number;
  /** The take's peak after gain may not exceed this. */
  peakCeiling: number;
}

export interface BlendInput {
  /** Audio before the replacement, at the recording's sample rate. */
  before: Float32Array;
  /** Audio after the replacement, at the recording's sample rate. */
  after: Float32Array;
  /** The replacement take, at its own sample rate (not resampled yet). */
  take: Float32Array;
  /** Overrides the derived gain. Still bounded to +/-12 dB and to the peak ceiling. */
  manualGainDb?: number;
  /** Crossfade length at each join. Defaults to 10 ms. */
  fadeMs?: number;
}

export interface RenderInput {
  before: Float32Array;
  take: Float32Array;
  after: Float32Array;
  /** The recording's sample rate: the rate of before, after and the output. */
  sampleRate: number;
  /** The take's sample rate. The take is resampled to sampleRate, keeping its duration. Defaults to sampleRate. */
  takeSampleRate?: number;
  parameters: BlendParameters;
}

export interface RenderResult {
  samples: Float32Array;
  /** The gain applied to the take, after the peak ceiling. */
  gain: number;
  /** The crossfade length actually used at each join, in samples. */
  fadeSamples: number;
  durationSeconds: number;
  /** The largest absolute sample in the output. */
  peak: number;
}

/** Decides the take's gain and fade. Silence on either side of the replacement gives unity gain. */
export function computeBlendParameters(input: BlendInput): BlendParameters {
  const fadeMs = input.fadeMs ?? DEFAULT_FADE_MS;
  if (!Number.isFinite(fadeMs) || fadeMs < 0) throw new RangeError(`fadeMs must be a finite number of 0 or more, got ${fadeMs}`);
  if (input.manualGainDb !== undefined && !Number.isFinite(input.manualGainDb)) {
    throw new RangeError(`manualGainDb must be a finite number, got ${input.manualGainDb}`);
  }

  const takePeak = peakOf(input.take);
  let gainDb: number;
  if (input.manualGainDb !== undefined) {
    gainDb = clamp(input.manualGainDb, -MAX_GAIN_DB, MAX_GAIN_DB);
  } else {
    const beforeRms = rms(input.before);
    const afterRms = rms(input.after);
    const takeRms = rms(input.take);
    if (beforeRms < SILENCE_RMS || afterRms < SILENCE_RMS || takeRms < SILENCE_RMS) {
      gainDb = 0;
    } else {
      const contextRms = Math.sqrt((beforeRms * beforeRms * input.before.length + afterRms * afterRms * input.after.length) /
        (input.before.length + input.after.length));
      gainDb = clamp(20 * Math.log10(contextRms / takeRms), -MAX_GAIN_DB, MAX_GAIN_DB);
    }
  }

  const gain = limitGain(10 ** (gainDb / 20), takePeak, PEAK_CEILING);
  return { gain, gainDb: 20 * Math.log10(gain), fadeMs, peakCeiling: PEAK_CEILING };
}

/**
 * Joins before, take and after into one buffer. Each join is a linear crossfade over `fadeSamples`, so the
 * output length is before + take + after - 2 * fadeSamples. The fade is capped at the shortest of the three
 * pieces, so a very short take still renders (down to a single sample).
 */
export function renderReplacement(input: RenderInput): RenderResult {
  const { before, after, sampleRate, parameters } = input;
  const takeSampleRate = input.takeSampleRate ?? sampleRate;
  if (!(sampleRate > 0) || !(takeSampleRate > 0)) throw new RangeError("sample rates must be positive");

  const take = resampleTake(input.take, takeSampleRate, sampleRate);
  const gain = limitGain(parameters.gain, peakOf(take), parameters.peakCeiling);
  const scaled = new Float32Array(take.length);
  for (let i = 0; i < take.length; i++) scaled[i] = take[i]! * gain;

  const fadeSamples = Math.max(0, Math.min(
    Math.round((parameters.fadeMs * sampleRate) / 1000),
    before.length,
    scaled.length,
    after.length,
  ));
  const samples = crossfade(crossfade(before, scaled, fadeSamples), after, fadeSamples);
  return {
    samples,
    gain,
    fadeSamples,
    durationSeconds: samples.length / sampleRate,
    peak: peakOf(samples),
  };
}

/** Resamples to `toRate`, keeping the duration: the output has round(length * toRate / fromRate) samples. */
export function resampleTake(samples: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate) return samples.slice();
  const ratio = fromRate / toRate;
  const outLength = Math.round(samples.length * toRate / fromRate);
  const out = new Float32Array(outLength);
  // Windowed sinc. When downsampling, the cutoff drops to the new Nyquist so high frequencies do not alias.
  const cutoff = Math.min(1, toRate / fromRate);
  const halfWidth = 16 / cutoff;
  for (let n = 0; n < outLength; n++) {
    const position = n * ratio;
    const from = Math.max(0, Math.ceil(position - halfWidth));
    const to = Math.min(samples.length - 1, Math.floor(position + halfWidth));
    let sum = 0;
    for (let k = from; k <= to; k++) {
      const x = k - position;
      sum += samples[k]! * cutoff * sinc(cutoff * x) * hann(x / halfWidth);
    }
    out[n] = sum;
  }
  return out;
}

/** a's last `fade` samples are crossfaded into b's first `fade` samples. Output: a + b - fade samples. */
function crossfade(a: Float32Array, b: Float32Array, fade: number): Float32Array {
  const out = new Float32Array(a.length + b.length - fade);
  const join = a.length - fade;
  out.set(a.subarray(0, join), 0);
  for (let i = 0; i < fade; i++) {
    const t = (i + 1) / (fade + 1);
    out[join + i] = a[join + i]! * (1 - t) + b[i]! * t;
  }
  out.set(b.subarray(fade), a.length);
  return out;
}

/**
 * The gain, reduced if needed so the take's peak stays under the ceiling. The check is on the float32 value that
 * is stored, since rendered samples are Float32Arrays and 0.99 rounds up to 0.9900000095 in float32. Silent takes
 * are not limited.
 */
function limitGain(gain: number, peak: number, ceiling: number): number {
  if (!(peak > 0) || Math.fround(peak * gain) <= ceiling) return gain;
  let limited = Math.min(gain, ceiling / peak);
  while (Math.fround(peak * limited) > ceiling) limited *= 1 - 2 ** -30;
  return limited;
}

function rms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i]! * samples[i]!;
  return Math.sqrt(sum / samples.length);
}

function peakOf(samples: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const x = Math.abs(samples[i]!);
    if (x > peak) peak = x;
  }
  return peak;
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

function sinc(x: number): number {
  if (x === 0) return 1;
  const p = Math.PI * x;
  return Math.sin(p) / p;
}

/** Hann window over [-1, 1], zero outside. */
function hann(x: number): number {
  if (Math.abs(x) >= 1) return 0;
  return 0.5 + 0.5 * Math.cos(Math.PI * x);
}
