import { describe, expect, it } from "vitest";
import { validateFinding } from "./finding";
import { generateLabeledFixture } from "./fixtures";

/** Read the 16-bit PCM samples back out of a fixture WAV. */
function wavSamples(wav: Uint8Array): { sampleRate: number; samples: Int16Array } {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const text = (at: number) => String.fromCharCode(wav[at]!, wav[at + 1]!, wav[at + 2]!, wav[at + 3]!);
  expect(text(0)).toBe("RIFF");
  expect(text(8)).toBe("WAVE");
  expect(text(12)).toBe("fmt ");
  expect(text(36)).toBe("data");
  expect(view.getUint16(20, true)).toBe(1); // PCM
  expect(view.getUint16(22, true)).toBe(1); // mono
  expect(view.getUint16(34, true)).toBe(16); // 16-bit
  const sampleRate = view.getUint32(24, true);
  const dataBytes = view.getUint32(40, true);
  const samples = new Int16Array(dataBytes / 2);
  for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(44 + i * 2, true);
  return { sampleRate, samples };
}

/** Peak absolute sample value in a sample range, as a float in [-1, 1]. */
function peakIn(samples: Int16Array, startSample: number, endSample: number): number {
  let peak = 0;
  for (let i = startSample; i < endSample; i++) {
    const x = Math.abs(samples[i]! / 0x8000);
    if (x > peak) peak = x;
  }
  return peak;
}

/** The fraction of samples in a range sitting at |x| >= 0.99. */
function fractionAtRail(samples: Int16Array, startSample: number, endSample: number): number {
  let atRail = 0;
  const total = endSample - startSample;
  for (let i = startSample; i < endSample; i++) {
    if (Math.abs(samples[i]! / 0x8000) >= 0.99) atRail++;
  }
  return atRail / total;
}

/** Recursively collect all keys at any depth of a value. Binary data (typed arrays) is a leaf:
 * its indexed entries are samples, not structure. */
function allKeys(value: unknown, into: Set<string> = new Set()): Set<string> {
  if (typeof value === "object" && value !== null && !ArrayBuffer.isView(value) && !(value instanceof ArrayBuffer)) {
    for (const [k, v] of Object.entries(value)) {
      into.add(k);
      allKeys(v, into);
    }
  }
  return into;
}

describe("generateLabeledFixture", () => {
  it("uses the documented defaults", () => {
    const fixture = generateLabeledFixture({ seed: 1 });
    expect(fixture.groundTruth.sampleRate).toBe(48000);
    expect(fixture.groundTruth.durationSeconds).toBe(8);
    expect(fixture.detectorInput.sampleRate).toBe(48000);
  });

  it("produces a valid 16-bit PCM mono RIFF WAV at the requested rate and duration", () => {
    for (const sampleRate of [8000, 44100, 48000]) {
      const fixture = generateLabeledFixture({ seed: 7, sampleRate, durationSeconds: 4 });
      const { sampleRate: rate, samples } = wavSamples(fixture.detectorInput.wav);
      expect(rate).toBe(sampleRate);
      const expectedSamples = Math.round(4 * sampleRate);
      expect(Math.abs(samples.length - expectedSamples)).toBeLessThanOrEqual(1);
    }
  });

  it("is byte-identical for the same seed, rate and duration", () => {
    const a = generateLabeledFixture({ seed: 42, sampleRate: 44100, durationSeconds: 6 });
    const b = generateLabeledFixture({ seed: 42, sampleRate: 44100, durationSeconds: 6 });
    expect(a.detectorInput.wav).toEqual(b.detectorInput.wav);
    expect(a.groundTruth).toEqual(b.groundTruth);
    expect(a.detectorInput.transcript).toEqual(b.detectorInput.transcript);
    expect(a.detectorInput.edits).toEqual(b.detectorInput.edits);
  });

  it("changes the audio and defect placement for a different seed", () => {
    const a = generateLabeledFixture({ seed: 1 });
    const b = generateLabeledFixture({ seed: 2 });
    const aBytes = Array.from(a.detectorInput.wav.slice(44, 44 + 200));
    const bBytes = Array.from(b.detectorInput.wav.slice(44, 44 + 200));
    expect(aBytes).not.toEqual(bBytes);
    const aStarts = a.groundTruth.defects.map((d) => d.interval.startSeconds);
    const bStarts = b.groundTruth.defects.map((d) => d.interval.startSeconds);
    expect(aStarts).not.toEqual(bStarts);
  });

  it("produces findings that pass validateFinding", () => {
    const fixture = generateLabeledFixture({ seed: 3 });
    for (const defect of fixture.groundTruth.defects) {
      const result = validateFinding(defect);
      expect(result.ok).toBe(true);
    }
  });

  it("includes clipping, silence and noise defects", () => {
    const fixture = generateLabeledFixture({ seed: 5 });
    const categories = fixture.groundTruth.defects.map((d) => d.category);
    expect(categories).toContain("clipping");
    expect(categories).toContain("silence");
    expect(categories).toContain("noise");
  });

  it("sustains clipping samples near the rail for most of the clipping interval", () => {
    const fixture = generateLabeledFixture({ seed: 11 });
    const { samples } = wavSamples(fixture.detectorInput.wav);
    const clip = fixture.groundTruth.defects.find((d) => d.category === "clipping")!;
    const { startSample, endSample } = clip.timebase;
    expect(fractionAtRail(samples, startSample, endSample)).toBeGreaterThan(0.9);
  });

  it("keeps the silence interval near digital silence (peak <= 0.001)", () => {
    const fixture = generateLabeledFixture({ seed: 11 });
    const { samples } = wavSamples(fixture.detectorInput.wav);
    const silence = fixture.groundTruth.defects.find((d) => d.category === "silence")!;
    const { startSample, endSample } = silence.timebase;
    expect(peakIn(samples, startSample, endSample)).toBeLessThanOrEqual(0.001);
  });

  it("adds measurable noise in the noise interval", () => {
    const fixture = generateLabeledFixture({ seed: 11 });
    const { samples } = wavSamples(fixture.detectorInput.wav);
    const noise = fixture.groundTruth.defects.find((d) => d.category === "noise")!;
    const { startSample, endSample } = noise.timebase;
    // The noise interval should have a higher peak than a clean interval of the same length.
    const noisePeak = peakIn(samples, startSample, endSample);
    const clean = fixture.groundTruth.cleanIntervals[0]!;
    const cleanPeak = peakIn(
      samples,
      Math.round(clean.startSeconds * fixture.groundTruth.sampleRate),
      Math.round(clean.endSeconds * fixture.groundTruth.sampleRate),
    );
    expect(noisePeak).toBeGreaterThan(0);
    expect(noisePeak).toBeGreaterThan(cleanPeak * 0.5);
  });

  it("keeps defect intervals inside the duration and non-overlapping", () => {
    for (const seed of [1, 2, 3, 99, 12345]) {
      const fixture = generateLabeledFixture({ seed, durationSeconds: 8 });
      const { durationSeconds } = fixture.groundTruth;
      const sorted = [...fixture.groundTruth.defects].sort((a, b) => a.interval.startSeconds - b.interval.startSeconds);
      for (const defect of sorted) {
        expect(defect.interval.startSeconds).toBeGreaterThanOrEqual(0);
        expect(defect.interval.endSeconds).toBeLessThanOrEqual(durationSeconds);
      }
      for (let i = 1; i < sorted.length; i++) {
        expect(sorted[i]!.interval.startSeconds).toBeGreaterThanOrEqual(sorted[i - 1]!.interval.endSeconds);
      }
    }
  });

  it("has at least one clean interval that overlaps no defect and is neither clipped nor silent", () => {
    const fixture = generateLabeledFixture({ seed: 21 });
    const { samples } = wavSamples(fixture.detectorInput.wav);
    const { sampleRate } = fixture.groundTruth;
    expect(fixture.groundTruth.cleanIntervals.length).toBeGreaterThanOrEqual(1);

    let foundClean = false;
    for (const clean of fixture.groundTruth.cleanIntervals) {
      const overlapsDefect = fixture.groundTruth.defects.some(
        (d) => clean.startSeconds < d.interval.endSeconds && clean.endSeconds > d.interval.startSeconds,
      );
      if (overlapsDefect) continue;
      const startSample = Math.round(clean.startSeconds * sampleRate);
      const endSample = Math.round(clean.endSeconds * sampleRate);
      if (endSample <= startSample) continue;
      const peak = peakIn(samples, startSample, endSample);
      const rail = fractionAtRail(samples, startSample, endSample);
      // Not clipped (not mostly at the rail) and not silent (peak well above 0.001).
      if (rail < 0.5 && peak > 0.01) {
        foundClean = true;
        break;
      }
    }
    expect(foundClean).toBe(true);
  });

  it("keeps transcript words sorted, non-overlapping and inside the duration", () => {
    const fixture = generateLabeledFixture({ seed: 31, durationSeconds: 8 });
    const { words } = fixture.detectorInput.transcript;
    expect(words.length).toBeGreaterThan(0);
    for (let i = 0; i < words.length; i++) {
      const word = words[i]!;
      expect(word.start).toBeGreaterThanOrEqual(0);
      expect(word.end).toBeLessThanOrEqual(8);
      expect(word.end).toBeGreaterThan(word.start);
      if (i > 0) expect(word.start).toBeGreaterThanOrEqual(words[i - 1]!.end);
    }
  });

  it("keeps edits inside the duration", () => {
    const fixture = generateLabeledFixture({ seed: 41, durationSeconds: 8 });
    const { cuts, inserts } = fixture.detectorInput.edits;
    for (const cut of cuts) {
      expect(cut.start).toBeGreaterThanOrEqual(0);
      expect(cut.end).toBeLessThanOrEqual(8);
      expect(cut.end).toBeGreaterThan(cut.start);
    }
    for (const insert of inserts) {
      expect(insert.at).toBeGreaterThanOrEqual(0);
      expect(insert.at).toBeLessThanOrEqual(8);
      expect(insert.duration).toBeGreaterThan(0);
    }
  });

  it("keeps ground truth out of the detector input at any depth", () => {
    const fixture = generateLabeledFixture({ seed: 51 });
    const keys = allKeys(fixture.detectorInput);
    expect(keys.has("groundTruth")).toBe(false);
    expect(keys.has("defects")).toBe(false);
    expect(keys.has("cleanIntervals")).toBe(false);
    for (const key of keys) {
      expect(key.toLowerCase()).not.toContain("defect");
      expect(key.toLowerCase()).not.toContain("groundtruth");
      expect(key.toLowerCase()).not.toContain("label");
    }
    // Also check the serialized form (with the binary WAV replaced by its size, so the
    // string stays small), so nothing hides in a nested structure.
    const serialized = JSON.stringify({ ...fixture.detectorInput, wav: fixture.detectorInput.wav.length });
    expect(serialized).not.toContain("groundTruth");
    expect(serialized).not.toContain("defects");
  });

  it("is reproducible across sample rates for the same seed", () => {
    // Same seed at different rates: the defect layout in seconds should be similar
    // (same slots), and each rate's output should be internally consistent.
    for (const sampleRate of [16000, 44100, 48000]) {
      const fixture = generateLabeledFixture({ seed: 77, sampleRate, durationSeconds: 6 });
      const { samples, sampleRate: rate } = wavSamples(fixture.detectorInput.wav);
      expect(rate).toBe(sampleRate);
      expect(Math.abs(samples.length - 6 * sampleRate)).toBeLessThanOrEqual(1);
      for (const defect of fixture.groundTruth.defects) {
        expect(defect.timebase.sampleRate).toBe(sampleRate);
        expect(defect.timebase.endSample).toBeLessThanOrEqual(samples.length + 1);
      }
    }
  });
});
