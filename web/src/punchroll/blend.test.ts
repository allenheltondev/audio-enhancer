import { describe, expect, it } from "vitest";
import { computeBlendParameters, renderReplacement } from "./blend";

const SR = 8000;
function tone(n: number, amp: number, freq = 200, sr = SR): Float32Array {
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = amp * Math.sin((2 * Math.PI * freq * i) / sr);
  return x;
}
const rms = (x: Float32Array) => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / x.length);

describe("computeBlendParameters", () => {
  it("matches take RMS to context", () => {
    const p = computeBlendParameters({ before: tone(800, 0.4), after: tone(800, 0.4), take: tone(800, 0.2) });
    expect(p.gain).toBeCloseTo(2, 1);
    expect(p.fadeMs).toBe(10);
  });
  it("bounds gain to +/-12 dB", () => {
    expect(computeBlendParameters({ before: tone(800, 0.5), after: tone(800, 0.5), take: tone(800, 0.01) }).gain).toBeCloseTo(4, 2);
    expect(computeBlendParameters({ before: tone(800, 0.01), after: tone(800, 0.01), take: tone(800, 0.5) }).gain).toBeCloseTo(0.25, 2);
  });
  it("is unity for silence on either side", () => {
    const z = new Float32Array(800);
    expect(computeBlendParameters({ before: z, after: z, take: tone(800, 0.2) }).gain).toBe(1);
    expect(computeBlendParameters({ before: tone(800, 0.2), after: tone(800, 0.2), take: z }).gain).toBe(1);
  });
  it("honours manual override, bounded", () => {
    const base = { before: tone(800, 0.1), after: tone(800, 0.1), take: tone(800, 0.1) };
    expect(computeBlendParameters({ ...base, manualGainDb: 6 }).gain).toBeCloseTo(1.995, 2);
    expect(computeBlendParameters({ ...base, manualGainDb: 40 }).gain).toBeLessThanOrEqual(4);
    expect(computeBlendParameters({ ...base, manualGainDb: -40 }).gain).toBeCloseTo(0.25, 2);
  });
  it("keeps take peak under 0.99", () => {
    const p = computeBlendParameters({ before: tone(800, 0.9), after: tone(800, 0.9), take: tone(800, 0.5), manualGainDb: 12 });
    expect(0.5 * p.gain).toBeLessThanOrEqual(0.99 + 1e-9);
  });
});

describe("renderReplacement", () => {
  const before = tone(4000, 0.3);
  const after = tone(4000, 0.3);
  it("has length before + take + after - 2*fade", () => {
    const take = tone(2000, 0.3);
    const parameters = computeBlendParameters({ before, after, take });
    const r = renderReplacement({ before, take, after, sampleRate: SR, parameters });
    expect(r.fadeSamples).toBe(80);
    expect(r.samples.length).toBe(4000 + 2000 + 4000 - 160);
    expect(r.durationSeconds).toBeCloseTo(r.samples.length / SR, 9);
  });
  it("resamples take preserving duration", () => {
    const take = tone(4410, 0.3, 200, 44100);
    const parameters = computeBlendParameters({ before, after, take });
    const r = renderReplacement({ before, take, after, sampleRate: SR, takeSampleRate: 44100, parameters });
    expect(r.samples.length).toBe(4000 + 800 + 4000 - 2 * r.fadeSamples);
  });
  it("renders very short takes with capped fade", () => {
    const take = tone(10, 0.3);
    const parameters = computeBlendParameters({ before, after, take });
    const r = renderReplacement({ before, take, after, sampleRate: SR, parameters });
    expect(r.fadeSamples).toBe(5);
    expect(r.samples.length).toBe(8000);
  });
  it("is deterministic and does not mutate inputs", () => {
    const take = tone(2000, 0.2);
    const copies = [Float32Array.from(before), Float32Array.from(take), Float32Array.from(after)];
    const parameters = computeBlendParameters({ before, after, take });
    const a = renderReplacement({ before, take, after, sampleRate: SR, parameters });
    const b = renderReplacement({ before, take, after, sampleRate: SR, parameters });
    expect(Array.from(a.samples)).toEqual(Array.from(b.samples));
    expect(Array.from(before)).toEqual(Array.from(copies[0]!));
    expect(Array.from(take)).toEqual(Array.from(copies[1]!));
    expect(Array.from(after)).toEqual(Array.from(copies[2]!));
  });
  it("keeps peak under ceiling", () => {
    const take = tone(2000, 0.9);
    const parameters = { gain: 4, gainDb: 12, fadeMs: 10, peakCeiling: 0.99 };
    const r = renderReplacement({ before, take, after, sampleRate: SR, parameters });
    expect(r.peak).toBeLessThanOrEqual(0.99 + 1e-6);
  });
  it("spreads a DC-offset boundary step over the fade", () => {
    const b = new Float32Array(2000).fill(0.5);
    const a = new Float32Array(2000).fill(0.5);
    const t = new Float32Array(2000).fill(-0.5);
    const parameters = { gain: 1, gainDb: 0, fadeMs: 10, peakCeiling: 0.99 };
    const r = renderReplacement({ before: b, take: t, after: a, sampleRate: SR, parameters });
    let maxStep = 0;
    for (let i = 1; i < r.samples.length; i++) maxStep = Math.max(maxStep, Math.abs((r.samples[i] ?? 0) - (r.samples[i - 1] ?? 0)));
    expect(maxStep).toBeLessThan(1 / r.fadeSamples * 1.1);
    expect(maxStep).toBeLessThan(0.1);
  });
  it("applies gain so rms matches context", () => {
    const take = tone(2000, 0.1);
    const parameters = computeBlendParameters({ before, after, take });
    const r = renderReplacement({ before, take, after, sampleRate: SR, parameters });
    expect(rms(r.samples.subarray(4000, 5800))).toBeCloseTo(rms(before), 1);
  });
});
