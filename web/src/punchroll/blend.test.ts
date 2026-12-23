import { describe, expect, it } from "vitest";
import { DEFAULT_FADE_MS, MAX_GAIN, MIN_GAIN, PEAK_CEILING, computeBlendParameters, renderReplacement, type BlendParameters } from "./blend";

const SR = 16000;
/** Samples per cycle of the test tone (400 Hz at 16 kHz). Lengths in whole cycles give exact RMS. */
const PERIOD = 40;
const F160 = 160; // 10 ms at 16 kHz

/** A sine of `amplitude`, starting at sample `offset` so that pieces of one wave line up when joined. */
function tone(amplitude: number, length: number, offset = 0): Float32Array {
  return Float32Array.from({ length }, (_, i) => amplitude * Math.sin((2 * Math.PI * (i + offset)) / PERIOD));
}
const silence = (length: number) => new Float32Array(length);
const unity: BlendParameters = { gain: 1, gainDb: 0, fadeMs: DEFAULT_FADE_MS, peakCeiling: PEAK_CEILING };
/** Largest jump between neighbouring samples. */
const maxStep = (x: Float32Array) => {
  let m = 0;
  for (let i = 1; i < x.length; i++) m = Math.max(m, Math.abs(x[i]! - x[i - 1]!));
  return m;
};

describe("gain from the speech either side", () => {
  it("matches the take's RMS to the nearby speech", () => {
    const p = computeBlendParameters({ before: tone(0.5, 2000), after: tone(0.5, 2000), take: tone(0.25, 1000) });
    expect(p.gain).toBeCloseTo(2, 6);
    expect(p.gainDb).toBeCloseTo(20 * Math.log10(2), 6);
    expect(p.fadeMs).toBe(DEFAULT_FADE_MS);
    expect(p.peakCeiling).toBe(PEAK_CEILING);
  });

  it("is bounded to ±12 dB", () => {
    const loud = computeBlendParameters({ before: tone(0.5, 2000), after: tone(0.5, 2000), take: tone(0.001, 1000) });
    expect(loud.gain).toBe(MAX_GAIN);
    expect(loud.gainDb).toBeCloseTo(12.0412, 3);
    const quiet = computeBlendParameters({ before: tone(0.01, 2000), after: tone(0.01, 2000), take: tone(0.9, 1000) });
    expect(quiet.gain).toBe(MIN_GAIN);
    expect(quiet.gainDb).toBeCloseTo(-12.0412, 3);
  });

  it("gives unity gain when either side or the take is silent", () => {
    const speech = tone(0.5, 2000);
    const cases = [
      { before: silence(1000), after: speech, take: tone(0.25, 1000) },
      { before: speech, after: silence(1000), take: tone(0.25, 1000) },
      { before: speech, after: speech, take: silence(1000) },
      { before: new Float32Array(0), after: speech, take: tone(0.25, 1000) },
    ];
    for (const input of cases) {
      const p = computeBlendParameters(input);
      expect(p.gain).toBe(1);
      expect(p.gainDb).toBe(0);
    }
  });

  it("a manual gain overrides the derived one, still bounded", () => {
    const speech = tone(0.5, 2000);
    const take = tone(0.1, 1000);
    expect(computeBlendParameters({ before: speech, after: speech, take, manualGainDb: 6 }).gain).toBeCloseTo(10 ** (6 / 20), 6);
    expect(computeBlendParameters({ before: speech, after: speech, take, manualGainDb: 40 }).gain).toBe(MAX_GAIN);
    expect(computeBlendParameters({ before: speech, after: speech, take, manualGainDb: -40 }).gain).toBe(MIN_GAIN);
    // A manual gain applies even when the derived gain would be unity.
    expect(computeBlendParameters({ before: silence(1000), after: speech, take, manualGainDb: 6 }).gain).toBeCloseTo(10 ** (6 / 20), 6);
  });

  it("rejects non-finite manual gain and negative fades", () => {
    const args = { before: tone(0.5, 1000), after: tone(0.5, 1000), take: tone(0.25, 1000) };
    expect(() => computeBlendParameters({ ...args, manualGainDb: Number.NaN })).toThrow(RangeError);
    expect(() => computeBlendParameters({ ...args, fadeMs: -1 })).toThrow(RangeError);
  });
});

describe("peak ceiling", () => {
  it("lowers a gain that would push the take past 0.99", () => {
    // Derived gain is about 1.66; the take's 0.9 peak would become 1.5 without the ceiling.
    const p = computeBlendParameters({ before: tone(1.5, 2000), after: tone(1.5, 2000), take: tone(0.9, 1000) });
    expect(p.gain * 0.9).toBeLessThanOrEqual(PEAK_CEILING);
    expect(p.gain).toBeCloseTo(PEAK_CEILING / 0.9, 4);
  });

  it("keeps a full-scale take under the ceiling after rendering", () => {
    const before = tone(1, 1000);
    const after = tone(1, 800);
    const take = tone(1, 500);
    const r = renderReplacement({ before, take, after, sampleRate: SR, parameters: computeBlendParameters({ before, after, take }) });
    expect(r.peak).toBeLessThanOrEqual(PEAK_CEILING);
    expect(r.peak).toBeCloseTo(PEAK_CEILING, 4);
    expect(r.gain).toBeCloseTo(PEAK_CEILING, 4);
  });

  it("applies the ceiling to a manual gain too", () => {
    const speech = tone(0.5, 2000);
    const take = tone(0.5, 1000);
    const r = renderReplacement({ before: speech, take, after: speech, sampleRate: SR, parameters: computeBlendParameters({ before: speech, after: speech, take, manualGainDb: 12 }) });
    expect(r.peak).toBeLessThanOrEqual(PEAK_CEILING);
  });
});

describe("render length and duration", () => {
  it("is before + take + after, less the two crossfades", () => {
    const before = tone(0.5, 1000);
    const take = tone(0.25, 500);
    const after = tone(0.5, 800);
    const r = renderReplacement({ before, take, after, sampleRate: SR, parameters: computeBlendParameters({ before, after, take }) });
    expect(r.fadeSamples).toBe(F160);
    expect(r.samples.length).toBe(1000 + 500 + 800 - 2 * F160);
    expect(r.durationSeconds).toBeCloseTo((1000 + 500 + 800 - 2 * F160) / SR, 12);
  });

  it("resamples a take recorded at another rate, keeping its duration", () => {
    const before = tone(0.5, 1000);
    const after = tone(0.5, 800);
    const take = tone(0.25, 500); // 62.5 ms at 8 kHz
    const r = renderReplacement({ before, take, after, sampleRate: SR, takeSampleRate: 8000, parameters: unity });
    const resampledTake = 1000; // 62.5 ms at 16 kHz
    expect(r.samples.length).toBe(1000 + resampledTake + 800 - 2 * F160);
    expect(r.durationSeconds).toBeCloseTo((1000 + resampledTake + 800 - 2 * F160) / SR, 12);
  });

  it("caps the fade so very short takes still render", () => {
    const before = tone(0.5, 1000);
    const after = tone(0.5, 800);
    const ten = renderReplacement({ before, take: tone(0.25, 10), after, sampleRate: SR, parameters: unity });
    expect(ten.fadeSamples).toBe(5);
    expect(ten.samples.length).toBe(1000 + 10 + 800 - 10);
    const one = renderReplacement({ before, take: tone(0.25, 1), after, sampleRate: SR, parameters: unity });
    expect(one.fadeSamples).toBe(0);
    expect(one.samples.length).toBe(1000 + 1 + 800);
    const none = renderReplacement({ before, take: new Float32Array(0), after, sampleRate: SR, parameters: unity });
    expect(none.samples.length).toBe(1000 + 800);
  });

  it("caps the fade to the shorter side", () => {
    const r = renderReplacement({ before: tone(0.5, 50), take: tone(0.25, 1000), after: tone(0.5, 800), sampleRate: SR, parameters: unity });
    expect(r.fadeSamples).toBe(50);
    expect(r.samples.length).toBe(50 + 1000 + 800 - 100);
  });

  it("a zero fade is a hard join, and the fade follows the sample rate", () => {
    const before = tone(0.5, 1000);
    const after = tone(0.5, 800);
    const take = tone(0.25, 500);
    const hard = renderReplacement({ before, take, after, sampleRate: SR, parameters: { ...unity, fadeMs: 0 } });
    expect(hard.fadeSamples).toBe(0);
    expect(hard.samples.length).toBe(1000 + 500 + 800);
    // A take long enough that the cap (half the take) does not bite before the 10 ms fade does.
    const at44k = renderReplacement({ before, take: tone(0.25, 2000), after, sampleRate: 44100, parameters: unity });
    expect(at44k.fadeSamples).toBe(441);
  });
});

describe("sample-rate conversion", () => {
  it("keeps a constant take exactly constant", () => {
    const take = new Float32Array(200).fill(0.3);
    const r = renderReplacement({ before: new Float32Array(0), take, after: new Float32Array(0), sampleRate: SR, takeSampleRate: 8000, parameters: unity });
    expect(r.samples.length).toBe(400);
    expect(Array.from(r.samples).every((v) => v === Math.fround(0.3))).toBe(true);
  });

  it("keeps a tone's shape after upsampling from 8 kHz", () => {
    // 400 Hz at 8 kHz is 20 samples a cycle; at 16 kHz the same tone is 40, which is `tone`.
    const take = Float32Array.from({ length: 200 }, (_, i) => 0.5 * Math.sin((2 * Math.PI * i) / 20));
    const r = renderReplacement({ before: new Float32Array(0), take, after: new Float32Array(0), sampleRate: SR, takeSampleRate: 8000, parameters: unity });
    const expected = tone(0.5, 400);
    let worst = 0;
    for (let j = 0; j < 380; j++) worst = Math.max(worst, Math.abs(r.samples[j]! - expected[j]!));
    expect(worst).toBeLessThan(0.01);
  });

  it("keeps duration when downsampling", () => {
    const take = tone(0.25, 400); // 25 ms at 16 kHz
    const r = renderReplacement({ before: new Float32Array(0), take, after: new Float32Array(0), sampleRate: 8000, takeSampleRate: SR, parameters: unity });
    expect(r.samples.length).toBe(200);
    expect(r.durationSeconds).toBeCloseTo(400 / SR, 12);
  });
});

describe("boundary discontinuity", () => {
  // before and after are +0.5 sine and the take is -0.5 sine, so a hard join is a near-full-scale step.
  // The fade must turn that step into a gentle slope spread over the crossfade.
  const B = 1011; // puts the sine at its crest just before the join
  const T = 400;
  const A = 800;

  it("spreads each join over the crossfade, not a hard step", () => {
    const before = tone(0.5, B);
    const take = tone(-0.5, T, B - F160);
    const after = tone(0.5, A, B + T - 2 * F160);
    const r = renderReplacement({ before, take, after, sampleRate: SR, parameters: unity });
    expect(r.fadeSamples).toBe(F160);
    // A pure sine at this amplitude moves at most 0.5 * 2π/40 ≈ 0.079 per sample.
    expect(maxStep(r.samples)).toBeLessThan(0.1);
  });

  it("a hard join makes the step a fade removes", () => {
    const before = tone(0.5, B);
    const take = tone(-0.5, T, B);
    const after = tone(0.5, A, B + T);
    const r = renderReplacement({ before, take, after, sampleRate: SR, parameters: { ...unity, fadeMs: 0 } });
    expect(maxStep(r.samples)).toBeGreaterThan(0.9);
  });
});

describe("determinism and inputs", () => {
  const before = tone(0.5, 1000);
  const after = tone(0.5, 800);
  const take = tone(0.9, 500);

  it("the same parameters render identical samples", () => {
    const parameters = computeBlendParameters({ before, after, take, manualGainDb: -3 });
    const preview = renderReplacement({ before, take, after, sampleRate: SR, parameters });
    const exported = renderReplacement({ before: before.slice(), take: take.slice(), after: after.slice(), sampleRate: SR, parameters: { ...parameters } });
    expect(exported.samples).toEqual(preview.samples);
    expect(exported.gain).toBe(preview.gain);
    expect(exported.fadeSamples).toBe(preview.fadeSamples);
  });

  it("does not mutate its inputs", () => {
    const b = before.slice();
    const t = take.slice();
    const a = after.slice();
    const parameters = computeBlendParameters({ before, after, take });
    renderReplacement({ before, take, after, sampleRate: SR, takeSampleRate: 8000, parameters });
    expect(before).toEqual(b);
    expect(take).toEqual(t);
    expect(after).toEqual(a);
  });

  it("a manual gain scales the take and leaves the speech alone", () => {
    const quiet = renderReplacement({ before, take, after, sampleRate: SR, parameters: computeBlendParameters({ before, after, take }) });
    const gain = 10 ** (-6 / 20);
    const loud = computeBlendParameters({ before, after, take, manualGainDb: -6 });
    expect(loud.gain).toBeCloseTo(gain, 6);
    const r = renderReplacement({ before, take, after, sampleRate: SR, parameters: loud });
    const B = before.length;
    for (let k = B; k < B + take.length - 2 * F160; k++) expect(Math.abs(r.samples[k]! - quiet.samples[k]! * (r.gain / quiet.gain))).toBeLessThan(1e-6);
    for (let k = 0; k < B - F160; k++) expect(r.samples[k]).toBe(before[k]);
  });
});
