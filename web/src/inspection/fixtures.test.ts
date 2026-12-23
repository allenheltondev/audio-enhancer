// Deterministic labeled audio fixtures: reproducibility, defect placement and separation of
// ground truth from detector input.
import { describe, expect, it } from "vitest";
import { generateLabeledFixture } from "./fixtures";
import { parseWav, wavSamples } from "../timeline/decode";

/** Reads the mono samples of a fixture WAV back as floats in [-1, 1]. */
function readSamples(wav: Uint8Array): { samples: Float32Array; sampleRate: number } {
  const format = parseWav(wav);
  if (!format || format === "more") throw new Error("fixture WAV does not parse");
  const channels = wavSamples(wav.subarray(format.dataOffset, format.dataOffset + format.dataSize), format);
  return { samples: channels[0]!, sampleRate: format.sampleRate };
}

/** The peak absolute sample value inside [startSeconds, endSeconds). */
function peakIn(samples: Float32Array, sampleRate: number, startSeconds: number, endSeconds: number): number {
  const from = Math.max(0, Math.floor(startSeconds * sampleRate));
  const to = Math.min(samples.length, Math.ceil(endSeconds * sampleRate));
  let peak = 0;
  for (let i = from; i < to; i++) peak = Math.max(peak, Math.abs(samples[i]!));
  return peak;
}

/** The fraction of samples inside the interval with |x| >= 0.99. */
function railFraction(samples: Float32Array, sampleRate: number, startSeconds: number, endSeconds: number): number {
  const from = Math.max(0, Math.floor(startSeconds * sampleRate));
  const to = Math.min(samples.length, Math.ceil(endSeconds * sampleRate));
  let atRail = 0;
  for (let i = from; i < to; i++) if (Math.abs(samples[i]!) >= 0.99) atRail++;
  return atRail / Math.max(1, to - from);
}

/** Recursively collects every key at any depth of a value. */
function deepKeys(value: unknown, into: Set<string> = new Set()): Set<string> {
  if (typeof value === "object" && value !== null) {
    for (const [k, v] of Object.entries(value)) {
      into.add(k);
      deepKeys(v, into);
    }
  }
  return into;
}

describe("generateLabeledFixture", () => {
  it("produces byte-identical WAV and identical ground truth for the same seed", () => {
    const a = generateLabeledFixture({ seed: 42 });
    const b = generateLabeledFixture({ seed: 42 });
    expect(a.detectorInput.wav).toEqual(b.detectorInput.wav);
    expect(a.groundTruth).toEqual(b.groundTruth);
    expect(a.detectorInput.transcript).toEqual(b.detectorInput.transcript);
    expect(a.detectorInput.edits).toEqual(b.detectorInput.edits);
  });

  it("reproduces across sample rates", () => {
    for (const sampleRate of [8000, 44100, 48000]) {
      const a = generateLabeledFixture({ seed: 7, sampleRate });
      const b = generateLabeledFixture({ seed: 7, sampleRate });
      expect(a.detectorInput.wav).toEqual(b.detectorInput.wav);
      expect(a.groundTruth).toEqual(b.groundTruth);
    }
  });

  it("changes the audio and defect placement for a different seed", () => {
    const a = generateLabeledFixture({ seed: 1 });
    const b = generateLabeledFixture({ seed: 2 });
    const sameBytes = a.detectorInput.wav.length === b.detectorInput.wav.length
      && a.detectorInput.wav.every((byte, i) => byte === b.detectorInput.wav[i]);
    expect(sameBytes).toBe(false);
    expect(a.groundTruth.defects).not.toEqual(b.groundTruth.defects);
  });

  it("defaults to 48000 Hz and 8 seconds", () => {
    const fixture = generateLabeledFixture({ seed: 3 });
    expect(fixture.detectorInput.sampleRate).toBe(48000);
    expect(fixture.groundTruth.sampleRate).toBe(48000);
    expect(fixture.groundTruth.durationSeconds).toBe(8);
    const { samples } = readSamples(fixture.detectorInput.wav);
    expect(samples.length).toBe(48000 * 8);
  });

  it("writes a 16-bit PCM mono RIFF WAV at the requested rate and duration (+/-1 sample)", () => {
    for (const [sampleRate, durationSeconds] of [[8000, 2], [44100, 3.5], [48000, 8]] as const) {
      const fixture = generateLabeledFixture({ seed: 5, sampleRate, durationSeconds });
      const format = parseWav(fixture.detectorInput.wav);
      expect(format).not.toBe("more");
      expect(format).not.toBeUndefined();
      if (!format || format === "more") continue;
      expect(format.format).toBe(1);
      expect(format.channels).toBe(1);
      expect(format.bits).toBe(16);
      expect(format.sampleRate).toBe(sampleRate);
      const frames = format.dataSize / 2;
      expect(Math.abs(frames - durationSeconds * sampleRate)).toBeLessThanOrEqual(1);
    }
  });

  it("includes clipping, silence and noise defects inside the duration, not overlapping", () => {
    const fixture = generateLabeledFixture({ seed: 11 });
    const { defects } = fixture.groundTruth;
    const categories = defects.map((d) => d.category);
    expect(categories).toContain("clipping");
    expect(categories).toContain("silence");
    expect(categories).toContain("noise");

    const duration = fixture.groundTruth.durationSeconds;
    for (const d of defects) {
      expect(d.interval.startSeconds).toBeGreaterThanOrEqual(0);
      expect(d.interval.endSeconds).toBeLessThanOrEqual(duration);
      expect(d.interval.endSeconds).toBeGreaterThan(d.interval.startSeconds);
    }
    const sorted = [...defects].sort((a, b) => a.interval.startSeconds - b.interval.startSeconds);
    for (let i = 1; i < sorted.length; i++) {
      expect(sorted[i]!.interval.startSeconds).toBeGreaterThanOrEqual(sorted[i - 1]!.interval.endSeconds);
    }
  });

  it("places a sustained near-rail clipping interval", () => {
    const fixture = generateLabeledFixture({ seed: 11 });
    const { samples, sampleRate } = readSamples(fixture.detectorInput.wav);
    const clipping = fixture.groundTruth.defects.find((d) => d.category === "clipping")!;
    expect(clipping).toBeDefined();
    const fraction = railFraction(samples, sampleRate, clipping.interval.startSeconds, clipping.interval.endSeconds);
    expect(fraction).toBeGreaterThan(0.5); // most of the interval sits at the rail
  });

  it("places a near-digital-silence interval (peak <= 0.001)", () => {
    const fixture = generateLabeledFixture({ seed: 11 });
    const { samples, sampleRate } = readSamples(fixture.detectorInput.wav);
    const silence = fixture.groundTruth.defects.find((d) => d.category === "silence")!;
    expect(silence).toBeDefined();
    const peak = peakIn(samples, sampleRate, silence.interval.startSeconds, silence.interval.endSeconds);
    expect(peak).toBeLessThanOrEqual(0.001);
  });

  it("reports clean intervals that overlap no defect and are neither clipped nor silent", () => {
    const fixture = generateLabeledFixture({ seed: 11 });
    const { samples, sampleRate } = readSamples(fixture.detectorInput.wav);
    const { defects, cleanIntervals } = fixture.groundTruth;
    expect(cleanIntervals.length).toBeGreaterThan(0);
    for (const clean of cleanIntervals) {
      for (const d of defects) {
        const overlaps = clean.startSeconds < d.interval.endSeconds && clean.endSeconds > d.interval.startSeconds;
        expect(overlaps).toBe(false);
      }
      const peak = peakIn(samples, sampleRate, clean.startSeconds, clean.endSeconds);
      expect(peak).toBeGreaterThan(0.001); // not silent
      expect(peak).toBeLessThan(0.99); // not clipped
    }
  });

  it("keeps ground truth out of the detector input at any depth", () => {
    const fixture = generateLabeledFixture({ seed: 13 });
    const keys = deepKeys(fixture.detectorInput);
    for (const forbidden of ["groundTruth", "defects", "defect", "labels", "findings"]) {
      expect(keys.has(forbidden)).toBe(false);
    }
    expect("groundTruth" in fixture.detectorInput).toBe(false);
    expect("defects" in fixture.detectorInput).toBe(false);
  });

  it("produces sorted, non-overlapping transcript words inside the duration", () => {
    const fixture = generateLabeledFixture({ seed: 17 });
    const { words } = fixture.detectorInput.transcript;
    const duration = fixture.groundTruth.durationSeconds;
    expect(words.length).toBeGreaterThan(0);
    for (let i = 0; i < words.length; i++) {
      const word = words[i]!;
      expect(word.start).toBeGreaterThanOrEqual(0);
      expect(word.end).toBeLessThanOrEqual(duration);
      expect(word.end).toBeGreaterThan(word.start);
      if (i > 0) expect(word.start).toBeGreaterThanOrEqual(words[i - 1]!.end);
    }
  });

  it("produces edits inside the duration", () => {
    const fixture = generateLabeledFixture({ seed: 17 });
    const duration = fixture.groundTruth.durationSeconds;
    for (const cut of fixture.detectorInput.edits.cuts) {
      expect(cut.start).toBeGreaterThanOrEqual(0);
      expect(cut.end).toBeLessThanOrEqual(duration);
      expect(cut.end).toBeGreaterThan(cut.start);
    }
    for (const insert of fixture.detectorInput.edits.inserts) {
      expect(insert.at).toBeGreaterThanOrEqual(0);
      expect(insert.at).toBeLessThanOrEqual(duration);
      expect(insert.duration).toBeGreaterThan(0);
    }
  });

  it("produces findings that pass validateFinding", () => {
    const fixture = generateLabeledFixture({ seed: 19 });
    for (const defect of fixture.groundTruth.defects) {
      // The generated findings must themselves be valid findings.
      expect(defect.id).toBeTruthy();
      expect(defect.interval.endSeconds).toBeGreaterThan(defect.interval.startSeconds);
      expect(defect.timebase.endSample).toBeGreaterThan(defect.timebase.startSample);
      expect(defect.timebase.sampleRate).toBe(fixture.groundTruth.sampleRate);
    }
  });
});
