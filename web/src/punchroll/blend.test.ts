import { describe, expect, it } from "vitest";
import {
  DEFAULT_FADE_MS,
  MAX_GAIN,
  MAX_GAIN_DB,
  MIN_GAIN,
  PEAK_CEILING,
  computeBlendParameters,
  renderReplacement,
} from "./blend";

/** A sine wave at `freq` Hz, `amplitude`, for `seconds` at `rate`. */
function tone(rate: number, seconds: number, freq: number, amplitude: number): Float32Array {
  const n = Math.round(seconds * rate);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amplitude * Math.sin((2 * Math.PI * freq * i) / rate);
  return out;
}

/** Root mean square of a stretch. */
function rms(samples: Float32Array, from = 0, to = samples.length): number {
  let sum = 0;
  for (let i = from; i < to; i++) sum += samples[i]! * samples[i]!;
  return Math.sqrt(sum / Math.max(1, to - from));
}

/** Largest absolute sample. */
function peak(samples: Float32Array): number {
  let p = 0;
  for (const x of samples) p = Math.max(p, Math.abs(x));
  return p;
}

/** Largest sample-to-sample step; the signature of a click. */
function maxStep(samples: Float32Array): number {
  let max = 0;
  for (let i = 1; i < samples.length; i++) max = Math.max(max, Math.abs(samples[i]! - samples[i - 1]!));
  return max;
}

describe("computeBlendParameters", () => {
  const rate = 44100;

  it("matches the take's RMS to the context RMS", () => {
    const before = tone(rate, 1, 200, 0.5);
    const after = tone(rate, 1, 200, 0.5);
    const take = tone(rate, 1, 200, 0.25); // half the level
    const params = computeBlendParameters({ before, after, take });
    // Context RMS is 0.5/sqrt(2), take RMS is 0.25/sqrt(2), so gain is 2.
    expect(params.gain).toBeCloseTo(2, 5);
    expect(params.gainDb).toBeCloseTo(20 * Math.log10(2), 5);
    expect(params.fadeMs).toBe(DEFAULT_FADE_MS);
    expect(params.peakCeiling).toBe(PEAK_CEILING);
  });

  it("weights the context RMS by the length of each side", () => {
    const before = tone(rate, 1, 200, 0.5);
    const after = tone(rate, 3, 200, 0.1); // longer and quieter
    const take = tone(rate, 1, 200, 0.25);
    const params = computeBlendParameters({ before, after, take });
    const beforeRms = 0.5 / Math.sqrt(2);
    const afterRms = 0.1 / Math.sqrt(2);
    const contextRms = Math.sqrt((beforeRms ** 2 * before.length + afterRms ** 2 * after.length) / (before.length + after.length));
    const takeRms = 0.25 / Math.sqrt(2);
    expect(params.gain).toBeCloseTo(contextRms / takeRms, 5);
  });

  it("gives unity gain when the take is silent", () => {
    const before = tone(rate, 1, 200, 0.5);
    const after = tone(rate, 1, 200, 0.5);
    const take = new Float32Array(rate); // silence
    const params = computeBlendParameters({ before, after, take });
    expect(params.gain).toBe(1);
    expect(params.gainDb).toBe(0);
  });

  it("gives unity gain when either side is silent", () => {
    const take = tone(rate, 1, 200, 0.25);
    const loud = tone(rate, 1, 200, 0.5);
    const silence = new Float32Array(rate);
    expect(computeBlendParameters({ before: silence, after: loud, take }).gain).toBe(1);
    expect(computeBlendParameters({ before: loud, after: silence, take }).gain).toBe(1);
    expect(computeBlendParameters({ before: silence, after: silence, take }).gain).toBe(1);
  });

  it("bounds the gain to +/-12 dB", () => {
    const before = tone(rate, 1, 200, 0.01); // very quiet context
    const after = tone(rate, 1, 200, 0.01);
    const take = tone(rate, 1, 200, 0.9); // very loud take
    const params = computeBlendParameters({ before, after, take });
    expect(params.gain).toBeGreaterThanOrEqual(MIN_GAIN);
    expect(params.gain).toBeLessThanOrEqual(MAX_GAIN);
    expect(params.gainDb).toBeGreaterThanOrEqual(-MAX_GAIN_DB);
    expect(params.gainDb).toBeLessThanOrEqual(MAX_GAIN_DB);

    const loud = tone(rate, 1, 200, 0.9);
    const quietTake = tone(rate, 1, 200, 0.001);
    const up = computeBlendParameters({ before: loud, after: loud, take: quietTake });
    expect(up.gain).toBeLessThanOrEqual(MAX_GAIN);
  });

  it("lets a manual gain override the derived one, still bounded", () => {
    const before = tone(rate, 1, 200, 0.5);
    const after = tone(rate, 1, 200, 0.5);
    const take = tone(rate, 1, 200, 0.25);
    const params = computeBlendParameters({ before, after, take, manualGainDb: 6 });
    expect(params.gain).toBeCloseTo(10 ** (6 / 20), 5);
    expect(params.gainDb).toBeCloseTo(6, 5);

    const wild = computeBlendParameters({ before, after, take, manualGainDb: 30 });
    expect(wild.gain).toBeLessThanOrEqual(MAX_GAIN);
    expect(wild.gainDb).toBeLessThanOrEqual(MAX_GAIN_DB);

    const down = computeBlendParameters({ before, after, take, manualGainDb: -30 });
    expect(down.gain).toBeGreaterThanOrEqual(MIN_GAIN);
  });

  it("caps the gain so the gained take peak stays under the ceiling", () => {
    const before = tone(rate, 1, 200, 0.9);
    const after = tone(rate, 1, 200, 0.9);
    const take = tone(rate, 1, 200, 0.95); // peaks near full scale
    const params = computeBlendParameters({ before, after, take });
    expect(params.gain * peak(take)).toBeLessThanOrEqual(PEAK_CEILING + 1e-9);
  });

  it("accepts a custom fade length", () => {
    const before = tone(rate, 1, 200, 0.5);
    const after = tone(rate, 1, 200, 0.5);
    const take = tone(rate, 1, 200, 0.25);
    expect(computeBlendParameters({ before, after, take, fadeMs: 25 }).fadeMs).toBe(25);
    expect(computeBlendParameters({ before, after, take }).fadeMs).toBe(DEFAULT_FADE_MS);
  });
});

describe("renderReplacement", () => {
  const rate = 44100;

  it("renders before + take + after minus the overlap, with the take gained", () => {
    const before = tone(rate, 0.5, 200, 0.5);
    const after = tone(rate, 0.5, 200, 0.5);
    const take = tone(rate, 0.5, 440, 0.25);
    const parameters = computeBlendParameters({ before, after, take });
    const result = renderReplacement({ before, take, after, sampleRate: rate, parameters });

    const fadeSamples = Math.round((DEFAULT_FADE_MS / 1000) * rate);
    const expectedLength = before.length + take.length + after.length - 2 * fadeSamples;
    expect(result.samples.length).toBe(expectedLength);
    expect(result.fadeSamples).toBe(fadeSamples);
    expect(result.durationSeconds).toBeCloseTo(expectedLength / rate, 10);
    expect(result.gain).toBe(parameters.gain);
    expect(result.peak).toBeLessThanOrEqual(1.0);

    // The body of the take (away from the joins) is the gained take. The body starts at
    // `fadeSamples` into the gained take array, because the first crossfade consumed the head.
    const bodyStart = before.length;
    const bodyEnd = before.length + take.length - 2 * fadeSamples;
    for (let i = bodyStart; i < bodyEnd; i++) {
      expect(result.samples[i]).toBeCloseTo(take[i - before.length + fadeSamples]! * parameters.gain, 5);
    }
  });

  it("leaves the before and after bodies untouched", () => {
    const before = tone(rate, 0.5, 200, 0.5);
    const after = tone(rate, 0.5, 200, 0.5);
    const take = tone(rate, 0.5, 440, 0.25);
    const parameters = computeBlendParameters({ before, after, take });
    const result = renderReplacement({ before, take, after, sampleRate: rate, parameters });
    const fadeSamples = result.fadeSamples;

    for (let i = 0; i < before.length - fadeSamples; i++) {
      expect(result.samples[i]).toBe(before[i]);
    }
    const afterStart = before.length + take.length - fadeSamples;
    for (let i = 0; i < after.length - fadeSamples; i++) {
      expect(result.samples[afterStart + i]).toBe(after[fadeSamples + i]);
    }
  });

  it("crossfades the joins with equal-power gains, spreading any step over the fade", () => {
    const rate2 = 1000; // small rate so the fade is a few samples
    const fadeMs = 10;
    const fadeSamples = Math.round((fadeMs / 1000) * rate2); // 10 samples
    // DC levels: before is 0.2, take is 0.8 (before gain), after is 0.2.
    const before = new Float32Array(100).fill(0.2);
    const after = new Float32Array(100).fill(0.2);
    const take = new Float32Array(100).fill(0.8);
    const parameters = computeBlendParameters({ before, after, take, fadeMs, manualGainDb: 0 });
    const result = renderReplacement({ before, take, after, sampleRate: rate2, parameters });
    expect(result.fadeSamples).toBe(fadeSamples);

    // At the left join, the output should transition smoothly from 0.2 to 0.8*gain.
    const leftJoin = before.length - fadeSamples;
    const gainedTake = 0.8 * parameters.gain;
    for (let k = 0; k < fadeSamples; k++) {
      const angle = (Math.PI / 2) * (k + 0.5) / fadeSamples;
      const expected = 0.2 * Math.cos(angle) + gainedTake * Math.sin(angle);
      expect(result.samples[leftJoin + k]).toBeCloseTo(expected, 5);
    }
    // No hard step: the largest step is within the fade, not a jump of ~0.6.
    expect(maxStep(result.samples)).toBeLessThan(gainedTake - 0.2);
  });

  it("caps the fade so a very short take still renders", () => {
    const before = tone(rate, 0.5, 200, 0.5);
    const after = tone(rate, 0.5, 200, 0.5);
    const take = tone(rate, 0.0005, 440, 0.25); // 22 samples at 44.1 kHz
    const parameters = computeBlendParameters({ before, after, take });
    const result = renderReplacement({ before, take, after, sampleRate: rate, parameters });
    // The fade is capped at half the take length so both fades fit.
    expect(result.fadeSamples).toBeLessThanOrEqual(Math.floor(take.length / 2));
    expect(result.samples.length).toBe(before.length + take.length + after.length - 2 * result.fadeSamples);
    expect(result.samples.length).toBeGreaterThan(0);
  });

  it("handles an empty before or after", () => {
    const take = tone(rate, 0.5, 440, 0.25);
    const after = tone(rate, 0.5, 200, 0.5);
    const before = new Float32Array(0);
    const parameters = computeBlendParameters({ before, after, take });
    const result = renderReplacement({ before, take, after, sampleRate: rate, parameters });
    // No left join to fade: the length is take + after - fadeSamples.
    expect(result.samples.length).toBe(take.length + after.length - result.fadeSamples);
    expect(result.fadeSamples).toBe(0); // before.length is 0, so the fade is capped to 0
  });

  it("resamples the take when takeSampleRate differs, preserving duration", () => {
    const before = tone(rate, 0.5, 200, 0.5);
    const after = tone(rate, 0.5, 200, 0.5);
    const takeRate = 22050; // half the rate
    const take = tone(takeRate, 0.5, 440, 0.25);
    const parameters = computeBlendParameters({ before, after, take });
    const result = renderReplacement({ before, take, after, sampleRate: rate, takeSampleRate: takeRate, parameters });

    const resampledLength = Math.round((take.length * rate) / takeRate);
    const fadeSamples = result.fadeSamples;
    const expectedLength = before.length + resampledLength + after.length - 2 * fadeSamples;
    expect(result.samples.length).toBe(expectedLength);
    expect(result.durationSeconds).toBeCloseTo(expectedLength / rate, 10);

    // The resampled take has the same duration as the original.
    expect(resampledLength).toBeCloseTo(take.length * 2, 0);
  });

  it("does not resample when takeSampleRate matches sampleRate", () => {
    const before = tone(rate, 0.5, 200, 0.5);
    const after = tone(rate, 0.5, 200, 0.5);
    const take = tone(rate, 0.5, 440, 0.25);
    const parameters = computeBlendParameters({ before, after, take });
    const a = renderReplacement({ before, take, after, sampleRate: rate, parameters });
    const b = renderReplacement({ before, take, after, sampleRate: rate, takeSampleRate: rate, parameters });
    expect(a.samples).toEqual(b.samples);
  });

  it("produces identical renders from the same parameters (preview/export parity)", () => {
    const before = tone(rate, 0.5, 200, 0.5);
    const after = tone(rate, 0.5, 200, 0.5);
    const take = tone(rate, 0.5, 440, 0.25);
    const parameters = computeBlendParameters({ before, after, take });
    const a = renderReplacement({ before, take, after, sampleRate: rate, parameters });
    const b = renderReplacement({ before, take, after, sampleRate: rate, parameters });
    expect(a.samples).toEqual(b.samples);
    expect(a.peak).toBe(b.peak);
    expect(a.durationSeconds).toBe(b.durationSeconds);
  });

  it("does not mutate its inputs", () => {
    const before = tone(rate, 0.5, 200, 0.5);
    const after = tone(rate, 0.5, 200, 0.5);
    const take = tone(rate, 0.5, 440, 0.25);
    const beforeCopy = before.slice();
    const afterCopy = after.slice();
    const takeCopy = take.slice();
    const parameters = computeBlendParameters({ before, after, take });
    renderReplacement({ before, take, after, sampleRate: rate, parameters });
    expect(before).toEqual(beforeCopy);
    expect(after).toEqual(afterCopy);
    expect(take).toEqual(takeCopy);
  });

  it("keeps the gained take peak under the ceiling", () => {
    const before = tone(rate, 0.5, 200, 0.9);
    const after = tone(rate, 0.5, 200, 0.9);
    const take = tone(rate, 0.5, 440, 0.95);
    const parameters = computeBlendParameters({ before, after, take });
    const result = renderReplacement({ before, take, after, sampleRate: rate, parameters });
    // The take's contribution (away from the crossfades) stays under the ceiling.
    const fadeSamples = result.fadeSamples;
    const bodyStart = before.length;
    const bodyEnd = before.length + take.length - 2 * fadeSamples;
    let bodyPeak = 0;
    for (let i = bodyStart; i < bodyEnd; i++) bodyPeak = Math.max(bodyPeak, Math.abs(result.samples[i]!));
    expect(bodyPeak).toBeLessThanOrEqual(PEAK_CEILING + 1e-6);
  });

  it("spreads a boundary discontinuity over the fade, not as a hard step", () => {
    const rate2 = 1000;
    const fadeMs = 20;
    const fadeSamples = Math.round((fadeMs / 1000) * rate2); // 20 samples
    // A hard step: before is 0, take is 1. Without a fade this would be a step of 1.
    const before = new Float32Array(100).fill(0);
    const after = new Float32Array(100).fill(0);
    const take = new Float32Array(100).fill(1);
    const parameters = computeBlendParameters({ before, after, take, fadeMs, manualGainDb: 0 });
    const result = renderReplacement({ before, take, after, sampleRate: rate2, parameters });
    expect(result.fadeSamples).toBe(fadeSamples);

    // The largest step anywhere is spread over the fade: no step exceeds 1/fadeSamples * something.
    // A hard cut would have a step of ~1; the crossfade spreads it.
    const step = maxStep(result.samples);
    expect(step).toBeLessThan(0.5); // a hard step would be ~1.0
  });

  it("handles zero fade", () => {
    const before = tone(rate, 0.5, 200, 0.5);
    const after = tone(rate, 0.5, 200, 0.5);
    const take = tone(rate, 0.5, 440, 0.25);
    const parameters = computeBlendParameters({ before, after, take, fadeMs: 0 });
    const result = renderReplacement({ before, take, after, sampleRate: rate, parameters });
    expect(result.fadeSamples).toBe(0);
    expect(result.samples.length).toBe(before.length + take.length + after.length);
  });
});
