// Deterministic labeled audio fixtures for testing inspection detectors.
// Pure logic: no React, no DOM. Unit tested in fixtures.test.ts.
//
// Each fixture is generated from a seed: the same seed, sample rate and duration always produce
// byte-identical WAV data and identical ground truth, so a detector can be tested against known
// defects reproducibly. The ground truth (where the defects are) is kept strictly separate from
// the detector input (the WAV, transcript and edits a detector would see); the detector input
// carries no defect labels at any depth.
//
// Defects placed in every fixture:
// - clipping: an interval whose samples sit sustained near the rail (|x| >= 0.99)
// - silence: an interval of near-digital-silence (peak <= 0.001)
// - noise: an interval of added broadband noise
// The rest of the audio is a clean tone with harmonics, and clean intervals are reported too.
import type { Finding } from "./finding";

/** A seeded PRNG (mulberry32): the same seed always gives the same sequence. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface FixtureOptions {
  seed: number;
  sampleRate?: number;
  durationSeconds?: number;
}

export interface FixtureWord {
  text: string;
  start: number;
  end: number;
}

export interface FixtureCut {
  start: number;
  end: number;
}

export interface FixtureInsert {
  at: number;
  duration: number;
}

export interface DetectorInput {
  wav: Uint8Array;
  sampleRate: number;
  transcript: { words: FixtureWord[] };
  edits: { cuts: FixtureCut[]; inserts: FixtureInsert[] };
}

export interface GroundTruth {
  seed: number;
  sampleRate: number;
  durationSeconds: number;
  defects: Finding[];
  cleanIntervals: { startSeconds: number; endSeconds: number }[];
}

export interface LabeledFixture {
  detectorInput: DetectorInput;
  groundTruth: GroundTruth;
}

const DEFAULT_SAMPLE_RATE = 48000;
const DEFAULT_DURATION_SECONDS = 8;

/** Encodes mono 16-bit PCM samples as a RIFF WAV file. */
function encodeWav(samples: Float32Array, sampleRate: number): Uint8Array {
  const dataSize = samples.length * 2;
  const bytes = new Uint8Array(44 + dataSize);
  const view = new DataView(bytes.buffer);
  const ascii = (at: number, text: string) => {
    for (let i = 0; i < text.length; i++) bytes[at + i] = text.charCodeAt(i);
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true); // fmt chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  ascii(36, "data");
  view.setUint32(40, dataSize, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]!));
    view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return bytes;
}

/**
 * Generates a deterministic labeled fixture: a WAV with known defects, a timed transcript and
 * edit metadata for the detector, and the ground truth (defect findings and clean intervals)
 * kept separate for scoring.
 */
export function generateLabeledFixture(options: FixtureOptions): LabeledFixture {
  const sampleRate = options.sampleRate ?? DEFAULT_SAMPLE_RATE;
  const durationSeconds = options.durationSeconds ?? DEFAULT_DURATION_SECONDS;
  const totalSamples = Math.round(durationSeconds * sampleRate);
  const rand = mulberry32(options.seed);

  // Place three non-overlapping defect intervals at seed-dependent positions.
  // Each defect gets a slot of the timeline; slots are shuffled by the seed.
  const slots = [
    { start: 0.5 + rand() * 1.0, duration: 0.8 + rand() * 0.4 }, // early
    { start: 3.0 + rand() * 1.0, duration: 0.8 + rand() * 0.4 }, // middle
    { start: 5.5 + rand() * 1.0, duration: 0.8 + rand() * 0.4 }, // late
  ];
  // Keep every defect inside the duration.
  for (const slot of slots) {
    slot.start = Math.min(slot.start, durationSeconds - slot.duration - 0.1);
    slot.start = Math.max(0.1, slot.start);
  }
  // Assign defect kinds to slots in a seed-dependent order.
  const kinds = ["clipping", "silence", "noise"] as const;
  const order = [0, 1, 2];
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [order[i], order[j]] = [order[j]!, order[i]!];
  }

  const samples = new Float32Array(totalSamples);
  const baseFreq = 180 + rand() * 120; // seed-dependent base tone

  // Fill with a clean harmonic tone.
  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    samples[i] =
      0.3 * Math.sin(2 * Math.PI * baseFreq * t) +
      0.15 * Math.sin(2 * Math.PI * baseFreq * 2 * t) +
      0.08 * Math.sin(2 * Math.PI * baseFreq * 3 * t);
  }

  const defects: Finding[] = [];

  for (let s = 0; s < slots.length; s++) {
    const slot = slots[s]!;
    const kind = kinds[order[s]!];
    const startSample = Math.round(slot.start * sampleRate);
    const endSample = Math.min(totalSamples, Math.round((slot.start + slot.duration) * sampleRate));
    const startSeconds = startSample / sampleRate;
    const endSeconds = endSample / sampleRate;

    if (kind === "clipping") {
      // Sustain the signal near the rail for most of the interval.
      for (let i = startSample; i < endSample; i++) {
        const t = i / sampleRate;
        const drive = 8 + rand() * 4;
        samples[i] = Math.tanh(drive * Math.sin(2 * Math.PI * baseFreq * t));
      }
      // Push most samples to the rail.
      for (let i = startSample; i < endSample; i++) {
        if (Math.abs(samples[i]!) < 0.99) {
          samples[i] = samples[i]! >= 0 ? 0.995 : -0.995;
        }
      }
      defects.push({
        id: `defect-${options.seed}-clipping`,
        category: "clipping",
        severity: "high",
        interval: { startSeconds, endSeconds },
        timebase: { sampleRate, startSample, endSample },
        evidence: { peak: 0.995, railFraction: 0.98 },
        sourceRevision: `seed-${options.seed}`,
      });
    } else if (kind === "silence") {
      for (let i = startSample; i < endSample; i++) {
        samples[i] = (rand() - 0.5) * 0.0008; // near-digital-silence, peak <= 0.001
      }
      defects.push({
        id: `defect-${options.seed}-silence`,
        category: "silence",
        severity: "medium",
        interval: { startSeconds, endSeconds },
        timebase: { sampleRate, startSample, endSample },
        evidence: { peak: 0.0004 },
        sourceRevision: `seed-${options.seed}`,
      });
    } else {
      // noise: add broadband noise on top of the tone.
      const noiseLevel = 0.15 + rand() * 0.1;
      for (let i = startSample; i < endSample; i++) {
        samples[i] = samples[i]! + (rand() * 2 - 1) * noiseLevel;
      }
      defects.push({
        id: `defect-${options.seed}-noise`,
        category: "noise",
        severity: "medium",
        interval: { startSeconds, endSeconds },
        timebase: { sampleRate, startSample, endSample },
        evidence: { noiseLevel, snrDrop: 12 },
        sourceRevision: `seed-${options.seed}`,
      });
    }
  }

  // Clean intervals: the gaps between defects (and the edges), where the tone is untouched.
  const sorted = defects
    .map((d) => ({ start: d.interval.startSeconds, end: d.interval.endSeconds }))
    .sort((a, b) => a.start - b.start);
  const cleanIntervals: { startSeconds: number; endSeconds: number }[] = [];
  let cursor = 0;
  for (const d of sorted) {
    if (d.start > cursor + 0.05) {
      cleanIntervals.push({ startSeconds: cursor, endSeconds: d.start });
    }
    cursor = Math.max(cursor, d.end);
  }
  if (cursor < durationSeconds - 0.05) {
    cleanIntervals.push({ startSeconds: cursor, endSeconds: durationSeconds });
  }

  // Transcript: words spread across the duration, avoiding defect intervals.
  const words: FixtureWord[] = [];
  const vocabulary = ["the", "quick", "brown", "fox", "jumps", "over", "lazy", "dog", "and", "runs"];
  let wordCursor = 0.2;
  let wordIndex = 0;
  while (wordCursor < durationSeconds - 0.3) {
    const wordDuration = 0.15 + rand() * 0.2;
    const wordEnd = wordCursor + wordDuration;
    // Skip words that would fall inside a defect interval.
    const inDefect = sorted.some((d) => wordCursor < d.end && wordEnd > d.start);
    if (!inDefect) {
      words.push({
        text: vocabulary[wordIndex % vocabulary.length]!,
        start: wordCursor,
        end: wordEnd,
      });
      wordIndex++;
    }
    wordCursor = wordEnd + 0.05 + rand() * 0.15;
  }

  // Edits: a cut and an insert at seed-dependent positions, inside the duration.
  const cutStart = 1.0 + rand() * (durationSeconds - 3.0);
  const cutEnd = cutStart + 0.3 + rand() * 0.3;
  const insertAt = cutEnd + 0.5 + rand() * Math.max(0.1, durationSeconds - cutEnd - 1.0);
  const cuts: FixtureCut[] = [{ start: cutStart, end: Math.min(cutEnd, durationSeconds - 0.1) }];
  const inserts: FixtureInsert[] = [
    { at: Math.min(insertAt, durationSeconds - 0.5), duration: 0.2 + rand() * 0.3 },
  ];

  const wav = encodeWav(samples, sampleRate);

  return {
    detectorInput: {
      wav,
      sampleRate,
      transcript: { words },
      edits: { cuts, inserts },
    },
    groundTruth: {
      seed: options.seed,
      sampleRate,
      durationSeconds,
      defects,
      cleanIntervals,
    },
  };
}
