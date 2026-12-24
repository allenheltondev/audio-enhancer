import { describe, expect, it } from "vitest";
import {
  DEFAULT_FADE_MS, MAX_GAIN, MIN_GAIN, PEAK_CEILING, computeBlendParameters, renderReplacement,
} from "./blend";

const SR = 48_000;

/** A sine of `seconds` length: `freq` Hz, peak `amp`, starting at `phase` radians. */
function sine(freq: number, amp: number, seconds: number, sampleRate = SR, phase = 0): Float32Array {
  const out = new Float32Array(Math.round(seconds * sampleRate));
  for (let i = 0; i < out.length; i++) out[i] = amp * Math.sin((2 * Math.PI * freq * i) / sampleRate + phase);
  return out;
}

const silence = (seconds: number, sampleRate = SR) => new Float32Array(Math.round(seconds * sampleRate));

const rms = (x: Float32Array) => Math.sqrt(x.reduce((sum, v) => sum + v * v, 0) / x.length);
const peak = (x: Float32Array) => x.reduce((max, v) => Math.max(max, Math.abs(v)), 0);

describe("computeBlendParameters", () => {
  it("matches the take's RMS to the audio around it", () => {
    const before = sine(200, 0.8, 0.5);
    const after = sine(200, 0.8, 0.5);
    const take = sine(200, 0.4, 0.3); // half the context's amplitude, so twice the gain
    const params = computeBlendParameters({ before, after, take });
    expect(params.gain).toBeCloseTo(2, 3);
    expect(params.gainDb).toBeCloseTo(6.02, 2);
    expect(params.fadeMs).toBe(DEFAULT_FADE_MS);
    expect(params.peakCeiling).toBe(PEAK_CEILING);
  });

  it("bounds the derived gain to +/-12 dB", () => {
    const loud = sine(200, 0.9, 0.5);
    const quiet = sine(200, 0.005, 0.3);
    const up = computeBlendParameters({ before: loud, after: loud, take: quiet });
    expect(up.gain).toBe(MAX_GAIN);
    expect(up.gainDb).toBeCloseTo(12.04, 2);

    const down = computeBlendParameters({ before: quiet, after: quiet, take: loud });
    expect(down.gain).toBe(MIN_GAIN);
    expect(down.gainDb).toBeCloseTo(-12.04, 2);
  });

  it("uses unity gain when either side or the take is silent", () => {
    const tone = sine(200, 0.5, 0.3);
    const quiet = sine(200, 0.1, 0.3);
    for (const params of [
      computeBlendParameters({ before: silence(0.3), after: tone, take: quiet }),
      computeBlendParameters({ before: tone, after: silence(0.3), take: quiet }),
      computeBlendParameters({ before: tone, after: tone, take: silence(0.3) }),
      computeBlendParameters({ before: new Float32Array(0), after: new Float32Array(0), take: tone }),
    ]) {
      expect(params.gain).toBe(1);
      expect(params.gainDb).toBe(0);
    }
  });

  it("takes a manual gain in place of the derived one, still bounded", () => {
    const before = sine(200, 0.8, 0.5);
    const take = sine(200, 0.1, 0.3);
    expect(computeBlendParameters({ before, after: before, take, manualGainDb: -6 }).gain).toBeCloseTo(0.5012, 3);
    expect(computeBlendParameters({ before, after: before, take, manualGainDb: 30 }).gain).toBe(MAX_GAIN);
    expect(computeBlendParameters({ before, after: before, take, manualGainDb: -30 }).gain).toBe(MIN_GAIN);
    expect(computeBlendParameters({ before, after: before, take, manualGainDb: Number.NaN }).gain)
      .toBeCloseTo(computeBlendParameters({ before, after: before, take }).gain, 10);
  });

  it("keeps the take's peak under the ceiling, for derived and manual gain", () => {
    const context = sine(200, 1, 0.5); // rms 0.707, so the derived gain would be 2.5
    const take = sine(200, 0.4, 0.3);  // peak 0.4, so the ceiling allows a gain of about 2.475
    const derived = computeBlendParameters({ before: context, after: context, take });
    expect(derived.gain).toBeLessThan(2.5);
    expect(0.4 * derived.gain).toBeLessThanOrEqual(PEAK_CEILING);

    const manual = computeBlendParameters({ before: context, after: context, take, manualGainDb: 12 });
    expect(0.4 * manual.gain).toBeLessThanOrEqual(PEAK_CEILING);
    expect(manual.gain).toBeCloseTo(PEAK_CEILING / 0.4, 3);
  });

  it("accepts a custom fade and clamps invalid ones", () => {
    const tone = sine(200, 0.5, 0.3);
    expect(computeBlendParameters({ before: tone, after: tone, take: tone, fadeMs: 25 }).fadeMs).toBe(25);
    expect(computeBlendParameters({ before: tone, after: tone, take: tone, fadeMs: -5 }).fadeMs).toBe(0);
    expect(computeBlendParameters({ before: tone, after: tone, take: tone, fadeMs: Number.NaN }).fadeMs)
      .toBe(DEFAULT_FADE_MS);
  });
});

describe("renderReplacement", () => {
  it("renders before + take + after minus the two crossfades, with duration to match", () => {
    const before = sine(200, 0.5, 1);
    const after = sine(300, 0.5, 1);
    const take = sine(250, 0.5, 0.5);
    const parameters = computeBlendParameters({ before, after, take });
    const out = renderReplacement({ before, take, after, sampleRate: SR, parameters });
    const fade = Math.round((DEFAULT_FADE_MS * SR) / 1000); // 480 samples
    expect(out.fadeSamples).toBe(fade);
    expect(out.samples.length).toBe(before.length + take.length + after.length - 2 * fade);
    expect(out.durationSeconds).toBeCloseTo(out.samples.length / SR, 12);
    expect(out.durationSeconds).toBeCloseTo(2.5 - (2 * fade) / SR, 6);
  });

  it("keeps the untouched audio before and after the joins exactly", () => {
    const before = sine(200, 0.5, 0.5);
    const after = sine(300, 0.5, 0.5);
    const take = sine(250, 0.5, 0.2);
    const parameters = computeBlendParameters({ before, after, take, fadeMs: 10 });
    const { samples, fadeSamples: f } = renderReplacement({ before, take, after, sampleRate: SR, parameters });
    expect(samples.subarray(0, before.length - f)).toEqual(before.subarray(0, before.length - f));
    const tail = samples.subarray(samples.length - (after.length - f));
    expect(tail).toEqual(after.subarray(f));
  });

  it("applies the gain to the take and the peak ceiling after it", () => {
    const context = sine(200, 1, 0.5);
    const take = sine(200, 0.4, 0.3);
    const parameters = computeBlendParameters({ before: context, after: context, take });
    const out = renderReplacement({ before: context, take, after: context, sampleRate: SR, parameters });
    expect(out.gain).toBe(parameters.gain);
    // The context itself is full scale; the take's own region must stay under the ceiling.
    const f = out.fadeSamples;
    const mid = out.samples.subarray(context.length, context.length + take.length - 2 * f);
    expect(peak(mid)).toBeLessThanOrEqual(PEAK_CEILING);
    // Mid-take samples are the take times the gain.
    expect(mid[100]).toBeCloseTo(take[f + 100]! * parameters.gain, 6);
  });

  it("renders a loud take to at most the ceiling even when the parameters ask for more", () => {
    const quiet = sine(200, 0.01, 0.5);
    const take = sine(200, 0.9, 0.3);
    const out = renderReplacement({
      before: quiet, take, after: quiet, sampleRate: SR,
      parameters: { gain: 4, gainDb: 12.04, fadeMs: 10, peakCeiling: PEAK_CEILING },
    });
    expect(out.gain).toBeCloseTo(PEAK_CEILING / 0.9 - 1e-6 / 0.9, 6);
    expect(out.peak).toBeLessThanOrEqual(PEAK_CEILING);
  });

  it("produces identical samples for the same parameter object, and does not mutate inputs", () => {
    const before = sine(200, 0.5, 0.5);
    const after = sine(300, 0.4, 0.5);
    const take = sine(440, 0.2, 0.25, 44_100);
    const beforeCopy = before.slice();
    const afterCopy = after.slice();
    const takeCopy = take.slice();
    const parameters = computeBlendParameters({ before, after, take });
    const args = { before, take, after, sampleRate: SR, takeSampleRate: 44_100, parameters };
    const preview = renderReplacement(args);
    const exported = renderReplacement({ ...args, parameters: { ...parameters } });
    expect(exported.samples).toEqual(preview.samples);
    expect(exported.gain).toBe(preview.gain);
    expect(before).toEqual(beforeCopy);
    expect(after).toEqual(afterCopy);
    expect(take).toEqual(takeCopy);
  });

  it("returns silence on silent input without NaN", () => {
    const out = renderReplacement({
      before: silence(0.1), take: silence(0.05), after: silence(0.1), sampleRate: SR,
      parameters: computeBlendParameters({ before: silence(0.1), after: silence(0.1), take: silence(0.05) }),
    });
    expect(out.peak).toBe(0);
    expect(out.gain).toBe(1);
    expect(out.samples.every((v) => v === 0)).toBe(true);
  });

  it("makes the join a crossfade, not a hard step", () => {
    // The audio before ends near zero (whole cycles) and the take starts at its peak: a hard join
    // would step by about the amplitude in one sample.
    const amp = 0.5;
    const before = sine(200, amp, 0.5);
    const after = sine(200, amp, 0.5);
    const take = sine(200, amp, 0.2, SR, Math.PI / 2);
    const parameters = computeBlendParameters({ before, after, take });
    const hard = renderReplacement({ before, take, after, sampleRate: SR, parameters: { ...parameters, fadeMs: 0 } });
    const soft = renderReplacement({ before, take, after, sampleRate: SR, parameters });
    const maxStep = (x: Float32Array, from: number, to: number) => {
      let m = 0;
      for (let i = from; i < to; i++) m = Math.max(m, Math.abs(x[i + 1]! - x[i]!));
      return m;
    };
    const joinAt = before.length;
    // A pure 200 Hz sine's largest sample-to-sample step at this amplitude.
    const naturalStep = (2 * Math.PI * 200 * amp) / SR;
    expect(maxStep(hard.samples, joinAt - 2, joinAt + 2)).toBeGreaterThan(0.4);
    const softJoin = maxStep(soft.samples, joinAt - soft.fadeSamples - 2, joinAt + soft.fadeSamples + 2);
    expect(softJoin).toBeLessThan(naturalStep * 3);
  });

  it("renders very short takes, with the fade capped to fit", () => {
    const before = sine(200, 0.5, 0.2);
    const after = sine(200, 0.5, 0.2);
    for (const n of [0, 1, 2, 3, 10]) {
      const take = sine(200, 0.3, n / SR);
      const parameters = computeBlendParameters({ before, after, take });
      const out = renderReplacement({ before, take, after, sampleRate: SR, parameters });
      expect(out.fadeSamples).toBeLessThanOrEqual(Math.floor(n / 2));
      expect(out.samples.length).toBe(before.length + n + after.length - 2 * out.fadeSamples);
      expect(out.samples.every(Number.isFinite)).toBe(true);
    }
    const empty = renderReplacement({
      before, take: new Float32Array(0), after, sampleRate: SR,
      parameters: computeBlendParameters({ before, after, take: new Float32Array(0) }),
    });
    expect(empty.fadeSamples).toBe(0);
    expect(empty.samples.length).toBe(before.length + after.length);
  });

  it("caps the fade to the audio on each side", () => {
    const before = sine(200, 0.5, 0.001); // 48 samples
    const after = sine(200, 0.5, 0.5);
    const take = sine(200, 0.5, 0.2);
    const parameters = computeBlendParameters({ before, after, take });
    const out = renderReplacement({ before, take, after, sampleRate: SR, parameters });
    expect(out.fadeSamples).toBe(before.length);
    expect(out.samples.length).toBe(before.length + take.length + after.length - 2 * before.length);
  });

  it("resamples the take to the session rate, preserving its duration", () => {
    const before = sine(200, 0.5, 0.5);
    const after = sine(200, 0.5, 0.5);
    const take = sine(1000, 0.25, 1, 44_100); // one second at 44.1 kHz
    const parameters = computeBlendParameters({ before, after, take, fadeMs: 0 });
    const out = renderReplacement({ before, take, after, sampleRate: SR, takeSampleRate: 44_100, parameters });
    expect(out.samples.length).toBe(before.length + 48_000 + after.length);
    // The resampled take keeps its 1 kHz tone: compare it to an exact tone at the session rate.
    const mid = out.samples.subarray(before.length, before.length + 48_000);
    const expected = sine(1000, 0.25, 1, SR);
    let worst = 0;
    for (let i = 100; i < 47_900; i++) worst = Math.max(worst, Math.abs(mid[i]! - expected[i]! * out.gain));
    expect(worst).toBeLessThan(0.01);
  });

  it("resamples down without letting tones above the new Nyquist fold back", () => {
    const before = silence(0.2);
    const after = silence(0.2);
    const take = sine(12_000, 0.5, 1, SR); // above the 8 kHz Nyquist of 16 kHz
    const parameters = { gain: 1, gainDb: 0, fadeMs: 0, peakCeiling: PEAK_CEILING };
    const out = renderReplacement({ before, take, after, sampleRate: 16_000, takeSampleRate: SR, parameters });
    expect(out.samples.length).toBe(before.length + 16_000 + after.length);
    const body = out.samples.subarray(before.length + 200, before.length + 16_000 - 200);
    expect(rms(body)).toBeLessThan(0.005); // the 12 kHz tone is removed, not aliased to 4 kHz
  });

  it("does not change a take's level when resampling", () => {
    const before = sine(200, 0.5, 0.5, 16_000);
    const after = sine(200, 0.5, 0.5, 16_000);
    const take = sine(300, 0.4, 0.5, 44_100);
    const parameters = { gain: 1, gainDb: 0, fadeMs: 0, peakCeiling: PEAK_CEILING };
    const out = renderReplacement({ before, take, after, sampleRate: 16_000, takeSampleRate: 44_100, parameters });
    const body = out.samples.subarray(before.length + 100, before.length + 8000 - 100);
    expect(rms(body)).toBeCloseTo(0.4 / Math.SQRT2, 2);
  });

  it("rejects invalid sample rates", () => {
    const x = silence(0.01);
    const parameters = { gain: 1, gainDb: 0, fadeMs: 10, peakCeiling: PEAK_CEILING };
    expect(() => renderReplacement({ before: x, take: x, after: x, sampleRate: 0, parameters })).toThrow(RangeError);
    expect(() => renderReplacement({
      before: x, take: x, after: x, sampleRate: SR, takeSampleRate: Number.NaN, parameters,
    })).toThrow(RangeError);
  });
});
