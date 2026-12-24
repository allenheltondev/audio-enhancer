import { describe, expect, it } from "vitest";
import { wavHeader } from "../recorder/wav";
import { parseFinding, serializeFinding, validateFinding } from "./finding";
import { generateLabeledFixture, type LabeledFixture } from "./fixtures";

const SEEDS = [0, 1, 2, 3, 42, -7, 2 ** 32 + 1];
const RATES = [8000, 22050, 44100, 48000];

const samplesOf = ({ detectorInput: { wav } }: LabeledFixture) => {
  const view = new DataView(wav.buffer, wav.byteOffset + 44, wav.byteLength - 44);
  return Array.from({ length: view.byteLength / 2 }, (_, i) => view.getInt16(2 * i, true) / 0x8000);
};
const slice = (samples: number[], rate: number, span: { startSeconds: number; endSeconds: number }) =>
  samples.slice(Math.round(span.startSeconds * rate), Math.round(span.endSeconds * rate));
const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
const peak = (samples: number[]) => samples.reduce((max, x) => Math.max(max, Math.abs(x)), 0);
const railRatio = (samples: number[]) => samples.filter((x) => Math.abs(x) >= 0.99).length / samples.length;

/** Everything a fixture promises, whatever its seed, rate and length. */
function check(fixture: LabeledFixture, rate: number, duration: number) {
  const { detectorInput: { wav, sampleRate, transcript, edits }, groundTruth } = fixture;
  const samples = samplesOf(fixture);
  expect(sampleRate).toBe(rate);
  expect(groundTruth.sampleRate).toBe(rate);
  expect(Math.abs(samples.length - duration * rate)).toBeLessThanOrEqual(1);
  expect(groundTruth.durationSeconds).toBe(samples.length / rate);
  expect([...wav.subarray(0, 44)]).toEqual([...new Uint8Array(wavHeader(rate, samples.length * 2))]);

  const { defects, cleanIntervals } = groundTruth;
  expect(defects.map((d) => d.category).sort()).toEqual(["clipping", "noise", "silence"]);
  defects.forEach((defect, i) => {
    expect(validateFinding(defect).ok).toBe(true);
    expect(parseFinding(serializeFinding(defect))).toStrictEqual({ ok: true, finding: defect });
    expect(defect.interval.startSeconds).toBeGreaterThanOrEqual(defects[i - 1]?.interval.endSeconds ?? 0);
    expect(defect.interval.endSeconds).toBeLessThanOrEqual(groundTruth.durationSeconds);
    const inside = slice(samples, rate, defect.interval);
    if (defect.category === "clipping") expect(railRatio(inside)).toBeGreaterThan(0.75);
    if (defect.category === "silence") expect(peak(inside)).toBeLessThanOrEqual(0.001);
    else expect(peak(inside)).toBeGreaterThan(0.2);
  });

  expect(cleanIntervals).toHaveLength(defects.length + 1);
  for (const clean of cleanIntervals) {
    for (const { interval } of defects) {
      expect(clean.endSeconds <= interval.startSeconds || clean.startSeconds >= interval.endSeconds).toBe(true);
    }
    const inside = slice(samples, rate, clean);
    expect(peak(inside)).toBeGreaterThan(0.1);
    expect(peak(inside)).toBeLessThan(0.5);
  }

  let previous = 0;
  for (const word of transcript.words) {
    expect(word.start).toBeGreaterThanOrEqual(previous);
    expect(word.end).toBeGreaterThan(word.start);
    previous = word.end;
  }
  expect(previous).toBeLessThanOrEqual(groundTruth.durationSeconds);

  expect(edits.cuts).toHaveLength(1);
  expect(edits.inserts).toHaveLength(1);
  const [cut] = edits.cuts;
  const [insert] = edits.inserts;
  expect(cut!.start).toBeGreaterThanOrEqual(0);
  expect(cut!.end).toBeGreaterThan(cut!.start);
  expect(cut!.end).toBeLessThanOrEqual(groundTruth.durationSeconds);
  expect(transcript.words.map((w) => w.start)).toContain(insert!.at);
  expect(insert!.at <= cut!.start || insert!.at >= cut!.end).toBe(true);
}

describe("generateLabeledFixture", () => {
  it("defaults to 8 seconds at 48 kHz", () => {
    const fixture = generateLabeledFixture({ seed: 1 });
    check(fixture, 48000, 8);
    const explicit = generateLabeledFixture({ seed: 1, sampleRate: 48000, durationSeconds: 8 });
    expect(sameBytes(explicit.detectorInput.wav, fixture.detectorInput.wav)).toBe(true);
    expect(explicit.groundTruth).toStrictEqual(fixture.groundTruth);
  });

  it.each(RATES)("keeps its promises across seeds at %i Hz", (rate) => {
    for (const seed of SEEDS) check(generateLabeledFixture({ seed, sampleRate: rate }), rate, 8);
  });

  it.each([1, 2.5, 3.0001, 30])("keeps them for %d seconds of audio", (durationSeconds) => {
    for (const seed of SEEDS) {
      check(generateLabeledFixture({ seed, sampleRate: 8000, durationSeconds }), 8000, durationSeconds);
    }
  });

  it.each(RATES)("is reproducible at %i Hz", (sampleRate) => {
    for (const seed of SEEDS) {
      const first = generateLabeledFixture({ seed, sampleRate });
      const again = generateLabeledFixture({ seed, sampleRate });
      expect(sameBytes(again.detectorInput.wav, first.detectorInput.wav)).toBe(true);
      expect(again.groundTruth).toStrictEqual(first.groundTruth);
      expect(again.detectorInput.transcript).toStrictEqual(first.detectorInput.transcript);
      expect(again.detectorInput.edits).toStrictEqual(first.detectorInput.edits);
    }
  });

  it("changes the audio and the defect placement with the seed", () => {
    const fixtures = SEEDS.map((seed) => generateLabeledFixture({ seed, sampleRate: 8000 }));
    expect(new Set(fixtures.map((f) => f.detectorInput.wav.join())).size).toBe(SEEDS.length);
    expect(new Set(fixtures.map((f) => JSON.stringify(f.groundTruth.defects.map((d) => d.interval)))).size).toBe(SEEDS.length);
  });

  it("is the same recording at another sample rate, to the nearest sample", () => {
    const low = generateLabeledFixture({ seed: 5, sampleRate: 8000 });
    const high = generateLabeledFixture({ seed: 5, sampleRate: 48000 });
    expect(high.detectorInput.transcript).toStrictEqual(low.detectorInput.transcript);
    expect(high.detectorInput.edits).toStrictEqual(low.detectorInput.edits);
    high.groundTruth.defects.forEach((defect, i) => {
      const other = low.groundTruth.defects[i]!;
      expect(defect.category).toBe(other.category);
      expect(Math.abs(defect.interval.startSeconds - other.interval.startSeconds)).toBeLessThanOrEqual(1 / 8000);
      expect(Math.abs(defect.interval.endSeconds - other.interval.endSeconds)).toBeLessThanOrEqual(1 / 8000);
    });
  });

  it("keeps the ground truth out of the detector input", () => {
    const { detectorInput } = generateLabeledFixture({ seed: 3 });
    expect(Object.keys(detectorInput).sort()).toEqual(["edits", "sampleRate", "transcript", "wav"]);
    const { wav, ...metadata } = detectorInput;
    const keys = new Set<string>();
    JSON.stringify(metadata, (key, value) => { keys.add(key); return value; });
    expect([...keys].filter((key) => /truth|defect|categor|severity|evidence|label|clean/i.test(key))).toEqual([]);
  });

  it("rejects options it cannot honour", () => {
    for (const options of [
      { seed: 1.5 }, { seed: NaN }, { seed: 1, sampleRate: 0 }, { seed: 1, sampleRate: 44100.5 },
      { seed: 1, durationSeconds: 0.5 }, { seed: 1, durationSeconds: Infinity },
    ]) {
      expect(() => generateLabeledFixture(options)).toThrow(RangeError);
    }
  });
});
