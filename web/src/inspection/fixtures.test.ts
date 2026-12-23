import { describe, expect, it } from "vitest";
import { parseFinding, serializeFinding, validateFinding } from "./finding";
import type { Finding } from "./finding";
import { generateLabeledFixture } from "./fixtures";
import type { LabeledFixture } from "./fixtures";

/** Reads a 16-bit PCM mono WAV back into its header fields and samples. */
function decodeWav(wav: Uint8Array) {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const ascii = (at: number, length: number) =>
    String.fromCharCode(...Array.from({ length }, (_, i) => wav[at + i]!));
  const dataSize = view.getUint32(40, true);
  const count = dataSize / 2;
  const samples = new Int16Array(count);
  for (let i = 0; i < count; i++) samples[i] = view.getInt16(44 + i * 2, true);
  return {
    riff: ascii(0, 4),
    wave: ascii(8, 4),
    fmt: ascii(12, 4),
    data: ascii(36, 4),
    riffSize: view.getUint32(4, true),
    fmtSize: view.getUint32(16, true),
    audioFormat: view.getUint16(20, true),
    channels: view.getUint16(22, true),
    sampleRate: view.getUint32(24, true),
    byteRate: view.getUint32(28, true),
    blockAlign: view.getUint16(32, true),
    bitsPerSample: view.getUint16(34, true),
    dataSize,
    samples,
  };
}

/** Peak and RMS of a sample range, normalized so full scale is 1. */
function stats(samples: Int16Array, from: number, to: number) {
  let peak = 0;
  let sum = 0;
  for (let i = from; i < to; i++) {
    const x = Math.abs(samples[i]!) / 32768;
    if (x > peak) peak = x;
    sum += x * x;
  }
  return { peak, rms: Math.sqrt(sum / Math.max(1, to - from)) };
}

function defectsOf(fixture: LabeledFixture, category: string): Finding[] {
  return fixture.groundTruth.defects.filter((d) => d.category === category);
}

function overlaps(a: { startSeconds: number; endSeconds: number }, b: { startSeconds: number; endSeconds: number }) {
  return a.startSeconds < b.endSeconds && b.startSeconds < a.endSeconds;
}

/** Every key at any depth of the detector input, so no label can hide inside it. */
function keysDeep(value: unknown, seen: string[] = []): string[] {
  if (typeof value !== "object" || value === null) return seen;
  if (value instanceof Uint8Array) return seen;
  for (const [key, child] of Object.entries(value)) {
    seen.push(key);
    keysDeep(child, seen);
  }
  return seen;
}

describe("generateLabeledFixture defaults", () => {
  const fixture = generateLabeledFixture({ seed: 1 });
  const wav = decodeWav(fixture.detectorInput.wav);

  it("is 48000 Hz and 8 seconds by default", () => {
    expect(fixture.detectorInput.sampleRate).toBe(48000);
    expect(fixture.groundTruth.sampleRate).toBe(48000);
    expect(fixture.groundTruth.durationSeconds).toBe(8);
    expect(wav.sampleRate).toBe(48000);
  });

  it("writes a 16-bit PCM mono RIFF with the requested duration to within one sample", () => {
    expect(wav.riff).toBe("RIFF");
    expect(wav.wave).toBe("WAVE");
    expect(wav.fmt).toBe("fmt ");
    expect(wav.data).toBe("data");
    expect(wav.audioFormat).toBe(1);
    expect(wav.channels).toBe(1);
    expect(wav.bitsPerSample).toBe(16);
    expect(wav.blockAlign).toBe(2);
    expect(wav.byteRate).toBe(48000 * 2);
    expect(wav.fmtSize).toBe(16);
    expect(wav.dataSize).toBe(wav.samples.length * 2);
    expect(wav.riffSize).toBe(36 + wav.dataSize);
    expect(fixture.detectorInput.wav.length).toBe(44 + wav.dataSize);
    const duration = wav.samples.length / wav.sampleRate;
    expect(Math.abs(duration - 8) * 48000).toBeLessThanOrEqual(1);
  });
});

describe("reproducibility", () => {
  it("gives byte-identical WAV and identical ground truth for the same seed, rate and duration", () => {
    for (const options of [
      { seed: 7, sampleRate: 48000, durationSeconds: 8 },
      { seed: 7, sampleRate: 44100, durationSeconds: 3.5 },
      { seed: 12345, sampleRate: 8000, durationSeconds: 2 },
    ]) {
      const a = generateLabeledFixture(options);
      const b = generateLabeledFixture(options);
      expect(a.detectorInput.wav).toEqual(b.detectorInput.wav);
      expect(a.groundTruth).toEqual(b.groundTruth);
      expect(a.detectorInput.transcript).toEqual(b.detectorInput.transcript);
      expect(a.detectorInput.edits).toEqual(b.detectorInput.edits);
    }
  });

  it("changes the audio and the defect placement when the seed changes", () => {
    const a = generateLabeledFixture({ seed: 1 });
    const b = generateLabeledFixture({ seed: 2 });
    expect(a.detectorInput.wav).not.toEqual(b.detectorInput.wav);
    const placement = (f: LabeledFixture) =>
      f.groundTruth.defects.map((d) => `${d.category}:${d.timebase.startSample}-${d.timebase.endSample}`);
    expect(placement(a)).not.toEqual(placement(b));
  });

  it("produces distinct audio across several seeds", () => {
    const wavs = [1, 2, 3, 4, 5].map((seed) => generateLabeledFixture({ seed }).detectorInput.wav);
    for (let i = 0; i < wavs.length; i++) {
      for (let j = i + 1; j < wavs.length; j++) {
        expect(wavs[i]).not.toEqual(wavs[j]);
      }
    }
  });
});

describe("ground truth against the audio", () => {
  const cases = [
    { seed: 1, sampleRate: 48000, durationSeconds: 8 },
    { seed: 42, sampleRate: 44100, durationSeconds: 8 },
    { seed: 99, sampleRate: 16000, durationSeconds: 5 },
    { seed: 2024, sampleRate: 8000, durationSeconds: 4 },
    { seed: 7, sampleRate: 48000, durationSeconds: 1.5 },
  ];

  it("holds at every seed, sample rate and duration tried", () => {
    for (const options of cases) {
      const fixture = generateLabeledFixture(options);
      const { groundTruth, detectorInput } = fixture;
      const wav = decodeWav(detectorInput.wav);
      const duration = groundTruth.durationSeconds;

      expect(wav.sampleRate).toBe(options.sampleRate);
      expect(Math.abs(wav.samples.length / wav.sampleRate - duration) * wav.sampleRate).toBeLessThanOrEqual(1);

      // Every defect is a valid finding, inside the duration, and they do not overlap.
      expect(groundTruth.defects.length).toBeGreaterThanOrEqual(3);
      for (const defect of groundTruth.defects) {
        const result = validateFinding(defect);
        expect(result.ok).toBe(true);
        const parsed = parseFinding(serializeFinding(defect));
        expect(parsed.ok).toBe(true);
        if (parsed.ok) expect(parsed.finding).toEqual(defect);
        expect(defect.interval.startSeconds).toBeGreaterThanOrEqual(0);
        expect(defect.interval.endSeconds).toBeLessThanOrEqual(duration + 1e-9);
        expect(defect.timebase.endSample).toBeLessThanOrEqual(wav.samples.length);
      }
      for (let i = 0; i < groundTruth.defects.length; i++) {
        for (let j = i + 1; j < groundTruth.defects.length; j++) {
          expect(overlaps(groundTruth.defects[i]!.interval, groundTruth.defects[j]!.interval)).toBe(false);
        }
      }

      // The required defect categories are present.
      expect(defectsOf(fixture, "clipping").length).toBeGreaterThanOrEqual(1);
      expect(defectsOf(fixture, "silence").length).toBeGreaterThanOrEqual(1);
      expect(defectsOf(fixture, "noise").length).toBeGreaterThanOrEqual(1);

      // Clipping: sustained near the rail for most of the interval.
      for (const clipping of defectsOf(fixture, "clipping")) {
        const { startSample, endSample } = clipping.timebase;
        let atRail = 0;
        for (let i = startSample; i < endSample; i++) {
          if (Math.abs(wav.samples[i]!) / 32768 >= 0.99) atRail++;
        }
        expect(atRail / (endSample - startSample)).toBeGreaterThan(0.5);
      }

      // Silence: near-digital-silence over the whole interval.
      for (const silence of defectsOf(fixture, "silence")) {
        const { startSample, endSample } = silence.timebase;
        const { peak } = stats(wav.samples, startSample, endSample);
        expect(peak).toBeLessThanOrEqual(0.001);
      }

      // Clean intervals: no overlap with any defect, and the audio there is neither
      // clipped nor silent.
      expect(groundTruth.cleanIntervals.length).toBeGreaterThanOrEqual(1);
      let cleanControls = 0;
      for (const clean of groundTruth.cleanIntervals) {
        expect(clean.startSeconds).toBeGreaterThanOrEqual(0);
        expect(clean.endSeconds).toBeLessThanOrEqual(duration + 1e-9);
        expect(clean.endSeconds).toBeGreaterThan(clean.startSeconds);
        for (const defect of groundTruth.defects) {
          expect(overlaps(clean, defect.interval)).toBe(false);
        }
        const from = Math.round(clean.startSeconds * wav.sampleRate);
        const to = Math.round(clean.endSeconds * wav.sampleRate);
        const { peak } = stats(wav.samples, from, to);
        if (peak < 0.99 && peak > 0.001) cleanControls++;
      }
      expect(cleanControls).toBeGreaterThanOrEqual(1);

      // The noise interval is clearly louder than the clean background.
      for (const noise of defectsOf(fixture, "noise")) {
        const noiseStats = stats(wav.samples, noise.timebase.startSample, noise.timebase.endSample);
        const clean = groundTruth.cleanIntervals[0]!;
        const cleanStats = stats(
          wav.samples,
          Math.round(clean.startSeconds * wav.sampleRate),
          Math.round(clean.endSeconds * wav.sampleRate),
        );
        expect(noiseStats.rms).toBeGreaterThan(cleanStats.rms);
      }
    }
  });
});

describe("detector input", () => {
  const fixture = generateLabeledFixture({ seed: 3, sampleRate: 16000, durationSeconds: 6 });

  it("keeps ground truth out of the detector input at any depth", () => {
    const keys = keysDeep(fixture.detectorInput);
    for (const key of keys) {
      expect(key.toLowerCase()).not.toMatch(/groundtruth|defect|label/);
    }
    expect("groundTruth" in fixture.detectorInput).toBe(false);
    expect("defects" in fixture.detectorInput).toBe(false);
    expect(fixture.detectorInput.wav).toBeInstanceOf(Uint8Array);
  });

  it("has sorted, non-overlapping words inside the duration", () => {
    const { words } = fixture.detectorInput.transcript;
    const duration = fixture.groundTruth.durationSeconds;
    expect(words.length).toBeGreaterThan(0);
    for (let i = 0; i < words.length; i++) {
      const word = words[i]!;
      expect(word.text.length).toBeGreaterThan(0);
      expect(word.start).toBeGreaterThanOrEqual(0);
      expect(word.end).toBeGreaterThan(word.start);
      expect(word.end).toBeLessThanOrEqual(duration + 1e-9);
      if (i > 0) {
        expect(word.start).toBeGreaterThanOrEqual(words[i - 1]!.start);
        expect(word.start).toBeGreaterThanOrEqual(words[i - 1]!.end);
      }
    }
  });

  it("has cuts and inserts inside the duration", () => {
    const { cuts, inserts } = fixture.detectorInput.edits;
    const duration = fixture.groundTruth.durationSeconds;
    expect(cuts.length).toBeGreaterThanOrEqual(1);
    expect(inserts.length).toBeGreaterThanOrEqual(1);
    for (const cut of cuts) {
      expect(cut.start).toBeGreaterThanOrEqual(0);
      expect(cut.end).toBeGreaterThan(cut.start);
      expect(cut.end).toBeLessThanOrEqual(duration + 1e-9);
    }
    for (const insert of inserts) {
      expect(insert.at).toBeGreaterThanOrEqual(0);
      expect(insert.duration).toBeGreaterThan(0);
      expect(insert.at + insert.duration).toBeLessThanOrEqual(duration + 1e-9);
    }
  });
});
