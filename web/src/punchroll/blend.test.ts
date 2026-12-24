import { describe, expect, it } from "vitest";
import { computeBlendParameters, renderReplacement } from "./blend";

const SR = 48000;
const tone = (n: number, amp: number, freq = 220, sr = SR) =>
  Float32Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * freq * i) / sr));
const rms = (a: Float32Array) => Math.sqrt(a.reduce((s, v) => s + v * v, 0) / a.length);
const maxStep = (a: Float32Array, from = 0, to = a.length) => {
  let m = 0;
  for (let i = Math.max(1, from); i < to; i++) m = Math.max(m, Math.abs(a[i]! - a[i - 1]!));
  return m;
};

describe("computeBlendParameters", () => {
  it("matches take RMS to context RMS", () => {
    const before = tone(4800, 0.4), after = tone(4800, 0.4), take = tone(4800, 0.2);
    const p = computeBlendParameters({ before, after, take });
    expect(p.gain).toBeCloseTo(2, 2);
    expect(p.gainDb).toBeCloseTo(6.02, 1);
    expect(p.fadeMs).toBe(10);
  });
  it("bounds gain to +/-12 dB", () => {
    const loud = tone(4800, 0.5), quiet = tone(4800, 0.01);
    expect(computeBlendParameters({ before: loud, after: loud, take: quiet }).gain).toBeCloseTo(3.981, 3);
    const q = computeBlendParameters({ before: quiet, after: quiet, take: tone(4800, 0.9) });
    expect(q.gain).toBeCloseTo(0.2512, 3);
  });
  it("uses unity gain when either side is silent", () => {
    const z = new Float32Array(4800);
    expect(computeBlendParameters({ before: z, after: z, take: tone(100, 0.3) }).gain).toBe(1);
    expect(computeBlendParameters({ before: tone(100, 0.3), after: tone(100, 0.3), take: z }).gain).toBe(1);
  });
  it("applies a bounded manual override", () => {
    const t = tone(4800, 0.1);
    expect(computeBlendParameters({ before: t, after: t, take: t, manualGainDb: 6 }).gain).toBeCloseTo(1.995, 2);
    expect(computeBlendParameters({ before: t, after: t, take: t, manualGainDb: 40 }).gain).toBeCloseTo(3.981, 3);
    expect(computeBlendParameters({ before: t, after: t, take: t, manualGainDb: -40 }).gain).toBeCloseTo(0.2512, 3);
  });
  it("keeps the boosted peak at or under 0.99", () => {
    const p = computeBlendParameters({ before: tone(4800, 0.8), after: tone(4800, 0.8), take: tone(4800, 0.5), manualGainDb: 12 });
    expect(p.gain * 0.5).toBeLessThanOrEqual(0.99 + 1e-6);
  });
});

describe("renderReplacement", () => {
  it("has length before + take + after - 2*fade and does not mutate inputs", () => {
    const before = tone(4800, 0.3), take = tone(9600, 0.3), after = tone(4800, 0.3);
    const copies = [before, take, after].map((a) => Float32Array.from(a));
    const parameters = computeBlendParameters({ before, after, take });
    const r = renderReplacement({ before, take, after, sampleRate: SR, parameters });
    expect(r.fadeSamples).toBe(480);
    expect(r.samples.length).toBe(4800 + 9600 + 4800 - 960);
    expect(r.durationSeconds).toBeCloseTo(r.samples.length / SR, 9);
    [before, take, after].forEach((a, i) => expect(Array.from(a)).toEqual(Array.from(copies[i]!)));
  });
  it("is deterministic for the same parameters", () => {
    const before = tone(4800, 0.3), take = tone(4800, 0.2), after = tone(4800, 0.3);
    const parameters = computeBlendParameters({ before, after, take });
    const a = renderReplacement({ before, take, after, sampleRate: SR, parameters });
    const b = renderReplacement({ before, take, after, sampleRate: SR, parameters });
    expect(Array.from(a.samples)).toEqual(Array.from(b.samples));
  });
  it("spreads a level mismatch over the fade instead of a hard step", () => {
    const before = new Float32Array(4800).fill(0.5), after = new Float32Array(4800).fill(0.5), take = new Float32Array(4800).fill(-0.5);
    const parameters = { gain: 1, gainDb: 0, fadeMs: 10, peakCeiling: 0.99 };
    const r = renderReplacement({ before, take, after, sampleRate: SR, parameters });
    expect(maxStep(r.samples)).toBeLessThan(1 / 480 + 1e-3);
    // a hard splice would step by 1.0
    expect(maxStep(r.samples)).toBeLessThan(0.01);
  });
  it("renders very short takes with a capped fade", () => {
    const before = tone(4800, 0.3), after = tone(4800, 0.3), take = tone(100, 0.3);
    const parameters = computeBlendParameters({ before, after, take });
    const r = renderReplacement({ before, take, after, sampleRate: SR, parameters });
    expect(r.fadeSamples).toBe(50);
    expect(r.samples.length).toBe(9600 + 100 - 100);
    const empty = renderReplacement({ before, take: new Float32Array(0), after, sampleRate: SR, parameters });
    expect(empty.fadeSamples).toBe(0);
    expect(empty.samples.length).toBe(9600);
  });
  it("resamples the take preserving duration", () => {
    const before = tone(4800, 0.3), after = tone(4800, 0.3), take = tone(4410, 0.3, 220, 44100);
    const parameters = computeBlendParameters({ before, after, take });
    const r = renderReplacement({ before, take, after, sampleRate: SR, takeSampleRate: 44100, parameters });
    expect(r.samples.length).toBe(4800 + 4800 + 4800 - 960);
    expect(r.durationSeconds).toBeCloseTo((14400 - 960) / SR, 6);
  });
  it("keeps peaks under the ceiling and matches level", () => {
    const before = tone(9600, 0.2), after = tone(9600, 0.2), take = tone(9600, 0.9);
    const parameters = computeBlendParameters({ before, after, take, manualGainDb: 12 });
    const r = renderReplacement({ before, take, after, sampleRate: SR, parameters });
    expect(r.peak).toBeLessThanOrEqual(0.99 + 1e-6);
    const auto = computeBlendParameters({ before, after, take: tone(9600, 0.1) });
    const r2 = renderReplacement({ before, take: tone(9600, 0.1), after, sampleRate: SR, parameters: auto });
    expect(rms(r2.samples.subarray(2000, 7000))).toBeGreaterThan(0);
    expect(r2.gain).toBeCloseTo(2, 2);
  });
  it("renders silence around a take", () => {
    const z = new Float32Array(2400), take = tone(2400, 0.3);
    const parameters = computeBlendParameters({ before: z, after: z, take });
    const r = renderReplacement({ before: z, take, after: z, sampleRate: SR, parameters });
    expect(r.gain).toBe(1);
    expect(r.peak).toBeCloseTo(0.3, 1);
  });
});
