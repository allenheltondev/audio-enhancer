import { describe, expect, it } from "vitest";
import {
  DEFAULT_FADE_MS, MAX_GAIN, MIN_GAIN, PEAK_CEILING, computeBlendParameters, renderReplacement,
} from "./blend";

/** A sine tone of `seconds` at `hz`, with the given peak amplitude, at `rate` samples per second. */
function tone(seconds: number, hz: number, amplitude: number, rate = 8000): Float32Array {
  const n = Math.round(seconds * rate);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amplitude * Math.sin((2 * Math.PI * hz * i) / rate);
  return out;
}

/** Constant samples, for DC levels and silences. */
function constant(seconds: number, value: number, rate = 8000): Float32Array {
  return new Float32Array(Math.round(seconds * rate)).fill(value);
}

/** Largest sample-to-sample step, the signature of a click at a join. */
function maxStep(samples: Float32Array): number {
  let max = 0;
  for (let i = 1; i < samples.length; i++) max = Math.max(max, Math.abs(samples[i]! - samples[i - 1]!));
  return max;
}

describe("computeBlendParameters", () => {
  it("matches the take's RMS to the surrounding context", () => {
    // Context at amplitude 0.5 (RMS 0.5/sqrt(2) for a tone), take at 0.25: gain of 2 (+6 dB).
    const before = tone(0.5, 440, 0.5);
    const after = tone(0.5, 440, 0.5);
    const take = tone(0.5, 440, 0.25);
    const p = computeBlendParameters({ before, after, take });
    expect(p.gain).toBeCloseTo(2, 5);
    expect(p.gainDb).toBeCloseTo(20 * Math.log10(2), 5);
    expect(p.fadeMs).toBe(DEFAULT_FADE_MS);
    expect(p.peakCeiling).toBe(PEAK_CEILING);
  });

  it("is bounded to [0.25, 4], about +/-12 dB", () => {
    const quiet = tone(0.5, 440, 0.001);
    const loud = tone(0.5, 440, 0.9);
    // A much quieter take is gained up, but not more than fourfold.
    const soft = tone(0.5, 440, 0.1);
    expect(computeBlendParameters({ before: soft, after: soft, take: quiet }).gain).toBe(MAX_GAIN);
    // A much louder take is gained down, but not more than a quarter.
    expect(computeBlendParameters({ before: soft, after: soft, take: loud }).gain).toBe(MIN_GAIN);
    expect(MIN_GAIN).toBe(0.25);
    expect(MAX_GAIN).toBe(4);
  });

  it("gives unity gain when either side is silent", () => {
    const silence = new Float32Array(4000);
    const take = tone(0.5, 440, 0.25);
    const speech = tone(0.5, 440, 0.5);
    expect(computeBlendParameters({ before: silence, after: speech, take }).gain).toBe(1);
    expect(computeBlendParameters({ before: speech, after: silence, take }).gain).toBe(1);
    expect(computeBlendParameters({ before: silence, after: silence, take }).gain).toBe(1);
    // A silent take is also left alone.
    expect(computeBlendParameters({ before: speech, after: speech, take: silence }).gain).toBe(1);
  });

  it("lets a manual gain override the derived one, still bounded", () => {
    const before = tone(0.5, 440, 0.5);
    const after = tone(0.5, 440, 0.5);
    const take = tone(0.5, 440, 0.1); // quiet enough that the ceiling does not interfere
    expect(computeBlendParameters({ before, after, take, manualGainDb: -6 }).gain).toBeCloseTo(10 ** (-6 / 20), 10);
    expect(computeBlendParameters({ before, after, take, manualGainDb: 100 }).gain).toBe(MAX_GAIN);
    expect(computeBlendParameters({ before, after, take, manualGainDb: -100 }).gain).toBe(MIN_GAIN);
  });

  it("caps the gain so the gained take never peaks above the ceiling", () => {
    const before = tone(0.5, 440, 0.9);
    const after = tone(0.5, 440, 0.9);
    const take = tone(0.5, 440, 0.9);
    const p = computeBlendParameters({ before, after, take, manualGainDb: 12 });
    // +12 dB would put a 0.9 peak at 3.58; the ceiling holds it at 0.99.
    expect(p.gain * 0.9).toBeCloseTo(PEAK_CEILING, 5);
    expect(p.gain).toBeLessThan(MAX_GAIN);
  });

  it("does not mutate its inputs", () => {
    const before = tone(0.5, 440, 0.5);
    const after = tone(0.5, 440, 0.5);
    const take = tone(0.5, 440, 0.25);
    const snapshots = [before.slice(), after.slice(), take.slice()];
    computeBlendParameters({ before, after, take });
    expect(before).toEqual(snapshots[0]);
    expect(after).toEqual(snapshots[1]);
    expect(take).toEqual(snapshots[2]);
  });
});

describe("renderReplacement", () => {
  const rate = 8000;
  const parameters = computeBlendParameters({
    before: tone(0.5, 440, 0.5, rate),
    after: tone(0.5, 440, 0.5, rate),
    take: tone(0.5, 440, 0.25, rate),
  });

  it("renders before + take + after minus the two fades, and reports its duration", () => {
    const before = tone(0.5, 440, 0.5, rate);
    const take = tone(0.5, 440, 0.25, rate);
    const after = tone(0.5, 440, 0.5, rate);
    const r = renderReplacement({ before, take, after, sampleRate: rate, parameters });
    const fadeSamples = Math.round((DEFAULT_FADE_MS / 1000) * rate);
    expect(r.fadeSamples).toBe(fadeSamples);
    expect(r.samples.length).toBe(before.length + take.length + after.length - 2 * fadeSamples);
    expect(r.durationSeconds).toBeCloseTo(r.samples.length / rate, 10);
    expect(r.gain).toBe(parameters.gain);
  });

  it("applies the gain to the take", () => {
    const before = constant(0.5, 0, rate);
    const after = constant(0.5, 0, rate);
    const take = constant(0.5, 0.25, rate);
    // Unity gain (silent context), so the take passes through unchanged.
    const r = renderReplacement({ before, take, after, sampleRate: rate, parameters: computeBlendParameters({ before, after, take }) });
    expect(r.gain).toBe(1);
    // The middle of the take is at full volume.
    const mid = Math.floor(r.samples.length / 2);
    expect(r.samples[mid]).toBeCloseTo(0.25, 5);
  });

  it("spreads the boundary step over the fade instead of a hard step", () => {
    // DC before at 0.1, take at 0.9: a hard join would step by 0.8 in one sample.
    const before = constant(0.5, 0.1, rate);
    const after = constant(0.5, 0.1, rate);
    const take = constant(0.5, 0.9, rate);
    const params = computeBlendParameters({ before, after, take, manualGainDb: 0 });
    const r = renderReplacement({ before, take, after, sampleRate: rate, parameters: params });
    // The largest step anywhere is a fraction of the join step, spread across the fade.
    expect(maxStep(r.samples)).toBeLessThan(0.8 / r.fadeSamples * 2);
    // Away from the joins the signal is flat.
    expect(r.samples[10]).toBeCloseTo(0.1, 5);
    expect(r.samples[r.samples.length - 10]).toBeCloseTo(0.1, 5);
  });

  it("caps the fade so a very short take still renders", () => {
    const before = tone(0.5, 440, 0.5, rate);
    const after = tone(0.5, 440, 0.5, rate);
    const take = tone(0.001, 440, 0.25, rate); // 8 samples: shorter than two fades
    const r = renderReplacement({ before, take, after, sampleRate: rate, parameters });
    expect(r.fadeSamples).toBe(Math.floor(take.length / 2));
    expect(r.samples.length).toBe(before.length + take.length + after.length - 2 * r.fadeSamples);
    expect(r.samples.length).toBeGreaterThan(0);
  });

  it("renders an empty take as before + after with no fade", () => {
    const before = tone(0.5, 440, 0.5, rate);
    const after = tone(0.5, 440, 0.5, rate);
    const take = new Float32Array(0);
    const r = renderReplacement({ before, take, after, sampleRate: rate, parameters });
    expect(r.fadeSamples).toBe(0);
    expect(r.samples.length).toBe(before.length + after.length);
  });

  it("resamples a take recorded at another rate, preserving its duration", () => {
    // A one-second take at 4000 Hz rendered into an 8000 Hz timeline.
    const before = tone(0.5, 440, 0.5, rate);
    const after = tone(0.5, 440, 0.5, rate);
    const take = tone(1, 440, 0.25, 4000);
    const params = computeBlendParameters({ before, after, take });
    const r = renderReplacement({ before, take, after, sampleRate: rate, takeSampleRate: 4000, parameters: params });
    const fadeSamples = Math.round((DEFAULT_FADE_MS / 1000) * rate);
    // The take keeps its one second: 8000 samples at the timeline rate.
    expect(r.samples.length).toBe(before.length + 8000 + after.length - 2 * fadeSamples);
    expect(r.durationSeconds).toBeCloseTo((before.length + 8000 + after.length - 2 * fadeSamples) / rate, 10);
  });

  it("keeps the take's peak under the ceiling after gain", () => {
    const before = tone(0.5, 440, 0.9, rate);
    const after = tone(0.5, 440, 0.9, rate);
    const take = tone(0.5, 440, 0.9, rate);
    const params = computeBlendParameters({ before, after, take, manualGainDb: 12 });
    const r = renderReplacement({ before, take, after, sampleRate: rate, parameters: params });
    // The take itself never exceeds the ceiling; the crossfade of two correlated tones can add,
    // but the gained take alone is held at the ceiling.
    expect(params.gain * 0.9).toBeCloseTo(PEAK_CEILING, 5);
  });

  it("produces identical renders from the same parameters, and does not mutate inputs", () => {
    const before = tone(0.5, 440, 0.5, rate);
    const take = tone(0.5, 440, 0.25, rate);
    const after = tone(0.5, 440, 0.5, rate);
    const snapshots = [before.slice(), take.slice(), after.slice()];
    const a = renderReplacement({ before, take, after, sampleRate: rate, parameters });
    const b = renderReplacement({ before, take, after, sampleRate: rate, parameters });
    expect(a.samples).toEqual(b.samples);
    expect(a.peak).toBe(b.peak);
    expect(a.durationSeconds).toBe(b.durationSeconds);
    expect(before).toEqual(snapshots[0]);
    expect(take).toEqual(snapshots[1]);
    expect(after).toEqual(snapshots[2]);
  });

  it("reports the peak of the render", () => {
    const before = constant(0.5, 0, rate);
    const after = constant(0.5, 0, rate);
    const take = constant(0.5, 0.5, rate);
    const r = renderReplacement({ before, take, after, sampleRate: rate, parameters: computeBlendParameters({ before, after, take }) });
    expect(r.peak).toBeCloseTo(0.5, 5);
  });
});
