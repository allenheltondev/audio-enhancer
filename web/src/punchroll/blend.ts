export const MAX_GAIN_DB = 12;
export const MIN_GAIN = Math.pow(10, -MAX_GAIN_DB / 20);
export const MAX_GAIN = Math.pow(10, MAX_GAIN_DB / 20);
export const DEFAULT_FADE_MS = 10;
export const PEAK_CEILING = 0.99;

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

function clampGain(g: number): number {
  return Math.min(MAX_GAIN, Math.max(MIN_GAIN, g));
}

export function computeBlendParameters(input: ComputeBlendInput): BlendParameters {
  const { before, after, take, manualGainDb } = input;
  const fadeMs = Number.isFinite(input.fadeMs) && (input.fadeMs as number) >= 0 ? (input.fadeMs as number) : DEFAULT_FADE_MS;

  let gain = 1;
  if (typeof manualGainDb === 'number' && Number.isFinite(manualGainDb)) {
    gain = clampGain(Math.pow(10, manualGainDb / 20));
  } else {
    const ctxCount = before.length + after.length;
    const takeCount = take.length;
    const ctxEnergy = sumSquares(before) + sumSquares(after);
    const takeEnergy = sumSquares(take);
    if (ctxCount > 0 && takeCount > 0 && ctxEnergy > 0 && takeEnergy > 0) {
      const ctxRms = Math.sqrt(ctxEnergy / ctxCount);
      const takeRms = Math.sqrt(takeEnergy / takeCount);
      gain = clampGain(ctxRms / takeRms);
    }
  }

  // Never let the gained take exceed the peak ceiling.
  const takePeak = peakOf(take);
  if (takePeak * gain > PEAK_CEILING) gain = PEAK_CEILING / takePeak;

  return { gain, gainDb: 20 * Math.log10(gain), fadeMs, peakCeiling: PEAK_CEILING };
}

function resampleLinear(src: Float32Array, from: number, to: number): Float32Array {
  if (from === to || src.length === 0) return Float32Array.from(src);
  const outLen = Math.max(1, Math.round((src.length * to) / from));
  const out = new Float32Array(outLen);
  const ratio = from / to;
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const i0 = Math.min(Math.floor(pos), src.length - 1);
    const i1 = Math.min(i0 + 1, src.length - 1);
    const frac = pos - i0;
    out[i] = src[i0]! * (1 - frac) + src[i1]! * frac;
  }
  return out;
}

export function renderReplacement(input: RenderReplacementInput): RenderedReplacement {
  const { before, after, sampleRate, parameters } = input;
  const takeRate = input.takeSampleRate ?? sampleRate;
  const resampled = resampleLinear(input.take, takeRate, sampleRate);

  const ceiling = parameters.peakCeiling ?? PEAK_CEILING;
  let gain = parameters.gain;
  const rawPeak = peakOf(resampled);
  if (rawPeak * gain > ceiling) gain = ceiling / rawPeak;
  const take = new Float32Array(resampled.length);
  for (let i = 0; i < take.length; i++) take[i] = resampled[i]! * gain;

  const wanted = Math.round((parameters.fadeMs / 1000) * sampleRate);
  const fadeSamples = Math.max(
    0,
    Math.min(wanted, Math.floor(take.length / 2), before.length, after.length),
  );

  const total = before.length + take.length + after.length - 2 * fadeSamples;
  const out = new Float32Array(Math.max(0, total));
  out.set(before, 0);

  // Join 1: crossfade before's tail with take's head.
  const start = before.length - fadeSamples;
  for (let i = 0; i < fadeSamples; i++) {
    const w = (i + 1) / (fadeSamples + 1);
    out[start + i] = before[start + i]! * (1 - w) + take[i]! * w;
  }
  const bodyEnd = fadeSamples + (take.length - 2 * fadeSamples);
  for (let i = fadeSamples; i < bodyEnd; i++) out[start + i] = take[i]!;

  // Join 2: crossfade take's tail with after's head.
  const join2 = start + bodyEnd;
  for (let i = 0; i < fadeSamples; i++) {
    const w = (i + 1) / (fadeSamples + 1);
    out[join2 + i] = take[bodyEnd + i]! * (1 - w) + after[i]! * w;
  }
  out.set(after.subarray(fadeSamples), join2 + fadeSamples);

  return {
    samples: out,
    gain,
    fadeSamples,
    durationSeconds: out.length / sampleRate,
    peak: peakOf(out),
  };
}
