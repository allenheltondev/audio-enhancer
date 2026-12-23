// About +/-12 dB, expressed as the linear range [0.25, 4].
export const MIN_GAIN = 0.25;
export const MAX_GAIN = 4;
export const PEAK_CEILING = 0.99;
export const DEFAULT_FADE_MS = 10;
const SILENCE_RMS = 1e-5;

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

function peakOf(x: Float32Array): number {
  let p = 0;
  for (let i = 0; i < x.length; i++) p = Math.max(p, Math.abs(x[i] ?? 0));
  return p;
}

function sumSquares(x: Float32Array): number {
  let s = 0;
  for (let i = 0; i < x.length; i++) s += (x[i] ?? 0) ** 2;
  return s;
}

function clampGain(g: number): number {
  return Math.min(MAX_GAIN, Math.max(MIN_GAIN, g));
}

export function computeBlendParameters(input: ComputeBlendInput): BlendParameters {
  const { before, after, take, manualGainDb } = input;
  const fadeMs = input.fadeMs !== undefined && Number.isFinite(input.fadeMs) && input.fadeMs >= 0
    ? input.fadeMs
    : DEFAULT_FADE_MS;

  let gain = 1;
  if (manualGainDb !== undefined && Number.isFinite(manualGainDb)) {
    gain = clampGain(Math.pow(10, manualGainDb / 20));
  } else {
    const ctxCount = before.length + after.length;
    const ctxRms = ctxCount ? Math.sqrt((sumSquares(before) + sumSquares(after)) / ctxCount) : 0;
    const takeRms = take.length ? Math.sqrt(sumSquares(take) / take.length) : 0;
    if (ctxRms > SILENCE_RMS && takeRms > SILENCE_RMS) gain = clampGain(ctxRms / takeRms);
  }

  const peak = peakOf(take);
  if (peak * gain > PEAK_CEILING) gain = PEAK_CEILING / peak;

  return { gain, gainDb: 20 * Math.log10(gain), fadeMs, peakCeiling: PEAK_CEILING };
}

function resample(x: Float32Array, from: number, to: number): Float32Array {
  if (from === to || x.length === 0) return Float32Array.from(x);
  const n = Math.max(1, Math.round((x.length * to) / from));
  const out = new Float32Array(n);
  const step = x.length > 1 && n > 1 ? (x.length - 1) / (n - 1) : 0;
  for (let i = 0; i < n; i++) {
    const pos = i * step;
    const i0 = Math.floor(pos);
    const i1 = Math.min(i0 + 1, x.length - 1);
    const f = pos - i0;
    out[i] = (x[i0] ?? 0) * (1 - f) + (x[i1] ?? 0) * f;
  }
  return out;
}

export function renderReplacement(input: RenderReplacementInput): RenderedReplacement {
  const { before, after, sampleRate, parameters } = input;
  const takeRate = input.takeSampleRate ?? sampleRate;
  const take = resample(input.take, takeRate, sampleRate);

  let gain = parameters.gain;
  const ceiling = parameters.peakCeiling;
  const takePeak = peakOf(take);
  if (takePeak * gain > ceiling) gain = ceiling / takePeak;
  for (let i = 0; i < take.length; i++) take[i] = (take[i] ?? 0) * gain;

  const wanted = Math.round((parameters.fadeMs / 1000) * sampleRate);
  const fade = Math.max(0, Math.min(wanted, before.length, after.length, Math.floor(take.length / 2)));

  const total = before.length + take.length + after.length - 2 * fade;
  const out = new Float32Array(total);
  out.set(before, 0);

  const takeStart = before.length - fade;
  for (let i = 0; i < take.length; i++) {
    const idx = takeStart + i;
    if (i < fade) {
      const w = (i + 1) / (fade + 1);
      out[idx] = (out[idx] ?? 0) * (1 - w) + (take[i] ?? 0) * w;
    } else {
      out[idx] = take[i] ?? 0;
    }
  }

  const afterStart = takeStart + take.length - fade;
  for (let i = 0; i < after.length; i++) {
    const idx = afterStart + i;
    if (i < fade) {
      const w = (i + 1) / (fade + 1);
      out[idx] = (out[idx] ?? 0) * (1 - w) + (after[i] ?? 0) * w;
    } else {
      out[idx] = after[i] ?? 0;
    }
  }

  return {
    samples: out,
    gain,
    fadeSamples: fade,
    durationSeconds: total / sampleRate,
    peak: peakOf(out),
  };
}
