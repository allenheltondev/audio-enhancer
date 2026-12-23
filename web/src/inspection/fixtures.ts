// Deterministic labeled audio fixtures for benchmarking inspectors. A fixture pairs a WAV file
// with the ground truth about what is wrong in it, so a detector can be scored against known
// defect intervals. The ground truth stays strictly separate from the detector's inputs: the
// detector sees only the WAV, a transcript and edit metadata, never the defect labels.
//
// Everything derives from the seed through a small PRNG, so the same seed, sample rate and
// duration always produce a byte-identical WAV and identical ground truth, on any platform.
// Pure: no DOM, no network, no clock. Unit tested in fixtures.test.ts.
import type { Finding } from "./finding";

/** A word in the fixture's timed transcript. */
export interface FixtureWord {
  text: string;
  start: number;
  end: number;
}

/** Edit metadata in the fixture: ranges cut from the source and silences inserted. */
export interface FixtureEdits {
  cuts: { start: number; end: number }[];
  inserts: { at: number; duration: number }[];
}

/** What the detector is allowed to see. No ground truth, no defect labels, at any depth. */
export interface DetectorInput {
  wav: Uint8Array;
  sampleRate: number;
  transcript: { words: FixtureWord[] };
  edits: FixtureEdits;
}

/** What the fixture knows about its own defects, kept away from the detector. */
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

export interface FixtureOptions {
  seed: number;
  sampleRate?: number;
  durationSeconds?: number;
}

const DEFAULT_SAMPLE_RATE = 48000;
const DEFAULT_DURATION_SECONDS = 8;

// ---------------------------------------------------------------------------------------------
// PRNG: mulberry32. Small, fast, and identical across platforms, which is what reproducibility
// across seeds and sample rates needs.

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

// ---------------------------------------------------------------------------------------------
// WAV writing: 16-bit PCM mono RIFF, the same format the recorder produces.

function wavBytes(samples: Float32Array, sampleRate: number): Uint8Array {
  const dataBytes = samples.length * 2;
  const out = new Uint8Array(44 + dataBytes);
  const view = new DataView(out.buffer);
  const text = (at: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(at + i, value.charCodeAt(i));
  };
  text(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < samples.length; i++) {
    const x = Math.max(-1, Math.min(1, samples[i]!));
    view.setInt16(44 + i * 2, Math.round(x < 0 ? x * 0x8000 : x * 0x7fff), true);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Signal synthesis.

/** A speech-like base signal: a few harmonics with a slow amplitude envelope, plus a little
 * seeded jitter so different seeds sound different even outside the defect intervals. */
function baseSignal(totalSamples: number, sampleRate: number, rand: () => number): Float32Array {
  const samples = new Float32Array(totalSamples);
  const f0 = 110 + rand() * 90; // fundamental, 110-200 Hz
  const harmonics = [1, 2, 3, 4].map((h) => ({ freq: f0 * h, amp: 0.3 / h, phase: rand() * Math.PI * 2 }));
  const wobbleFreq = 0.5 + rand() * 2;
  const wobblePhase = rand() * Math.PI * 2;
  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    const envelope = 0.35 + 0.25 * Math.sin(2 * Math.PI * wobbleFreq * t + wobblePhase);
    let x = 0;
    for (const h of harmonics) x += h.amp * Math.sin(2 * Math.PI * h.freq * t + h.phase);
    samples[i] = x * envelope * 0.5;
  }
  return samples;
}

/** Sustain a section at the rail so most of its samples sit at |x| >= 0.99 (clipping). */
function applyClipping(samples: Float32Array, startSample: number, endSample: number): void {
  for (let i = startSample; i < endSample; i++) {
    samples[i] = i % 2 === 0 ? 0.999 : -0.999;
  }
}

/** Drop a section to near-digital silence (peak <= 0.001). */
function applySilence(samples: Float32Array, startSample: number, endSample: number): void {
  for (let i = startSample; i < endSample; i++) {
    samples[i] = 0.0005 * Math.sin(i * 0.01);
  }
}

/** Add seeded white noise to a section. */
function applyNoise(samples: Float32Array, startSample: number, endSample: number, rand: () => number): void {
  for (let i = startSample; i < endSample; i++) {
    samples[i] = samples[i]! + (rand() * 2 - 1) * 0.08;
  }
}

// ---------------------------------------------------------------------------------------------
// Transcript and edits.

const WORD_POOL = ["the", "a", "of", "and", "to", "in", "is", "it", "that", "this", "for", "on", "with", "as", "was"];

/** Timed words spread across the duration: sorted, non-overlapping, inside the duration. */
function makeTranscript(durationSeconds: number, rand: () => number): FixtureWord[] {
  const words: FixtureWord[] = [];
  let t = 0.2 + rand() * 0.3;
  while (t < durationSeconds - 0.5) {
    const duration = 0.15 + rand() * 0.35;
    const gap = 0.05 + rand() * 0.25;
    if (t + duration > durationSeconds - 0.1) break;
    words.push({
      text: WORD_POOL[Math.floor(rand() * WORD_POOL.length)]!,
      start: round3(t),
      end: round3(t + duration),
    });
    t += duration + gap;
  }
  return words;
}

/** Edit metadata inside the duration: one cut and one insert, placed clear of the transcript's
 * first and last word so the fixture stays easy to reason about. */
function makeEdits(durationSeconds: number, rand: () => number): FixtureEdits {
  const cutStart = round3(durationSeconds * (0.1 + rand() * 0.15));
  const cutEnd = round3(cutStart + 0.2 + rand() * 0.3);
  const insertAt = round3(durationSeconds * (0.6 + rand() * 0.2));
  return {
    cuts: [{ start: cutStart, end: Math.min(cutEnd, round3(durationSeconds - 0.1)) }],
    inserts: [{ at: Math.min(insertAt, round3(durationSeconds - 0.2)), duration: round3(0.3 + rand() * 0.4) }],
  };
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

// ---------------------------------------------------------------------------------------------
// Fixture assembly.

/**
 * Generate a labeled fixture. Same seed, sample rate and duration give a byte-identical WAV and
 * identical ground truth; a different seed changes the audio and the defect placement.
 *
 * Defect intervals are laid out in fixed slots across the duration (clipping, silence, noise,
 * each in its own third), with the seed choosing the exact position inside the slot. The slots
 * never overlap, and the gaps between them are the clean intervals.
 */
export function generateLabeledFixture(options: FixtureOptions): LabeledFixture {
  const sampleRate = options.sampleRate ?? DEFAULT_SAMPLE_RATE;
  const durationSeconds = options.durationSeconds ?? DEFAULT_DURATION_SECONDS;
  const totalSamples = Math.round(durationSeconds * sampleRate);
  const rand = mulberry32(options.seed);

  const samples = baseSignal(totalSamples, sampleRate, rand);

  // Three defect slots, each a third of the duration, so defects can never overlap.
  const slot = durationSeconds / 3;
  const defectDuration = Math.min(0.5, slot * 0.4);

  const defectAt = (slotIndex: number): { startSeconds: number; endSeconds: number; startSample: number; endSample: number } => {
    const slotStart = slotIndex * slot;
    const offset = rand() * (slot - defectDuration - 0.2) + 0.1;
    const startSeconds = round3(slotStart + offset);
    const endSeconds = round3(startSeconds + defectDuration);
    return {
      startSeconds,
      endSeconds,
      startSample: Math.round(startSeconds * sampleRate),
      endSample: Math.round(endSeconds * sampleRate),
    };
  };

  const clip = defectAt(0);
  const silence = defectAt(1);
  const noise = defectAt(2);

  applyClipping(samples, clip.startSample, clip.endSample);
  applySilence(samples, silence.startSample, silence.endSample);
  applyNoise(samples, noise.startSample, noise.endSample, rand);

  const defects: Finding[] = [
    {
      id: `clip-${options.seed}`,
      category: "clipping",
      severity: "high",
      interval: { startSeconds: clip.startSeconds, endSeconds: clip.endSeconds },
      timebase: { sampleRate, startSample: clip.startSample, endSample: clip.endSample },
      evidence: { peak: 0.999, sustained: true },
      sourceRevision: `fixture-${options.seed}`,
    },
    {
      id: `silence-${options.seed}`,
      category: "silence",
      severity: "medium",
      interval: { startSeconds: silence.startSeconds, endSeconds: silence.endSeconds },
      timebase: { sampleRate, startSample: silence.startSample, endSample: silence.endSample },
      evidence: { peak: 0.0005 },
      sourceRevision: `fixture-${options.seed}`,
    },
    {
      id: `noise-${options.seed}`,
      category: "noise",
      severity: "low",
      interval: { startSeconds: noise.startSeconds, endSeconds: noise.endSeconds },
      timebase: { sampleRate, startSample: noise.startSample, endSample: noise.endSample },
      evidence: { rms: 0.046 },
      sourceRevision: `fixture-${options.seed}`,
    },
  ];

  // Clean intervals: the gaps between defect slots, minus the defects themselves. The first clean
  // interval starts at 0 and the last ends at the duration, so at least one clean interval always
  // exists and overlaps no defect.
  const sorted = [...defects].sort((a, b) => a.interval.startSeconds - b.interval.startSeconds);
  const cleanIntervals: { startSeconds: number; endSeconds: number }[] = [];
  let cursor = 0;
  for (const defect of sorted) {
    if (defect.interval.startSeconds > cursor) {
      cleanIntervals.push({ startSeconds: cursor, endSeconds: defect.interval.startSeconds });
    }
    cursor = Math.max(cursor, defect.interval.endSeconds);
  }
  if (cursor < durationSeconds) {
    cleanIntervals.push({ startSeconds: cursor, endSeconds: round3(durationSeconds) });
  }

  return {
    detectorInput: {
      wav: wavBytes(samples, sampleRate),
      sampleRate,
      transcript: { words: makeTranscript(durationSeconds, rand) },
      edits: makeEdits(durationSeconds, rand),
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
