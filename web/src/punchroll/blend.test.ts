import { describe, expect, it } from 'vitest';
import { computeBlendParameters, renderReplacement } from './blend';

const SR = 48000;
const tone = (n: number, amp: number, sr = SR, f = 220) =>
  Float32Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * f * i) / sr));
const rms = (a: Float32Array) => Math.sqrt(a.reduce((s, v) => s + v * v, 0) / a.length);
const maxStep = (a: Float32Array, from = 0, to = a.length) => {
  let m = 0;
  for (let i = Math.max(1, from); i < to; i++) m = Math.max(m, Math.abs(a[i]! - a[i - 1]!));
  return m;
};

describe('computeBlendParameters', () => {
  it('matches take RMS to context RMS', () => {
    const p = computeBlendParameters({ before: tone(4800, 0.4), after: tone(4800, 0.4), take: tone(4800, 0.2) });
    expect(p.gain).toBeCloseTo(2, 2);
    expect(p.fadeMs).toBe(10);
  });
  it('bounds gain to +/-12 dB', () => {
    const loud = computeBlendParameters({ before: tone(4800, 0.9), after: tone(4800, 0.9), take: tone(4800, 0.01) });
    expect(loud.gain).toBeCloseTo(Math.pow(10, 12 / 20), 5);
    const quiet = computeBlendParameters({ before: tone(4800, 0.01), after: tone(4800, 0.01), take: tone(4800, 0.2) });
    expect(quiet.gain).toBeCloseTo(Math.pow(10, -12 / 20), 5);
  });
  it('uses unity for silence', () => {
    const z = new Float32Array(1000);
    expect(computeBlendParameters({ before: z, after: z, take: tone(1000, 0.3) }).gain).toBe(1);
    expect(computeBlendParameters({ before: tone(1000, 0.3), after: tone(1000, 0.3), take: z }).gain).toBe(1);
  });
  it('applies bounded manual override', () => {
    const base = { before: tone(1000, 0.1), after: tone(1000, 0.1), take: tone(1000, 0.1) };
    expect(computeBlendParameters({ ...base, manualGainDb: 6 }).gain).toBeCloseTo(1.995, 2);
    expect(computeBlendParameters({ ...base, manualGainDb: 40 }).gain).toBeLessThanOrEqual(4);
    expect(computeBlendParameters({ ...base, manualGainDb: -40 }).gain).toBeCloseTo(Math.pow(10, -12 / 20), 5);
  });
  it('keeps peak at or under 0.99', () => {
    const p = computeBlendParameters({ before: tone(1000, 0.9), after: tone(1000, 0.9), take: tone(1000, 0.5), manualGainDb: 12 });
    expect(0.5 * p.gain).toBeLessThanOrEqual(0.99 + 1e-6);
  });
});

describe('renderReplacement', () => {
  const before = tone(SR / 2, 0.3);
  const after = tone(SR / 2, 0.3);
  const take = tone(SR / 2, 0.3);

  it('has length before + take + after - 2*fade', () => {
    const parameters = computeBlendParameters({ before, after, take });
    const r = renderReplacement({ before, take, after, sampleRate: SR, parameters });
    expect(r.fadeSamples).toBe(480);
    expect(r.samples.length).toBe(before.length + take.length + after.length - 960);
    expect(r.durationSeconds).toBeCloseTo(r.samples.length / SR, 9);
  });
  it('is deterministic and does not mutate inputs', () => {
    const parameters = computeBlendParameters({ before, after, take });
    const copy = Float32Array.from(take);
    const a = renderReplacement({ before, take, after, sampleRate: SR, parameters });
    const b = renderReplacement({ before, take, after, sampleRate: SR, parameters });
    expect(Array.from(a.samples)).toEqual(Array.from(b.samples));
    expect(Array.from(take)).toEqual(Array.from(copy));
  });
  it('renders very short takes by capping the fade', () => {
    const short = tone(20, 0.3);
    const parameters = computeBlendParameters({ before, after, take: short });
    const r = renderReplacement({ before, take: short, after, sampleRate: SR, parameters });
    expect(r.fadeSamples).toBe(10);
    expect(r.samples.length).toBe(before.length + after.length - 20 + 20);
  });
  it('resamples take preserving duration', () => {
    const t = tone(22050, 0.3, 22050);
    const parameters = computeBlendParameters({ before, after, take: t });
    const r = renderReplacement({ before, take: t, after, sampleRate: SR, takeSampleRate: 22050, parameters });
    expect(r.samples.length).toBe(before.length + SR + after.length - 2 * r.fadeSamples);
    expect(r.durationSeconds).toBeCloseTo(2 - 0.02, 3);
  });
  it('limits peak and levels the take', () => {
    const hot = tone(SR / 2, 0.9);
    const quietCtx = tone(SR / 2, 0.05);
    const parameters = computeBlendParameters({ before: quietCtx, after: quietCtx, take: hot, manualGainDb: 12 });
    const r = renderReplacement({ before: quietCtx, take: hot, after: quietCtx, sampleRate: SR, parameters });
    expect(r.peak).toBeLessThanOrEqual(0.99 + 1e-6);
    const lv = tone(SR / 2, 0.1);
    const p2 = computeBlendParameters({ before: quietCtx, after: quietCtx, take: lv });
    const r2 = renderReplacement({ before: quietCtx, take: lv, after: quietCtx, sampleRate: SR, parameters: p2 });
    expect(rms(r2.samples.subarray(SR / 4, SR / 2))).toBeCloseTo(rms(quietCtx), 2);
  });
  it('spreads a level mismatch over the fade instead of a hard step', () => {
    const b = new Float32Array(SR / 2).fill(0.5);
    const t = new Float32Array(SR / 2).fill(-0.5);
    const a = new Float32Array(SR / 2).fill(0.5);
    const parameters = { gain: 1, gainDb: 0, fadeMs: 10, peakCeiling: 0.99 };
    const r = renderReplacement({ before: b, take: t, after: a, sampleRate: SR, parameters });
    expect(maxStep(r.samples)).toBeLessThan(1 / 400);
    expect(maxStep(r.samples)).toBeLessThan(1.0 * 0.05);
  });
  it('handles empty context', () => {
    const e = new Float32Array(0);
    const parameters = computeBlendParameters({ before: e, after: e, take });
    const r = renderReplacement({ before: e, take, after: e, sampleRate: SR, parameters });
    expect(r.fadeSamples).toBe(0);
    expect(r.samples.length).toBe(take.length);
  });
});
