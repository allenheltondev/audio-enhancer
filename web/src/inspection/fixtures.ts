import type { Finding } from './finding';

export interface LabeledFixtureOptions {
  seed: number;
  sampleRate?: number;
  durationSeconds?: number;
}

export interface DetectorInput {
  wav: Uint8Array;
  sampleRate: number;
  transcript: { words: { text: string; start: number; end: number }[] };
  edits: { cuts: { start: number; end: number }[]; inserts: { at: number; duration: number }[] };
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

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function encodeWav(samples: Int16Array, sampleRate: number): Uint8Array {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const tag = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(o + i, s.charCodeAt(i));
  };
  tag(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  tag(8, 'WAVE');
  tag(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) view.setInt16(44 + i * 2, samples[i] ?? 0, true);
  return bytes;
}

const VOCAB = ['the', 'quick', 'brown', 'fox', 'jumps', 'over', 'lazy', 'dog', 'and', 'then', 'rests'];

export function generateLabeledFixture(options: LabeledFixtureOptions): LabeledFixture {
  const sampleRate = options.sampleRate ?? 48000;
  const durationSeconds = options.durationSeconds ?? 8;
  const seed = options.seed;
  if (!Number.isFinite(sampleRate) || sampleRate <= 0 || !Number.isInteger(sampleRate)) {
    throw new RangeError('sampleRate must be a positive integer');
  }
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new RangeError('durationSeconds must be positive');
  }
  const rand = mulberry32(seed);
  const total = Math.max(1, Math.round(durationSeconds * sampleRate));

  // Slots (fractions of the duration): clean, clipping, clean, silence, clean, noise, clean.
  // Each defect shifts by a seed-dependent jitter inside its slot, so slots never overlap.
  const slot = (from: number, to: number, minLen: number) => {
    const span = to - from;
    const len = span * (minLen + rand() * 0.3);
    const start = from + rand() * (span - len);
    return [Math.floor(start * total), Math.max(Math.floor(start * total) + 1, Math.floor((start + len) * total))] as const;
  };
  const clipRange = slot(0.12, 0.3, 0.6);
  const silRange = slot(0.38, 0.55, 0.6);
  const noiseRange = slot(0.62, 0.8, 0.6);

  const freq = 180 + Math.floor(rand() * 120);
  const phase = rand() * Math.PI * 2;
  const noiseSeed = Math.floor(rand() * 1e9);
  const noiseRand = mulberry32(noiseSeed);

  const samples = new Int16Array(total);
  for (let i = 0; i < total; i++) {
    const t = i / sampleRate;
    let x = 0.3 * Math.sin(2 * Math.PI * freq * t + phase);
    if (i >= clipRange[0] && i < clipRange[1]) {
      x = Math.max(-1, Math.min(1, x * 12)); // hard-clipped, sustained near the rail
    } else if (i >= silRange[0] && i < silRange[1]) {
      x = 0;
    } else if (i >= noiseRange[0] && i < noiseRange[1]) {
      x = (noiseRand() * 2 - 1) * 0.5;
    }
    samples[i] = Math.round(Math.max(-1, Math.min(1, x)) * 32767);
  }

  const mk = (
    id: string,
    category: Finding['category'],
    range: readonly [number, number],
    severity: Finding['severity'],
    evidence: Finding['evidence'],
  ): Finding => ({
    id,
    category,
    severity,
    interval: { startSeconds: range[0] / sampleRate, endSeconds: range[1] / sampleRate },
    timebase: { sampleRate, startSample: range[0], endSample: range[1] },
    channel: 0,
    evidence,
  });

  const defects: Finding[] = [
    mk('clip-1', 'clipping', clipRange, 'high', { railLevel: 0.995, minFractionAtRail: 0.5 }),
    mk('silence-1', 'silence', silRange, 'medium', { peakCeiling: 0.001 }),
    mk('noise-1', 'noise', noiseRange, 'medium', { noiseAmplitude: 0.5 }),
  ];

  const cleanIntervals = [
    { startSeconds: 0, endSeconds: (clipRange[0] - 1) / sampleRate },
    { startSeconds: (clipRange[1] + 1) / sampleRate, endSeconds: (silRange[0] - 1) / sampleRate },
    { startSeconds: (silRange[1] + 1) / sampleRate, endSeconds: (noiseRange[0] - 1) / sampleRate },
    { startSeconds: (noiseRange[1] + 1) / sampleRate, endSeconds: durationSeconds },
  ].filter((c) => c.endSeconds > c.startSeconds);

  // Transcript: sequential words with small seed-dependent gaps.
  const words: DetectorInput['transcript']['words'] = [];
  let cursor = 0.1;
  const wordCount = Math.max(1, Math.floor(durationSeconds * 2));
  const step = (durationSeconds - 0.2) / wordCount;
  for (let i = 0; i < wordCount; i++) {
    const start = cursor + rand() * step * 0.2;
    const end = Math.min(durationSeconds, start + step * (0.5 + rand() * 0.3));
    if (end <= start) break;
    words.push({ text: VOCAB[Math.floor(rand() * VOCAB.length)] ?? 'the', start, end });
    cursor = Math.max(end, cursor + step);
  }

  const edits: DetectorInput['edits'] = {
    cuts: [{ start: durationSeconds * 0.33, end: durationSeconds * 0.35 }],
    inserts: [{ at: durationSeconds * 0.9, duration: Math.min(0.25, durationSeconds * 0.02) }],
  };

  return {
    detectorInput: { wav: encodeWav(samples, sampleRate), sampleRate, transcript: { words }, edits },
    groundTruth: { seed, sampleRate, durationSeconds, defects, cleanIntervals },
  };
}
