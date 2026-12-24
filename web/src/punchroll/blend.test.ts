import { describe, expect, it } from "vitest";
import { computeBlendParameters, renderReplacement, resampleTake } from "./blend";

const SR = 48000;
/** A sine tone: `seconds` long at `rate`, amplitude `amp`, starting at `phase` radians. */
const tone = (freq: number, amp: number, seconds: number, rate = SR, phase = 0) =>
  new Float32Array(Math.round(seconds * rate)).map((_, i) => amp * Math.sin((2 * Math.PI * freq * i) / rate + phase));
const silence = (seconds: number, rate = SR) => new Float32Array(Math.round(seconds * rate));
const peak = (samples: Float32Array) => Math.max(...samples.map(Math.abs));
const db = (linear: number) => 20 * Math.log10(linear);

describe("computeBlendParameters", () => {
  it("matches take RMS to the RMS of the speech either side", () => {
    const params = computeBlendParameters({ before: tone(220, 0.2, 1), after: tone(220, 0.2, 1), take: tone(220, 0.1, 1) });
    expect(params.gain).toBeCloseTo(2, 3);
    expect(params.gainDb).toBeCloseTo(6.02, 2);
    expect(params.fadeMs).toBe(10);
    expect(params.peakCeiling).toBe(0.99);
  });

  it("gives unity gain when either side is silent, or the take is", () => {
    const speech = tone(220, 0.2, 1);
    for (const params of [
      computeBlendParameters({ before: silence(1), after: speech, take: tone(220, 0.1, 1) }),
      computeBlendParameters({ before: speech, after: silence(1), take: tone(220, 0.1, 1) }),
      computeBlendParameters({ before: speech, after: speech, take: silence(1) }),
      computeBlendParameters({ before: new Float32Array(0), after: new Float32Array(0), take: speech }),
    ]) {
      expect(params.gain).toBe(1);
      expect(params.gainDb).toBe(0);
    }
  });

  it("bounds derived gain to +/-12 dB", () => {
    const loud = computeBlendParameters({ before: tone(220, 0.8, 1), after: tone(220, 0.8, 1), take: tone(220, 0.001, 1) });
    expect(loud.gainDb).toBe(12);
    expect(loud.gain).toBeCloseTo(10 ** (12 / 20), 6);
    expect(loud.gain).toBeGreaterThanOrEqual(0.25);
    expect(loud.gain).toBeLessThanOrEqual(4);

    const quiet = computeBlendParameters({ before: tone(220, 0.01, 1), after: tone(220, 0.01, 1), take: tone(220, 0.9, 1) });
    expect(quiet.gainDb).toBe(-12);
    expect(quiet.gain).toBeCloseTo(10 ** (-12 / 20), 6);
  });

  it("uses manualGainDb instead of the derived gain, still bounded", () => {
    const context = { before: tone(220, 0.2, 1), after: tone(220, 0.2, 1), take: tone(220, 0.1, 1) };
    expect(computeBlendParameters({ ...context, manualGainDb: -3 }).gainDb).toBeCloseTo(-3, 9);
    expect(computeBlendParameters({ ...context, manualGainDb: 30 }).gainDb).toBe(12);
    expect(computeBlendParameters({ ...context, manualGainDb: -30 }).gainDb).toBe(-12);
    // A manual gain applies even when the derived one would fall back to unity.
    const silentSide = computeBlendParameters({ before: silence(1), after: silence(1), take: tone(220, 0.1, 1), manualGainDb: 6 });
    expect(silentSide.gainDb).toBeCloseTo(6, 9);
  });

  it("keeps the take peak at or under 0.99 after gain", () => {
    const take = tone(220, 0.5, 1);
    const params = computeBlendParameters({ before: tone(220, 0.9, 1), after: tone(220, 0.9, 1), take, manualGainDb: 12 });
    expect(peak(take) * params.gain).toBeLessThanOrEqual(0.99);
    expect(peak(take) * params.gain).toBeCloseTo(0.99, 6);
    expect(params.gainDb).toBeCloseTo(db(params.gain), 9);
    // A take that already peaks at full scale is brought down to the ceiling, even on unity gain.
    expect(computeBlendParameters({ before: silence(1), after: silence(1), take: tone(220, 1, 1) }).gain)
      .toBeCloseTo(0.99, 6);
  });

  it("rejects non-finite or negative settings", () => {
    const context = { before: silence(1), after: silence(1), take: silence(1) };
    expect(() => computeBlendParameters({ ...context, fadeMs: -1 })).toThrow(RangeError);
    expect(() => computeBlendParameters({ ...context, fadeMs: Number.NaN })).toThrow(RangeError);
    expect(() => computeBlendParameters({ ...context, manualGainDb: Number.POSITIVE_INFINITY })).toThrow(RangeError);
  });
});

describe("renderReplacement", () => {
  const before = tone(220, 0.2, 1);
  const after = tone(220, 0.2, 1);
  const take = tone(220, 0.1, 0.5);
  const parameters = computeBlendParameters({ before, after, take });

  it("renders before + take + after minus two fades, with the fade at 10 ms", () => {
    const out = renderReplacement({ before, take, after, sampleRate: SR, parameters });
    expect(out.fadeSamples).toBe(480);
    expect(out.samples.length).toBe(before.length + take.length + after.length - 2 * 480);
    expect(out.durationSeconds).toBeCloseTo(out.samples.length / SR, 12);
    expect(out.gain).toBeCloseTo(parameters.gain, 12);
  });

  it("gives the same samples for the same parameters, and does not mutate its inputs", () => {
    const inputs = { before: before.slice(), after: after.slice(), take: take.slice() };
    const first = renderReplacement({ ...inputs, sampleRate: SR, parameters });
    const second = renderReplacement({ ...inputs, sampleRate: SR, parameters: { ...parameters } });
    expect(second.samples).toEqual(first.samples);
    expect(second.peak).toBe(first.peak);
    expect(inputs.before).toEqual(before);
    expect(inputs.after).toEqual(after);
    expect(inputs.take).toEqual(take);
  });

  it("applies the gain to the take only", () => {
    const boosted = computeBlendParameters({ before, after, take, manualGainDb: 6 });
    const out = renderReplacement({ before, take, after, sampleRate: SR, parameters: boosted });
    // Past the first fade, output sample before.length + k is take sample (fadeSamples + k), scaled.
    const k = 1000;
    expect(out.samples[before.length + k]).toBeCloseTo(take[480 + k]! * boosted.gain, 6);
    expect(out.samples[before.length - 1000]).toBeCloseTo(before[before.length - 1000]!, 6);
  });

  it("handles silence on either side", () => {
    const out = renderReplacement({ before: silence(0.5), take, after: silence(0.5), sampleRate: SR,
      parameters: computeBlendParameters({ before: silence(0.5), after: silence(0.5), take }) });
    expect(out.gain).toBe(1);
    expect(out.samples.length).toBe(take.length + 0.5 * SR * 2 - 2 * 480);
    expect(peak(out.samples)).toBeLessThanOrEqual(0.1 + 1e-6);
  });

  it("keeps very short takes rendering, capping the fade to the take", () => {
    const short = new Float32Array([0.1, -0.2, 0.3]);
    const out = renderReplacement({ before, take: short, after, sampleRate: SR, parameters });
    expect(out.fadeSamples).toBe(3);
    expect(out.samples.length).toBe(before.length + short.length + after.length - 6);
    expect(out.samples.every(Number.isFinite)).toBe(true);

    const one = renderReplacement({ before, take: new Float32Array([0.5]), after, sampleRate: SR, parameters });
    expect(one.fadeSamples).toBe(1);
    expect(one.samples.length).toBe(before.length + after.length - 1);

    const empty = renderReplacement({ before, take: new Float32Array(0), after, sampleRate: SR, parameters });
    expect(empty.fadeSamples).toBe(0);
    expect(empty.samples.length).toBe(before.length + after.length);
  });

  it("caps the fade at the shortest side and honours a custom fadeMs", () => {
    const shortBefore = tone(220, 0.2, 0.002);
    const capped = renderReplacement({ before: shortBefore, take, after, sampleRate: SR, parameters });
    expect(capped.fadeSamples).toBe(shortBefore.length);
    const custom = renderReplacement({ before, take, after, sampleRate: SR,
      parameters: computeBlendParameters({ before, after, take, fadeMs: 20 }) });
    expect(custom.fadeSamples).toBe(960);
    expect(custom.samples.length).toBe(before.length + take.length + after.length - 2 * 960);
  });

  it("spreads each boundary discontinuity over the fade, not a hard step", () => {
    // Before and after are 440 Hz at 0.3. The take starts a quarter cycle ahead, so splicing it in
    // directly would jump by about 0.3 at the first join.
    const freq = 440;
    const amp = 0.3;
    const b = tone(freq, amp, 0.5);
    const a = tone(freq, amp, 0.5, SR, 0.4);
    const t = tone(freq, amp, 0.2, SR, Math.PI / 2);
    const params = computeBlendParameters({ before: b, after: a, take: t });
    const out = renderReplacement({ before: b, take: t, after: a, sampleRate: SR, parameters: params });
    const F = out.fadeSamples;
    expect(F).toBe(480);
    const joinOne = b.length - F;
    const joinTwo = b.length + t.length - 2 * F;
    const hardStep = Math.abs(t[0]! - b[b.length - 1]!);
    expect(hardStep).toBeGreaterThan(0.25);
    const maxStep = (from: number, to: number) => {
      let m = 0;
      for (let i = from + 1; i <= to; i++) m = Math.max(m, Math.abs(out.samples[i]! - out.samples[i - 1]!));
      return m;
    };
    // Each sample-to-sample change inside a crossfade is at most the sine's own slope plus the level
    // difference spread over the fade.
    const ownSlope = (2 * Math.PI * freq * amp) / SR;
    const bound = ownSlope + (2 * amp) / (F + 1) + 1e-4;
    expect(maxStep(joinOne - 2, joinOne + F + 2)).toBeLessThan(bound);
    expect(maxStep(joinTwo - 2, joinTwo + F + 2)).toBeLessThan(bound);
    expect(maxStep(joinOne - 2, joinOne + F + 2)).toBeLessThan(hardStep / 5);
  });

  it("resamples a take from another sample rate, preserving its duration and pitch", () => {
    const rate = 16000;
    const takeLow = tone(440, 0.1, 0.5, rate);
    const out = renderReplacement({ before, take: takeLow, after, sampleRate: SR, takeSampleRate: rate,
      parameters: { gain: 1, gainDb: 0, fadeMs: 10, peakCeiling: 0.99 } });
    expect(out.samples.length).toBe(before.length + Math.round(0.5 * SR) + after.length - 2 * 480);

    const resampled = resampleTake(takeLow, rate, SR);
    expect(resampled.length).toBe(Math.round(0.5 * SR));
    // Away from the edges, the resampled tone should match the 440 Hz sine at 48 kHz.
    for (let i = 2000; i < resampled.length - 2000; i += 97) {
      expect(resampled[i]!).toBeCloseTo(0.1 * Math.sin((2 * Math.PI * 440 * i) / SR), 2);
    }
  });

  it("downsamples without aliasing a tone above the new Nyquist", () => {
    // 20 kHz is above the 8 kHz Nyquist of an 16 kHz target: it must come out quiet, not folded to 4 kHz.
    const high = tone(20000, 0.5, 0.2, SR);
    const down = resampleTake(high, SR, 16000);
    expect(down.length).toBe(Math.round(0.2 * 16000));
    const rmsDown = Math.sqrt(down.reduce((s, x) => s + x * x, 0) / down.length);
    expect(rmsDown).toBeLessThan(0.02);
  });

  it("keeps the peak at or under 0.99 for a full-scale take", () => {
    const hot = tone(220, 1, 0.5);
    const params = computeBlendParameters({ before: silence(0.5), after: silence(0.5), take: hot });
    const out = renderReplacement({ before: silence(0.5), take: hot, after: silence(0.5), sampleRate: SR, parameters: params });
    expect(out.peak).toBeLessThanOrEqual(0.99 + 1e-9);
    expect(out.gain).toBeCloseTo(0.99, 6);
  });
});
