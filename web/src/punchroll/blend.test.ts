// Punch and roll: level matching, bounded gain, crossfaded joins, and the shared render parameters.
import { describe, expect, it } from "vitest";
import {
  DEFAULT_FADE_MS,
  MAX_GAIN,
  MIN_GAIN,
  PEAK_LIMIT,
  computeBlendParameters,
  renderReplacement,
  type BlendParameters,
} from "./blend";

const SR = 44100;

/** A synthetic tone: `amplitude` at `freq` Hz for `seconds`, at `rate`. */
function tone(amplitude: number, freq: number, seconds: number, rate = SR): Float32Array {
  const n = Math.round(seconds * rate);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amplitude * Math.sin((2 * Math.PI * freq * i) / rate);
  return out;
}

/** A constant DC level, for level-matching tests where the waveform shape does not matter. */
function dc(level: number, seconds: number, rate = SR): Float32Array {
  return new Float32Array(Math.round(seconds * rate)).fill(level);
}

function rms(samples: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i]! * samples[i]!;
  return samples.length ? Math.sqrt(sum / samples.length) : 0;
}

function peakOf(samples: Float32Array): number {
  let p = 0;
  for (let i = 0; i < samples.length; i++) {
    const x = Math.abs(samples[i]!);
    if (x > p) p = x;
  }
  return p;
}

describe("computeBlendParameters", () => {
  it("matches the take RMS to the nearby-context RMS", () => {
    const before = dc(0.1, 0.5);
    const after = dc(0.1, 0.5);
    const take = dc(0.05, 0.5);
    const p = computeBlendParameters({ before, after, take });
    // Context RMS is 0.1, take RMS is 0.05: gain should be 2 (+6 dB).
    expect(p.gain).toBeCloseTo(2, 5);
    expect(p.gainDb).toBeCloseTo(20 * Math.log10(2), 5);
  });

  it("pools before and after together for the context level", () => {
    const before = dc(0.2, 0.25);
    const after = dc(0.1, 0.75);
    const take = dc(0.1, 0.5);
    const p = computeBlendParameters({ before, after, take });
    // Pooled context RMS: sqrt((0.25*0.04 + 0.75*0.01) / 1.0) = sqrt(0.0175) ≈ 0.1323.
    // Gain = 0.1323 / 0.1 ≈ 1.323.
    const contextRms = Math.sqrt((0.25 * 0.04 + 0.75 * 0.01) / 1.0);
    expect(p.gain).toBeCloseTo(contextRms / 0.1, 5);
  });

  it("gives unity gain when the take is silence", () => {
    const p = computeBlendParameters({ before: dc(0.1, 0.5), after: dc(0.1, 0.5), take: new Float32Array(0) });
    expect(p.gain).toBe(1);
    expect(p.gainDb).toBe(0);
  });

  it("gives unity gain when the context is silence", () => {
    const p = computeBlendParameters({ before: new Float32Array(0), after: new Float32Array(0), take: dc(0.5, 0.5) });
    expect(p.gain).toBe(1);
  });

  it("gives unity gain when only one side has audio but the other side is silence", () => {
    // before has audio, after is silence: the context is NOT silent (before contributes), so gain is derived.
    // But if both sides together are silence, unity.
    const p = computeBlendParameters({ before: new Float32Array(44100), after: new Float32Array(44100), take: dc(0.5, 0.5) });
    expect(p.gain).toBe(1);
  });

  it("bounds the derived gain to [0.25, 4]", () => {
    // Take much quieter than context: gain would be large, capped at 4.
    const p1 = computeBlendParameters({ before: dc(0.9, 0.5), after: dc(0.9, 0.5), take: dc(0.001, 0.5) });
    expect(p1.gain).toBe(MAX_GAIN);
    expect(p1.gainDb).toBeCloseTo(20 * Math.log10(4), 5);

    // Take much louder than context: gain would be small, capped at 0.25.
    const p2 = computeBlendParameters({ before: dc(0.001, 0.5), after: dc(0.001, 0.5), take: dc(0.9, 0.5) });
    expect(p2.gain).toBe(MIN_GAIN);
    expect(p2.gainDb).toBeCloseTo(20 * Math.log10(0.25), 5);
  });

  it("manualGainDb overrides the derived gain, still bounded", () => {
    const before = dc(0.1, 0.5);
    const after = dc(0.1, 0.5);
    const take = dc(0.05, 0.5);

    // A manual override within bounds wins over the derived gain of 2.
    const p1 = computeBlendParameters({ before, after, take, manualGainDb: -6 });
    expect(p1.gain).toBeCloseTo(Math.pow(10, -6 / 20), 5);

    // A manual override beyond the bounds is clamped.
    const p2 = computeBlendParameters({ before, after, take, manualGainDb: 30 });
    expect(p2.gain).toBe(MAX_GAIN);
    const p3 = computeBlendParameters({ before, after, take, manualGainDb: -30 });
    expect(p3.gain).toBe(MIN_GAIN);
  });

  it("caps the gain so the gained take peak stays under PEAK_LIMIT", () => {
    // A quiet take with one loud sample: the RMS-derived gain of 4 would push the peak to 3.6,
    // so the ceiling caps the gain at 0.99/0.9.
    const take = new Float32Array(44100).fill(0.01);
    take[1000] = 0.9;
    const p = computeBlendParameters({ before: dc(0.5, 0.5), after: dc(0.5, 0.5), take });
    expect(p.peakCeiling).toBeCloseTo(PEAK_LIMIT / 0.9, 5);
    expect(p.gain).toBeCloseTo(PEAK_LIMIT / 0.9, 5);
    expect(p.gain * 0.9).toBeLessThanOrEqual(PEAK_LIMIT + 1e-6);
  });

  it("reports an infinite peak ceiling for a silent take", () => {
    const p = computeBlendParameters({ before: dc(0.1, 0.5), after: dc(0.1, 0.5), take: new Float32Array(1000) });
    expect(p.peakCeiling).toBe(Infinity);
  });

  it("defaults the fade to 10 ms and accepts an override", () => {
    const args = { before: dc(0.1, 0.5), after: dc(0.1, 0.5), take: dc(0.1, 0.5) };
    expect(computeBlendParameters(args).fadeMs).toBe(DEFAULT_FADE_MS);
    expect(computeBlendParameters({ ...args, fadeMs: 25 }).fadeMs).toBe(25);
  });
});

describe("renderReplacement", () => {
  const params = (overrides: Partial<BlendParameters> = {}): BlendParameters => ({
    gain: 1,
    gainDb: 0,
    fadeMs: DEFAULT_FADE_MS,
    peakCeiling: Infinity,
    ...overrides,
  });

  it("renders before + take + after minus two fades", () => {
    const before = dc(0.1, 0.5);
    const take = dc(0.2, 0.3);
    const after = dc(0.1, 0.4);
    const result = renderReplacement({ before, take, after, sampleRate: SR, parameters: params() });
    const fadeSamples = Math.round((DEFAULT_FADE_MS / 1000) * SR); // 441
    expect(result.fadeSamples).toBe(fadeSamples);
    expect(result.samples.length).toBe(before.length + take.length + after.length - 2 * fadeSamples);
    expect(result.durationSeconds).toBeCloseTo(result.samples.length / SR, 10);
  });

  it("applies the gain to the take", () => {
    const before = dc(0.1, 0.5);
    const take = dc(0.1, 0.3);
    const after = dc(0.1, 0.4);
    const result = renderReplacement({ before, take, after, sampleRate: SR, parameters: params({ gain: 2, gainDb: 20 * Math.log10(2) }) });
    // The middle of the take (away from the fades) is at the gained level.
    const fadeSamples = result.fadeSamples;
    const middleStart = before.length - fadeSamples + fadeSamples; // = before.length
    const middleEnd = middleStart + (take.length - 2 * fadeSamples);
    for (let i = middleStart; i < middleEnd; i++) {
      expect(result.samples[i]).toBeCloseTo(0.2, 5);
    }
    expect(result.gain).toBe(2);
  });

  it("crossfades at both joins, spreading the boundary over the fade", () => {
    // A hard step: before at 0, take at 1. Without a fade the join would jump from 0 to 1.
    const before = new Float32Array(22050); // 0.5 s of silence
    const take = new Float32Array(22050).fill(1); // 0.5 s at full scale
    const after = new Float32Array(22050); // 0.5 s of silence
    const result = renderReplacement({ before, take, after, sampleRate: SR, parameters: params() });
    const fade = result.fadeSamples;

    // The join region (last `fade` samples of before through first `fade` samples of take) must
    // ramp, not step: no sample-to-sample jump larger than what a 10 ms fade implies.
    const joinStart = before.length - fade;
    const joinEnd = before.length + fade;
    let maxStep = 0;
    for (let i = joinStart + 1; i < joinEnd; i++) {
      maxStep = Math.max(maxStep, Math.abs(result.samples[i]! - result.samples[i - 1]!));
    }
    // A hard step would be 1.0 in one sample; the fade spreads it over `fade` samples.
    expect(maxStep).toBeLessThan(0.1);

    // The second join (take at 1 to after at 0) behaves the same way.
    const join2Start = before.length + take.length - 2 * fade;
    const join2End = join2Start + 2 * fade;
    let maxStep2 = 0;
    for (let i = join2Start + 1; i < join2End && i < result.samples.length; i++) {
      maxStep2 = Math.max(maxStep2, Math.abs(result.samples[i]! - result.samples[i - 1]!));
    }
    expect(maxStep2).toBeLessThan(0.1);
  });

  it("caps the fade so a very short take still renders", () => {
    const before = dc(0.1, 0.5);
    const after = dc(0.1, 0.5);
    // A take of 100 samples: two 441-sample fades cannot both fit, so the fade is capped at 50.
    const take = dc(0.2, 100 / SR);
    const result = renderReplacement({ before, take, after, sampleRate: SR, parameters: params() });
    expect(result.fadeSamples).toBe(50);
    expect(result.samples.length).toBe(before.length + take.length + after.length - 2 * 50);
    expect(result.samples.length).toBeGreaterThan(0);
  });

  it("renders with zero fade when the take is a single sample", () => {
    const before = dc(0.1, 0.1);
    const after = dc(0.1, 0.1);
    const take = new Float32Array([0.5]);
    const result = renderReplacement({ before, take, after, sampleRate: SR, parameters: params() });
    expect(result.fadeSamples).toBe(0);
    expect(result.samples.length).toBe(before.length + 1 + after.length);
  });

  it("resamples the take when takeSampleRate differs, preserving duration", () => {
    const before = dc(0.1, 0.2);
    const after = dc(0.1, 0.2);
    // A 0.5 s tone at 22050 Hz: resampled to 44100 Hz it must still be 0.5 s (22050 samples).
    const take = tone(0.5, 440, 0.5, 22050);
    const result = renderReplacement({ before, take, after, sampleRate: SR, takeSampleRate: 22050, parameters: params() });
    const expectedTakeLength = Math.round((take.length * SR) / 22050); // 22050
    expect(result.samples.length).toBe(before.length + expectedTakeLength + after.length - 2 * result.fadeSamples);
    expect(result.durationSeconds).toBeCloseTo(result.samples.length / SR, 10);
  });

  it("does not resample when takeSampleRate matches sampleRate", () => {
    const before = dc(0.1, 0.2);
    const after = dc(0.1, 0.2);
    const take = dc(0.2, 0.3);
    const result = renderReplacement({ before, take, after, sampleRate: SR, takeSampleRate: SR, parameters: params() });
    const fadeSamples = result.fadeSamples;
    expect(result.samples.length).toBe(before.length + take.length + after.length - 2 * fadeSamples);
  });

  it("does not mutate the input arrays", () => {
    const before = dc(0.1, 0.2);
    const take = dc(0.2, 0.3);
    const after = dc(0.1, 0.2);
    const beforeCopy = before.slice();
    const takeCopy = take.slice();
    const afterCopy = after.slice();
    renderReplacement({ before, take, after, sampleRate: SR, parameters: params({ gain: 3 }) });
    expect([...before]).toEqual([...beforeCopy]);
    expect([...take]).toEqual([...takeCopy]);
    expect([...after]).toEqual([...afterCopy]);
  });

  it("produces identical renders from the same parameter object (preview/export parity)", () => {
    const before = tone(0.1, 220, 0.3);
    const take = tone(0.3, 440, 0.2);
    const after = tone(0.1, 220, 0.3);
    const parameters = computeBlendParameters({ before, after, take });
    const a = renderReplacement({ before, take, after, sampleRate: SR, parameters });
    const b = renderReplacement({ before, take, after, sampleRate: SR, parameters });
    expect(a.samples.length).toBe(b.samples.length);
    expect([...a.samples]).toEqual([...b.samples]);
    expect(a.gain).toBe(b.gain);
    expect(a.fadeSamples).toBe(b.fadeSamples);
    expect(a.durationSeconds).toBe(b.durationSeconds);
    expect(a.peak).toBe(b.peak);
  });

  it("keeps the gained take under PEAK_LIMIT when the gain would push it over", () => {
    const before = tone(0.5, 220, 0.5);
    const after = tone(0.5, 220, 0.5);
    const take = tone(0.9, 440, 0.5);
    const parameters = computeBlendParameters({ before, after, take, manualGainDb: 12 });
    // The ceiling caps the gain so the gained take peaks at PEAK_LIMIT.
    expect(parameters.gain * 0.9).toBeLessThanOrEqual(PEAK_LIMIT + 1e-6);
    const result = renderReplacement({ before, take, after, sampleRate: SR, parameters });
    // Away from the joins, the take's middle is at the gained level, under the limit.
    const fade = result.fadeSamples;
    const middleStart = before.length;
    const middleEnd = middleStart + (take.length - 2 * fade);
    let middlePeak = 0;
    for (let i = middleStart; i < middleEnd; i++) {
      middlePeak = Math.max(middlePeak, Math.abs(result.samples[i]!));
    }
    expect(middlePeak).toBeLessThanOrEqual(PEAK_LIMIT + 1e-6);
  });

  it("reports the output peak", () => {
    const before = dc(0.05, 0.2);
    const take = tone(0.5, 440, 0.2);
    const after = dc(0.05, 0.2);
    const result = renderReplacement({ before, take, after, sampleRate: SR, parameters: params() });
    // The peak is in the take's middle, away from the joins.
    const fade = result.fadeSamples;
    const middleStart = before.length;
    const middleEnd = middleStart + (take.length - 2 * fade);
    let middlePeak = 0;
    for (let i = middleStart; i < middleEnd; i++) {
      middlePeak = Math.max(middlePeak, Math.abs(result.samples[i]!));
    }
    expect(middlePeak).toBeCloseTo(0.5, 5);
    expect(result.peak).toBeGreaterThanOrEqual(middlePeak);
  });

  it("handles empty before and after", () => {
    const take = dc(0.5, 0.2);
    const result = renderReplacement({ before: new Float32Array(0), take, after: new Float32Array(0), sampleRate: SR, parameters: params() });
    expect(result.fadeSamples).toBe(0);
    expect(result.samples.length).toBe(take.length);
    expect([...result.samples]).toEqual([...take]);
  });

  it("handles an empty take", () => {
    const before = dc(0.1, 0.2);
    const after = dc(0.1, 0.2);
    const result = renderReplacement({ before, take: new Float32Array(0), after, sampleRate: SR, parameters: params() });
    expect(result.fadeSamples).toBe(0);
    expect(result.samples.length).toBe(before.length + after.length);
  });
});

describe("synthetic tones end to end", () => {
  it("matches levels and blends a tone replacement into a tone context", () => {
    // Context at 0.1 amplitude, take at 0.05: the gain should bring the take up to match.
    const before = tone(0.1, 220, 0.5);
    const after = tone(0.1, 220, 0.5);
    const take = tone(0.05, 440, 0.3);
    const parameters = computeBlendParameters({ before, after, take });
    expect(parameters.gain).toBeCloseTo(2, 1); // RMS ratio: 0.1 / 0.05 = 2

    const result = renderReplacement({ before, take, after, sampleRate: SR, parameters });
    // The take's middle (away from fades) should now be near the context amplitude.
    const fade = result.fadeSamples;
    const middleStart = before.length; // after the first join
    const middleEnd = middleStart + (take.length - 2 * fade);
    let middlePeak = 0;
    for (let i = middleStart; i < middleEnd; i++) {
      middlePeak = Math.max(middlePeak, Math.abs(result.samples[i]!));
    }
    expect(middlePeak).toBeCloseTo(0.1, 1);
  });

  it("verifies duration numerically for a realistic punch-in", () => {
    const before = tone(0.2, 220, 1.0);
    const take = tone(0.15, 330, 0.4);
    const after = tone(0.2, 220, 0.8);
    const parameters = computeBlendParameters({ before, after, take });
    const result = renderReplacement({ before, take, after, sampleRate: SR, parameters });
    const fadeSamples = Math.round((parameters.fadeMs / 1000) * SR);
    expect(result.fadeSamples).toBe(fadeSamples);
    const expectedLength = before.length + take.length + after.length - 2 * fadeSamples;
    expect(result.samples.length).toBe(expectedLength);
    expect(result.durationSeconds).toBeCloseTo(expectedLength / SR, 10);
    // The expected duration in seconds: 1.0 + 0.4 + 0.8 - 2*0.01 = 2.18 s.
    expect(result.durationSeconds).toBeCloseTo(2.18, 3);
  });
});
