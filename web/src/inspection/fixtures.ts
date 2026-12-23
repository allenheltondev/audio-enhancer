// Deterministic labeled fixtures for testing inspection detectors: each fixture is a
// synthesized WAV plus the transcript and edit list a detector would see, and, kept
// strictly separate, the ground truth (where the known defects are and which stretches
// are clean). Same seed, sample rate and duration always give byte-identical audio and
// identical ground truth, so a detector's output can be compared against the truth.
// Pure: no React, no DOM, no Math.random. Unit tested in fixtures.test.ts.
import type { Finding, FindingCategory, FindingSeverity } from "./finding";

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

/** What a detector is allowed to see: the audio, the transcript and the edits. No labels anywhere. */
export interface DetectorInput {
  wav: Uint8Array;
  sampleRate: number;
  transcript: { words: FixtureWord[] };
  edits: { cuts: FixtureCut[]; inserts: FixtureInsert[] };
}

/** What the fixture really contains, kept out of the detector's reach. */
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

export const DEFAULT_FIXTURE_SAMPLE_RATE = 48000;
export const DEFAULT_FIXTURE_DURATION_SECONDS = 8;

// The timeline is split into fixed bands (fractions of the whole) so defects can never
// overlap whatever the seed does: each defect sits inside its own band, inset on both
// sides by a seed-driven jitter, and the clean intervals are the bands between them.
const CLIPPING_BAND: readonly [number, number] = [0.16, 0.34];
const SILENCE_BAND: readonly [number, number] = [0.52, 0.64];
const NOISE_BAND: readonly [number, number] = [0.78, 0.88];
const CLEAN_BANDS: readonly (readonly [number, number])[] = [
  [0.02, 0.13],
  [0.38, 0.47],
  [0.68, 0.74],
  [0.92, 0.98],
];

// Levels of the synthesized signal. The background stays far above digital silence and
// far below the rail, so clean stretches are neither silent nor clipped.
const BACKGROUND_AMPLITUDE = 0.02;
const WORD_PEAK = 0.22;
const CLIP_RAIL_MIN = 0.995;
const SILENCE_DITHER = 0.0004;
const NOISE_AMPLITUDE = 0.45;

const WORD_TEXTS = [
  "the", "a", "and", "voice", "audio", "clean", "sound", "word",
  "talk", "record", "play", "clear", "level", "speech", "take", "line",
];

/** FNV-1a over the seed's text, so any two different seeds start different streams. */
function seedState(seed: number): number {
  const text = String(seed);
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** mulberry32: a tiny deterministic PRNG; the same state always gives the same stream. */
function makeRandom(seed: number): () => number {
  let a = seedState(seed);
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A sample span inside `band` (fractions of `total` samples), inset on each side by
 * `minInset` plus up to `jitter` of the band's length, drawn from `rand`. Always
 * non-empty and inside [0, total], even for tiny inputs.
 */
function jitteredSpan(
  band: readonly [number, number],
  total: number,
  rand: () => number,
  minInset: number,
  jitter: number,
): { start: number; end: number } {
  const bandStart = Math.round(band[0] * total);
  const bandEnd = Math.round(band[1] * total);
  const length = bandEnd - bandStart;
  let start = Math.round(bandStart + length * (minInset + jitter * rand()));
  let end = Math.round(bandEnd - length * (minInset + jitter * rand()));
  if (end <= start) { start = bandStart; end = bandEnd; }
  if (end <= start) end = start + 1;
  start = Math.max(0, Math.min(start, total - 1));
  end = Math.max(start + 1, Math.min(end, total));
  return { start, end };
}

/** 16-bit PCM mono RIFF: 44-byte header, then the samples little-endian. */
function encodeWav(pcm: Int16Array, sampleRate: number): Uint8Array {
  const dataSize = pcm.length * 2;
  const wav = new Uint8Array(44 + dataSize);
  const view = new DataView(wav.buffer);
  const ascii = (at: number, text: string) => {
    for (let i = 0; i < text.length; i++) wav[at + i] = text.charCodeAt(i);
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  ascii(36, "data");
  view.setUint32(40, dataSize, true);
  for (let i = 0; i < pcm.length; i++) view.setInt16(44 + i * 2, pcm[i]!, true);
  return wav;
}

/**
 * Builds one labeled fixture. `seed` drives everything (defect placement, word choice,
 * the noise itself); `sampleRate` and `durationSeconds` default to 48000 and 8.
 * The returned `detectorInput` never references the ground truth.
 */
export function generateLabeledFixture(options: {
  seed: number;
  sampleRate?: number;
  durationSeconds?: number;
}): LabeledFixture {
  const seed = options.seed;
  const sampleRate = options.sampleRate ?? DEFAULT_FIXTURE_SAMPLE_RATE;
  const durationSeconds = options.durationSeconds ?? DEFAULT_FIXTURE_DURATION_SECONDS;
  const rand = makeRandom(seed);
  const total = Math.max(1, Math.round(durationSeconds * sampleRate));

  // Transcript: words in even slots, each inside its own slot, so they stay sorted,
  // non-overlapping and inside the duration for any seed.
  const wordCount = Math.max(4, Math.round(durationSeconds * 1.5));
  const slot = durationSeconds / wordCount;
  const words: FixtureWord[] = [];
  for (let i = 0; i < wordCount; i++) {
    const start = slot * (i + 0.1 + 0.15 * rand());
    const end = start + slot * (0.45 + 0.25 * rand());
    words.push({ text: WORD_TEXTS[Math.floor(rand() * WORD_TEXTS.length)]!, start, end });
  }

  // Edits: a cut or two and an insert or two, placed in fixed bands of their own so
  // they stay inside the duration and clear of each other.
  const cuts: FixtureCut[] = [];
  const cutCount = 1 + Math.floor(rand() * 2);
  for (let k = 0; k < cutCount; k++) {
    const start = durationSeconds * (0.06 + 0.49 * k + 0.03 * rand());
    cuts.push({ start, end: start + durationSeconds * (0.02 + 0.03 * rand()) });
  }
  const inserts: FixtureInsert[] = [];
  const insertCount = 1 + Math.floor(rand() * 2);
  for (let k = 0; k < insertCount; k++) {
    const at = durationSeconds * (k === 0 ? 0.3 + 0.08 * rand() : 0.8 + 0.05 * rand());
    inserts.push({ at, duration: durationSeconds * (0.05 + (k === 0 ? 0.07 : 0.08) * rand()) });
  }

  // The clean signal: low background noise everywhere, plus a voiced tone per word.
  const samples = new Float64Array(total);
  for (let i = 0; i < total; i++) samples[i] = (rand() * 2 - 1) * BACKGROUND_AMPLITUDE;
  for (const word of words) {
    const from = Math.max(0, Math.round(word.start * sampleRate));
    const to = Math.min(total, Math.round(word.end * sampleRate));
    const length = to - from;
    if (length <= 0) continue;
    const f0 = 100 + 80 * rand();
    for (let i = from; i < to; i++) {
      const p = (i - from) / length;
      const envelope = Math.pow(Math.sin(Math.PI * p), 0.7);
      const phase = (2 * Math.PI * f0 * (i - from)) / sampleRate;
      const voice = Math.sin(phase) + 0.6 * Math.sin(2 * phase) + 0.3 * Math.sin(3 * phase + 0.5);
      samples[i]! += (WORD_PEAK * envelope * voice) / 1.9;
    }
  }

  // The defects, each overriding its own band completely.
  const clipping = jitteredSpan(CLIPPING_BAND, total, rand, 0.1, 0.25);
  const silence = jitteredSpan(SILENCE_BAND, total, rand, 0.1, 0.25);
  const noise = jitteredSpan(NOISE_BAND, total, rand, 0.1, 0.25);
  for (let i = clipping.start; i < clipping.end; i++) {
    // Sustained at the rail: a square wave whose magnitude never drops below 0.995.
    const rail = CLIP_RAIL_MIN + (1 - CLIP_RAIL_MIN) * rand();
    samples[i] = Math.floor((i - clipping.start) / 48) % 2 === 0 ? rail : -rail;
  }
  for (let i = silence.start; i < silence.end; i++) {
    samples[i] = (rand() * 2 - 1) * SILENCE_DITHER;
  }
  for (let i = noise.start; i < noise.end; i++) {
    samples[i] = (rand() * 2 - 1) * NOISE_AMPLITUDE;
  }

  const pcm = new Int16Array(total);
  for (let i = 0; i < total; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]!));
    pcm[i] = Math.max(-32768, Math.min(32767, Math.round(s * 32767)));
  }

  // The evidence is measured from the quantized samples, so it matches what a detector sees.
  const measure = (from: number, to: number) => {
    let peak = 0;
    let sum = 0;
    let atRail = 0;
    for (let i = from; i < to; i++) {
      const x = Math.abs(pcm[i]!) / 32768;
      if (x > peak) peak = x;
      sum += x * x;
      if (x >= 0.99) atRail++;
    }
    const count = Math.max(1, to - from);
    return { peak, rms: Math.sqrt(sum / count), fractionAtRail: atRail / count };
  };

  const revision = `fixture-${seed}`;
  const defect = (
    name: string,
    category: FindingCategory,
    severity: FindingSeverity,
    span: { start: number; end: number },
    evidence: Record<string, number | string | boolean>,
  ): Finding => ({
    id: `${name}-${seed}`,
    category,
    severity,
    interval: { startSeconds: span.start / sampleRate, endSeconds: span.end / sampleRate },
    timebase: { sampleRate, startSample: span.start, endSample: span.end },
    channel: 0,
    evidence,
    sourceRevision: revision,
    editRevision: revision,
  });

  const clippingStats = measure(clipping.start, clipping.end);
  const silenceStats = measure(silence.start, silence.end);
  const noiseStats = measure(noise.start, noise.end);
  const defects: Finding[] = [
    defect("clipping", "clipping", "high", clipping, {
      peak: clippingStats.peak,
      rms: clippingStats.rms,
      fractionAtRail: clippingStats.fractionAtRail,
      railThreshold: 0.99,
    }),
    defect("silence", "silence", "medium", silence, {
      peak: silenceStats.peak,
      rms: silenceStats.rms,
      silenceThreshold: 0.001,
    }),
    defect("noise", "noise", "medium", noise, {
      peak: noiseStats.peak,
      rms: noiseStats.rms,
    }),
  ];

  const cleanIntervals = CLEAN_BANDS.map((band) => {
    const span = jitteredSpan(band, total, rand, 0.2, 0);
    return { startSeconds: span.start / sampleRate, endSeconds: span.end / sampleRate };
  });

  return {
    detectorInput: {
      wav: encodeWav(pcm, sampleRate),
      sampleRate,
      transcript: { words },
      edits: { cuts, inserts },
    },
    groundTruth: { seed, sampleRate, durationSeconds, defects, cleanIntervals },
  };
}
