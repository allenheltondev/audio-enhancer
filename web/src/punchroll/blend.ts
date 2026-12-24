export const MAX_GAIN_DB = 12;
export const MIN_GAIN = Math.pow(10, -MAX_GAIN_DB / 20);
export const MAX_GAIN = Math.pow(10, MAX_GAIN_DB / 20);
export const PEAK_CEILING = 0.99;
export const DEFAULT_FADE_MS = 10;
const SILENCE_RMS = 1e-4;

export interface BlendParameters {
  gain: number;
  gainDb: number;
  fadeMs: number;
  peakCeiling: number;
}

export interface ComputeBlendInput {
  before: Float32Array;
  after: Float32Array;
  take: Float32Array;
  manualGainDb?: number;
  fadeMs?: number;
}

export interface RenderReplacementInput {
  before: Float32Array;
  take: Float32Array;
  after: Float32Array;
  sampleRate: number;
  takeSampleRate?: number;
  parameters: BlendParameters;
}

export interface RenderedReplacement {
  samples: Float32Array;
  gain: number;
  fadeSamples: number;
  durationSeconds: number;
  peak: number;
}

function sumSquares(a: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * a[i]!;
  return s;
}

function peakOf(a: Float32Array): number {
  let p = 0;
  for (let i = 0; i < a.length; i++) {
    const v = Math.abs(a[i]!);
    if (v > p) p = v;
  }
  return p;
}

const clampGain = (g: number) => Math.min(MAX_GAIN, Math.max(MIN_GAIN, g));

export function computeBlendParameters(input: ComputeBlendInput): BlendParameters {
  const { before, after, take, manualGainDb } = input;
  const fadeMs = input.fadeMs !== undefined && Number.isFinite(input.fadeMs) && input.fadeMs >= 0 ? input.fadeMs : DEFAULT_FADE_MS;

  let gain = 1;
  if (manualGainDb !== undefined && Number.isFinite(manualGainDb)) {
    gain = clampGain(Math.pow(10, manualGainDb / 20));
  } else {
    const ctxCount = before.length + after.length;
    const ctxRms = ctxCount > 0 ? Math.sqrt((sumSquares(before) + sumSquares(after)) / ctxCount) : 0;
    const takeRms = take.length > 0 ? Math.sqrt(sumSquares(take) / take.length) : 0;
    if (ctxRms >= SILENCE_RMS && takeRms >= SILENCE_RMS) gain = clampGain(ctxRms / takeRms);
  }

  const takePeak = peakOf(take);
  if (takePeak * gain > PEAK_CEILING) gain = PEAK_CEILING / takePeak;

  return { gain, gainDb: 20 * Math.log10(gain), fadeMs, peakCeiling: PEAK_CEILING };
}

function resampleLinear(src: Float32Array, from: number, to: number): Float32Array {
  if (from === to || src.length === 0) return Float32Array.from(src);
  const length = Math.max(1, Math.round((src.length * to) / from));
  const out = new Float32Array(length);
  const step = (src.length - 1) / Math.max(1, length - 1);
  for (let i = 0; i < length; i++) {
    const pos = i * step;
    const i0 = Math.floor(pos);
    const i1 = Math.min(src.length - 1, i0 + 1);
    const f = pos - i0;
    out[i] = src[i0]! * (1 - f) + src[i1]! * f;
  }
  return out;
}

export function renderReplacement(input: RenderReplacementInput): RenderedReplacement {
  const { before, after, sampleRate, parameters } = input;
  const takeRate = input.takeSampleRate ?? sampleRate;
  const resampled = resampleLinear(input.take, takeRate, sampleRate);

  const ceiling = parameters.peakCeiling;
  let gain = parameters.gain;
  const rawPeak = peakOf(resampled);
  if (rawPeak * gain > ceiling) gain = ceiling / rawPeak;
  const take = new Float32Array(resampled.length);
  for (let i = 0; i < take.length; i++) take[i] = resampled[i]! * gain;

  const wanted = Math.round((parameters.fadeMs * sampleRate) / 1000);
  const f = Math.max(0, Math.min(wanted, before.length, after.length, Math.floor(take.length / 2)));

  const out = new Float32Array(before.length + take.length + after.length - 2 * f);
  out.set(before, 0);
  // Left join: fade the take in over the tail of `before`.
  const takeStart = before.length - f;
  for (let i = 0; i < f; i++) {
    const w = (i + 1) / (f + 1);
    out[takeStart + i] = before[takeStart + i]! * (1 - w) + take[i]! * w;
  }
  const bodyEnd = take.length - f;
  for (let i = f; i < bodyEnd; i++) out[takeStart + i] = take[i]!;
  // Right join: fade from the take tail into the head of `after`.
  const afterStart = takeStart + bodyEnd;
  for (let i = 0; i < f; i++) {
    const w = (i + 1) / (f + 1);
    out[afterStart + i] = take[bodyEnd + i]! * (1 - w) + after[i]! * w;
  }
  out.set(after.subarray(f), afterStart + f);

  return {
    samples: out,
    gain,
    fadeSamples: f,
    durationSeconds: out.length / sampleRate,
    peak: peakOf(out),
  };
}
