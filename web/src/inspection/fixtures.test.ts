import { describe, expect, it } from "vitest";
import { parseFinding, serializeFinding, validateFinding } from "./finding";
import { generateLabeledFixture, type FixtureOptions } from "./fixtures";

/** The samples of a fixture's WAV as floats. */
function samplesOf(wav: Uint8Array): Float32Array {
  const view = new DataView(wav.buffer, wav.byteOffset + 44, wav.byteLength - 44);
  return new Float32Array(view.byteLength / 2).map((_, i) => view.getInt16(i * 2, true) / 0x8000);
}

const peak = (samples: Float32Array) => samples.reduce((max, x) => Math.max(max, Math.abs(x)), 0);
const railed = (samples: Float32Array) => samples.filter((x) => Math.abs(x) >= 0.99).length / samples.length;
const overlap = (a: { startSeconds: number; endSeconds: number }, b: { startSeconds: number; endSeconds: number }) =>
  a.startSeconds < b.endSeconds && b.startSeconds < a.endSeconds;

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, i) => byte === b[i]);

/** Every property name at any depth. */
function keysOf(value: unknown): string[] {
  if (typeof value !== "object" || value === null || ArrayBuffer.isView(value)) return [];
  return Object.entries(value).flatMap(([key, child]) => [key, ...keysOf(child)]);
}

/** Everything the fixture promises, whatever the options. */
function check(options: FixtureOptions) {
  const { detectorInput, groundTruth } = generateLabeledFixture(options);
  const rate = options.sampleRate ?? 48000;
  const duration = options.durationSeconds ?? 8;
  const { wav, transcript, edits } = detectorInput;

  const view = new DataView(wav.buffer, wav.byteOffset);
  const text = (at: number) => String.fromCharCode(...wav.subarray(at, at + 4));
  expect([text(0), text(8), text(12), text(36)]).toEqual(["RIFF", "WAVE", "fmt ", "data"]);
  expect([view.getUint16(20, true), view.getUint16(22, true), view.getUint32(24, true), view.getUint16(34, true)]).toEqual([1, 1, rate, 16]);
  expect(view.getUint32(4, true)).toBe(wav.length - 8);
  expect(view.getUint32(40, true)).toBe(wav.length - 44);
  expect(Math.abs((wav.length - 44) / 2 - duration * rate)).toBeLessThanOrEqual(1);
  expect(detectorInput.sampleRate).toBe(rate);
  expect(groundTruth).toMatchObject({ seed: options.seed, sampleRate: rate, durationSeconds: duration });

  const samples = samplesOf(wav);
  const { defects, cleanIntervals } = groundTruth;
  expect(new Set(defects.map((d) => d.category))).toEqual(new Set(["clipping", "silence", "noise"]));
  for (const defect of defects) {
    expect(validateFinding(defect).ok).toBe(true);
    expect(parseFinding(serializeFinding(defect))).toEqual({ ok: true, finding: defect });
    const { startSeconds, endSeconds } = defect.interval;
    expect(startSeconds).toBeGreaterThanOrEqual(0);
    expect(endSeconds).toBeLessThanOrEqual(duration);
    expect(defects.filter((other) => overlap(other.interval, defect.interval))).toEqual([defect]);
    // Whichever way a detector rounds the times to samples, it sees the same defect.
    for (const [first, last] of [
      [defect.timebase.startSample, defect.timebase.endSample],
      [Math.floor(startSeconds * rate), Math.ceil(endSeconds * rate)],
    ]) {
      const part = samples.subarray(first, last);
      if (defect.category === "clipping") expect(railed(part)).toBeGreaterThan(0.85);
      else if (defect.category === "silence") expect(peak(part)).toBeLessThanOrEqual(0.001);
      else {
        expect(peak(part)).toBeGreaterThan(0.2);
        expect(railed(part)).toBe(0);
      }
    }
  }

  expect(cleanIntervals.length).toBeGreaterThan(0);
  for (const clean of cleanIntervals) {
    expect(defects.some((d) => overlap(d.interval, clean))).toBe(false);
    const part = samples.subarray(Math.round(clean.startSeconds * rate), Math.round(clean.endSeconds * rate));
    expect(peak(part)).toBeGreaterThan(0.1);
    expect(peak(part)).toBeLessThan(0.5);
    expect(transcript.words.some((w) => overlap({ startSeconds: w.start, endSeconds: w.end }, clean))).toBe(true);
  }

  expect(transcript.words.length).toBeGreaterThan(0);
  transcript.words.forEach((word, i) => {
    expect(word.start).toBeGreaterThanOrEqual(transcript.words[i - 1]?.end ?? 0);
    expect(word.end).toBeGreaterThan(word.start);
    expect(word.end).toBeLessThanOrEqual(duration);
  });

  expect(edits.cuts.length).toBeGreaterThan(0);
  for (const cut of edits.cuts) {
    expect(cut.start).toBeGreaterThanOrEqual(0);
    expect(cut.end).toBeGreaterThan(cut.start);
    expect(cut.end).toBeLessThanOrEqual(duration);
    expect(transcript.words.some((w) => w.start < cut.end && cut.start < w.end)).toBe(false);
  }
  expect(edits.inserts.length).toBeGreaterThan(0);
  for (const insert of edits.inserts) {
    expect(insert.at).toBeGreaterThanOrEqual(0);
    expect(insert.at).toBeLessThan(duration);
    expect(insert.duration).toBeGreaterThanOrEqual(0.1);
    expect(insert.duration).toBeLessThanOrEqual(5);
  }
}

describe("generateLabeledFixture", () => {
  it.each([8000, 16000, 22050, 44100, 48000])("labels what is in the audio, across seeds at %i Hz", (sampleRate) => {
    for (const seed of [0, 1, 2, 3, 42, -7, 2 ** 40]) check({ seed, sampleRate });
  });

  it("holds for the defaults, and for short, odd and long durations", () => {
    check({ seed: 5 });
    for (let seed = 0; seed < 20; seed++) check({ seed, sampleRate: 8000, durationSeconds: 1 });
    check({ seed: 9, sampleRate: 11025, durationSeconds: 2.3456 });
    check({ seed: 9, sampleRate: 8000, durationSeconds: 60 });
  });

  it.each([16000, 44100, 48000])("is reproducible at %i Hz", (sampleRate) => {
    const first = generateLabeledFixture({ seed: 11, sampleRate });
    const again = generateLabeledFixture({ seed: 11, sampleRate });
    expect(sameBytes(again.detectorInput.wav, first.detectorInput.wav)).toBe(true);
    expect(again).toEqual(first);
    expect(JSON.stringify(again.groundTruth)).toBe(JSON.stringify(first.groundTruth));
  });

  it("changes the audio and the placement with the seed", () => {
    const one = generateLabeledFixture({ seed: 1 });
    const two = generateLabeledFixture({ seed: 2 });
    expect(sameBytes(one.detectorInput.wav, two.detectorInput.wav)).toBe(false);
    expect(one.groundTruth.defects.map((d) => d.interval)).not.toEqual(two.groundTruth.defects.map((d) => d.interval));
  });

  it("places the same things at the same times at every sample rate", () => {
    const low = generateLabeledFixture({ seed: 3, sampleRate: 16000 });
    const high = generateLabeledFixture({ seed: 3, sampleRate: 48000 });
    expect(low.detectorInput.transcript).toEqual(high.detectorInput.transcript);
    expect(low.detectorInput.edits).toEqual(high.detectorInput.edits);
    expect(low.groundTruth.defects.map((d) => d.interval)).toEqual(high.groundTruth.defects.map((d) => d.interval));
    expect(low.groundTruth.cleanIntervals).toEqual(high.groundTruth.cleanIntervals);
  });

  it("keeps the ground truth out of the detector's input", () => {
    const { detectorInput } = generateLabeledFixture({ seed: 4 });
    expect(Object.keys(detectorInput).sort()).toEqual(["edits", "sampleRate", "transcript", "wav"]);
    const labels = ["groundTruth", "defects", "cleanIntervals", "category", "severity", "evidence", "seed"];
    expect(keysOf(detectorInput).filter((key) => labels.includes(key))).toEqual([]);
  });

  it("refuses options it cannot make a fixture from", () => {
    for (const options of [
      { seed: 1.5 }, { seed: NaN }, { seed: 1, sampleRate: 0 }, { seed: 1, sampleRate: 44100.5 },
      { seed: 1, durationSeconds: 0.5 }, { seed: 1, durationSeconds: Infinity },
    ]) {
      expect(() => generateLabeledFixture(options)).toThrow(RangeError);
    }
  });
});
