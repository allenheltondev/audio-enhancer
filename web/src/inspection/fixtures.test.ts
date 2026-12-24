import { describe, expect, it } from "vitest";
import { parseWav, wavSamples } from "../timeline/decode";
import { parseFinding, serializeFinding, validateFinding } from "./finding";
import { generateLabeledFixture, type LabeledFixture } from "./fixtures";

const RATES = [8000, 16000, 44100, 48000];
const SEEDS = [0, 1, 2, 3, 42, -7, 2 ** 40];

/** The WAV's format and samples, read with the app's own WAV reader. */
function read(wav: Uint8Array) {
  const format = parseWav(wav);
  if (!format || format === "more") throw new Error("not a WAV");
  return { format, samples: wavSamples(wav.subarray(format.dataOffset), format)[0]! };
}

function defectAudio(fixture: LabeledFixture, category: string) {
  const { timebase } = fixture.groundTruth.defects.find((d) => d.category === category)!;
  return read(fixture.detectorInput.wav).samples.subarray(timebase.startSample, timebase.endSample);
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);
const peak = (samples: Float32Array) => samples.reduce((max, x) => Math.max(max, Math.abs(x)), 0);
const rms = (samples: Float32Array) => Math.sqrt(samples.reduce((sum, x) => sum + x * x, 0) / samples.length);
const fractionAtRail = (samples: Float32Array) => samples.filter((x) => Math.abs(x) >= 0.99).length / samples.length;

function keys(value: unknown): string[] {
  if (typeof value !== "object" || value === null || ArrayBuffer.isView(value)) return [];
  return Object.entries(value).flatMap(([key, child]) => [key, ...keys(child)]);
}

function checkLabels(fixture: LabeledFixture, sampleRate: number, durationSeconds: number) {
  const { detectorInput, groundTruth } = fixture;
  const { format, samples } = read(detectorInput.wav);
  expect(format).toMatchObject({ format: 1, channels: 1, bits: 16, sampleRate });
  expect(format.dataSize).toBe(detectorInput.wav.length - format.dataOffset);
  expect(Math.abs(samples.length - durationSeconds * sampleRate)).toBeLessThanOrEqual(1);

  const { defects, cleanIntervals } = groundTruth;
  expect(defects.map((d) => d.category).sort()).toEqual(["clipping", "noise", "silence"]);
  defects.forEach((defect, i) => {
    expect(validateFinding(defect)).toEqual({ ok: true, finding: defect });
    expect(parseFinding(serializeFinding(defect))).toEqual({ ok: true, finding: defect });
    expect(defect.interval.endSeconds).toBeLessThanOrEqual(durationSeconds);
    if (i > 0) expect(defect.interval.startSeconds).toBeGreaterThanOrEqual(defects[i - 1]!.interval.endSeconds);
  });

  expect(fractionAtRail(defectAudio(fixture, "clipping"))).toBeGreaterThan(0.8);
  expect(peak(defectAudio(fixture, "silence"))).toBeLessThanOrEqual(0.001);
  expect(rms(defectAudio(fixture, "noise"))).toBeGreaterThan(0.1);
  expect(fractionAtRail(defectAudio(fixture, "noise"))).toBe(0);

  expect(cleanIntervals.length).toBeGreaterThan(0);
  for (const { startSeconds, endSeconds } of cleanIntervals) {
    expect(endSeconds).toBeGreaterThan(startSeconds);
    expect(endSeconds).toBeLessThanOrEqual(durationSeconds);
    for (const { interval } of defects) {
      expect(startSeconds >= interval.endSeconds || endSeconds <= interval.startSeconds).toBe(true);
    }
    const clean = samples.subarray(Math.floor(startSeconds * sampleRate), Math.ceil(endSeconds * sampleRate));
    expect(peak(clean)).toBeGreaterThan(0.001);
    expect(peak(clean)).toBeLessThan(0.99);
  }

  const { words } = detectorInput.transcript;
  expect(words.length).toBeGreaterThan(0);
  words.forEach((word, i) => {
    expect(word.start).toBeGreaterThanOrEqual(i ? words[i - 1]!.end : 0);
    expect(word.end).toBeGreaterThan(word.start);
    expect(word.end).toBeLessThanOrEqual(durationSeconds);
  });
  const { cuts, inserts } = detectorInput.edits;
  expect(cuts.length).toBeGreaterThan(0);
  expect(inserts.length).toBeGreaterThan(0);
  for (const cut of cuts) {
    expect(cut.start).toBeGreaterThanOrEqual(0);
    expect(cut.end).toBeGreaterThan(cut.start);
    expect(cut.end).toBeLessThanOrEqual(durationSeconds);
  }
  for (const insert of inserts) {
    expect(insert.at).toBeGreaterThanOrEqual(0);
    expect(insert.at).toBeLessThanOrEqual(durationSeconds);
    expect(insert.duration).toBeGreaterThan(0);
  }
}

describe("generateLabeledFixture", () => {
  it("defaults to 8 seconds at 48 kHz", () => {
    const fixture = generateLabeledFixture({ seed: 1 });
    expect(fixture.groundTruth).toMatchObject({ seed: 1, sampleRate: 48000, durationSeconds: 8 });
    expect(fixture.detectorInput.sampleRate).toBe(48000);
    checkLabels(fixture, 48000, 8);
  });

  it.each(RATES)("has true labels across seeds at %i Hz", (sampleRate) => {
    for (const seed of SEEDS) checkLabels(generateLabeledFixture({ seed, sampleRate }), sampleRate, 8);
  });

  it.each([1, 2.5, 3.3337, 30])("has true labels in %s seconds", (durationSeconds) => {
    for (const seed of SEEDS) checkLabels(generateLabeledFixture({ seed, sampleRate: 11025, durationSeconds }), 11025, durationSeconds);
  });

  it.each(RATES)("is reproducible at %i Hz", (sampleRate) => {
    for (const seed of SEEDS) {
      const a = generateLabeledFixture({ seed, sampleRate });
      const b = generateLabeledFixture({ seed, sampleRate });
      expect(sameBytes(a.detectorInput.wav, b.detectorInput.wav)).toBe(true);
      expect(a.groundTruth).toEqual(b.groundTruth);
      expect(a.detectorInput.transcript).toEqual(b.detectorInput.transcript);
      expect(a.detectorInput.edits).toEqual(b.detectorInput.edits);
    }
  });

  it("changes with the seed", () => {
    const fixtures = SEEDS.map((seed) => generateLabeledFixture({ seed }));
    expect(new Set(fixtures.map((f) => f.detectorInput.wav.join())).size).toBe(SEEDS.length);
    expect(new Set(fixtures.map((f) => JSON.stringify(f.groundTruth.defects.map((d) => d.interval)))).size).toBe(SEEDS.length);
    // The defects are not always in the same order.
    expect(new Set(fixtures.map((f) => f.groundTruth.defects.map((d) => d.category).join())).size).toBeGreaterThan(1);
  });

  it("puts the same things at the same times at every sample rate", () => {
    const [first, ...others] = RATES.map((sampleRate) => generateLabeledFixture({ seed: 5, sampleRate }));
    for (const other of others) {
      expect(other.detectorInput.transcript).toEqual(first!.detectorInput.transcript);
      expect(other.detectorInput.edits).toEqual(first!.detectorInput.edits);
      expect(other.groundTruth.cleanIntervals).toEqual(first!.groundTruth.cleanIntervals);
      other.groundTruth.defects.forEach((defect, i) => {
        const same = first!.groundTruth.defects[i]!;
        expect(defect.category).toBe(same.category);
        expect(defect.interval.startSeconds).toBeCloseTo(same.interval.startSeconds, 3);
        expect(defect.interval.endSeconds).toBeCloseTo(same.interval.endSeconds, 3);
      });
    }
  });

  it("keeps the ground truth out of what a detector sees", () => {
    const { detectorInput } = generateLabeledFixture({ seed: 1 });
    expect(Object.keys(detectorInput).sort()).toEqual(["edits", "sampleRate", "transcript", "wav"]);
    const forbidden = ["groundTruth", "defects", "cleanIntervals", "category", "severity", "evidence", "interval"];
    expect(keys(detectorInput).filter((key) => forbidden.includes(key))).toEqual([]);
  });

  it("refuses options it cannot label truthfully", () => {
    for (const options of [{ seed: 1.5 }, { seed: NaN }, { seed: 1, sampleRate: 0 }, { seed: 1, sampleRate: 44100.5 }, { seed: 1, durationSeconds: 0.5 }, { seed: 1, durationSeconds: Infinity }]) {
      expect(() => generateLabeledFixture(options)).toThrow(RangeError);
    }
  });
});
