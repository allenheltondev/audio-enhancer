import type { Finding } from "./finding";

export interface FixtureOptions {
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

/** mulberry32 PRNG: deterministic across platforms. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = ["the", "quick", "brown", "fox", "jumps", "over", "lazy", "dog", "audio", "sounds", "clean", "today"];

function encodeWav(samples: Int16Array, sampleRate: number): Uint8Array {
  const dataBytes = samples.length * 2;
  const out = new Uint8Array(44 + dataBytes);
  const v = new DataView(out.buffer);
  const tag = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) out[o + i] = s.charCodeAt(i);
  };
  tag(0, "RIFF");
  v.setUint32(4, 36 + dataBytes, true);
  tag(8, "WAVE");
  tag(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  tag(36, "data");
  v.setUint32(40, dataBytes, true);
  for (let i = 0; i < samples.length; i++) v.setInt16(44 + i * 2, samples[i]!, true);
  return out;
}

export function generateLabeledFixture(options: FixtureOptions): LabeledFixture {
  const sampleRate = options.sampleRate ?? 48000;
  const durationSeconds = options.durationSeconds ?? 8;
  const seed = options.seed;
  const rand = rng(seed);
  const total = Math.round(sampleRate * durationSeconds);

  // Layout: six equal slots; defects occupy slots 1 (clipping), 3 (silence), 5 (noise)
  // with seed-dependent offsets. Slots 0, 2, 4 are clean speech-like tone.
  const slot = Math.floor(total / 6);
  const place = (slotIndex: number) => {
    const len = Math.max(2, Math.floor(slot * (0.5 + rand() * 0.3)));
    const slack = slot - len;
    const start = slotIndex * slot + Math.floor(rand() * slack);
    return { start, end: start + len };
  };
  const clipR = place(1);
  const silR = place(3);
  const noiseR = place(5);

  const f1 = 150 + Math.floor(rand() * 200);
  const f2 = f1 * 2 + 1;
  const phase = rand() * Math.PI * 2;
  const samples = new Int16Array(total);
  const noiseRand = rng((seed ^ 0x9e3779b9) >>> 0);
  const toInt = (x: number) => Math.max(-32768, Math.min(32767, Math.round(x * 32767)));

  for (let i = 0; i < total; i++) {
    const t = i / sampleRate;
    const base = 0.3 * Math.sin(2 * Math.PI * f1 * t + phase) + 0.1 * Math.sin(2 * Math.PI * f2 * t);
    let x = base;
    if (i >= clipR.start && i < clipR.end) {
      // Heavily overdriven: square-ish wave pinned at the rail.
      const s = Math.sin(2 * Math.PI * f1 * t + phase);
      x = (s >= 0 ? 1 : -1) * 1.0;
      if (Math.abs(s) < 0.02) x = 0.995 * Math.sign(s || 1);
    } else if (i >= silR.start && i < silR.end) {
      x = (noiseRand() - 0.5) * 0.0004;
    } else if (i >= noiseR.start && i < noiseR.end) {
      x = base * 0.5 + (noiseRand() * 2 - 1) * 0.3;
    }
    samples[i] = toInt(x);
  }

  const mk = (
    id: string,
    category: Finding["category"],
    severity: Finding["severity"],
    r: { start: number; end: number },
    evidence: Finding["evidence"],
  ): Finding => ({
    id,
    category,
    severity,
    interval: { startSeconds: r.start / sampleRate, endSeconds: r.end / sampleRate },
    timebase: { sampleRate, startSample: r.start, endSample: r.end },
    channel: 0,
    evidence,
  });

  const peakOf = (r: { start: number; end: number }) => {
    let p = 0;
    for (let i = r.start; i < r.end; i++) p = Math.max(p, Math.abs(samples[i]!) / 32768);
    return p;
  };
  const defects: Finding[] = [
    mk("defect-clipping", "clipping", "high", clipR, { peak: peakOf(clipR), expectedRail: 1 }),
    mk("defect-silence", "silence", "medium", silR, { peak: peakOf(silR) }),
    mk("defect-noise", "noise", "medium", noiseR, { peak: peakOf(noiseR), noiseAmplitude: 0.3 }),
  ];

  // Clean intervals: gaps between defects, trimmed by a margin.
  const sorted = [clipR, silR, noiseR].sort((a, b) => a.start - b.start);
  const cleanIntervals: GroundTruth["cleanIntervals"] = [];
  let cursor = 0;
  for (const r of [...sorted, { start: total, end: total }]) {
    if (r.start > cursor) {
      cleanIntervals.push({ startSeconds: cursor / sampleRate, endSeconds: r.start / sampleRate });
    }
    cursor = r.end;
  }

  // Transcript: words laid out sequentially with gaps, inside the duration.
  const words: DetectorInput["transcript"]["words"] = [];
  const step = 0.5;
  for (let t = 0.1, k = 0; t + 0.35 <= durationSeconds; t += step, k++) {
    const w = WORDS[Math.floor(rand() * WORDS.length)]!;
    words.push({ text: w, start: round(t), end: round(t + 0.35) });
  }

  const cutStart = round(durationSeconds * (0.2 + rand() * 0.1));
  const edits: DetectorInput["edits"] = {
    cuts: [{ start: cutStart, end: round(cutStart + Math.min(0.2, durationSeconds * 0.02)) }],
    inserts: [{ at: round(durationSeconds * (0.6 + rand() * 0.1)), duration: round(Math.min(0.3, durationSeconds * 0.03)) }],
  };

  return {
    detectorInput: { wav: encodeWav(samples, sampleRate), sampleRate, transcript: { words }, edits },
    groundTruth: { seed, sampleRate, durationSeconds, defects, cleanIntervals },
  };
}

function round(x: number): number {
  return Math.round(x * 1e6) / 1e6;
}
