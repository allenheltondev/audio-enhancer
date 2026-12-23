import type { Finding } from "./finding";

export interface FixtureOptions {
  seed: number;
  sampleRate?: number;
  durationSeconds?: number;
}

export interface Interval {
  startSeconds: number;
  endSeconds: number;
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
  cleanIntervals: Interval[];
}

export interface LabeledFixture {
  detectorInput: DetectorInput;
  groundTruth: GroundTruth;
}

/** mulberry32: small deterministic PRNG. */
function makeRng(seed: number): () => number {
  let a = (seed | 0) ^ 0x9e3779b9;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = ["welcome", "to", "the", "show", "today", "we", "talk", "about", "audio", "quality", "and", "editing", "tips"];

function encodeWav(samples: Int16Array, sampleRate: number): Uint8Array {
  const dataBytes = samples.length * 2;
  const out = new Uint8Array(44 + dataBytes);
  const view = new DataView(out.buffer);
  const tag = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) out[o + i] = s.charCodeAt(i);
  };
  tag(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  tag(8, "WAVE");
  tag(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, "data");
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < samples.length; i++) view.setInt16(44 + i * 2, samples[i] ?? 0, true);
  return out;
}

export function generateLabeledFixture(options: FixtureOptions): LabeledFixture {
  const seed = options.seed;
  const sampleRate = options.sampleRate ?? 48000;
  const durationSeconds = options.durationSeconds ?? 8;
  const rng = makeRng(seed);
  const total = Math.max(1, Math.round(sampleRate * durationSeconds));

  // Defect slots (fractions of duration); each defect sits inside its own slot, so none overlap.
  const slotDefs = [
    { category: "clipping", lo: 0.22, hi: 0.36 },
    { category: "silence", lo: 0.4, hi: 0.52 },
    { category: "noise", lo: 0.56, hi: 0.72 },
  ] as const;

  const ranges: { category: (typeof slotDefs)[number]["category"]; start: number; end: number }[] = [];
  for (const s of slotDefs) {
    const slotStart = s.lo * total;
    const slotLen = (s.hi - s.lo) * total;
    const len = Math.max(2, Math.floor(slotLen * (0.6 + 0.3 * rng())));
    const start = Math.floor(slotStart + (slotLen - len) * rng());
    ranges.push({ category: s.category, start, end: start + len });
  }

  const freq = 150 + Math.floor(rng() * 150);
  const noiseSeed = Math.floor(rng() * 0x7fffffff);
  const noiseRng = makeRng(noiseSeed);
  const samples = new Int16Array(total);
  for (let i = 0; i < total; i++) {
    const t = i / sampleRate;
    let x = 0.3 * Math.sin(2 * Math.PI * freq * t) + 0.1 * Math.sin(2 * Math.PI * freq * 2.01 * t);
    const n = noiseRng() * 2 - 1; // consumed every sample so output is position-determined
    const r = ranges.find((q) => i >= q.start && i < q.end);
    if (r?.category === "clipping") x = Math.max(-1, Math.min(1, x * 6));
    else if (r?.category === "silence") x = 0;
    else if (r?.category === "noise") x = 0.4 * n;
    else x += 0.005 * n;
    samples[i] = Math.round(Math.max(-1, Math.min(1, x)) * 32767);
  }

  const defects: Finding[] = ranges.map((r, idx) => {
    let peak = 0;
    let clipped = 0;
    let sumSq = 0;
    for (let i = r.start; i < r.end; i++) {
      const a = Math.abs(samples[i] ?? 0) / 32768;
      peak = Math.max(peak, a);
      if (a >= 0.99) clipped++;
      sumSq += a * a;
    }
    const len = r.end - r.start;
    const evidence: Finding["evidence"] = {
      peak: Number(peak.toFixed(5)),
      rms: Number(Math.sqrt(sumSq / len).toFixed(5)),
    };
    if (r.category === "clipping") evidence.clippedFraction = Number((clipped / len).toFixed(4));
    return {
      id: `fixture-${seed}-${r.category}-${idx}`,
      category: r.category,
      severity: "high",
      interval: { startSeconds: r.start / sampleRate, endSeconds: r.end / sampleRate },
      timebase: { sampleRate, startSample: r.start, endSample: r.end },
      channel: 0,
      evidence,
      sourceRevision: `fixture-${seed}`,
    };
  });

  // Clean intervals: before the first defect and after the last, with margin.
  const margin = Math.round(0.02 * total);
  const first = ranges[0]?.start ?? 0;
  const last = ranges[ranges.length - 1]?.end ?? 0;
  const cleanIntervals: Interval[] = [
    { startSeconds: margin / sampleRate, endSeconds: Math.max(margin + 1, first - margin) / sampleRate },
    { startSeconds: Math.min(total - 1, last + margin) / sampleRate, endSeconds: Math.max(Math.min(total - 1, last + margin) + 1, total - margin) / sampleRate },
  ];

  // Transcript: sorted, non-overlapping words with seeded gaps.
  const words: DetectorInput["transcript"]["words"] = [];
  let cursor = 0.1 + 0.1 * rng();
  while (true) {
    const len = 0.2 + 0.25 * rng();
    if (cursor + len > durationSeconds - 0.05) break;
    words.push({
      text: WORDS[Math.floor(rng() * WORDS.length)] ?? "the",
      start: Number(cursor.toFixed(4)),
      end: Number((cursor + len).toFixed(4)),
    });
    cursor += len + 0.03 + 0.12 * rng();
  }

  const cutStart = durationSeconds * (0.75 + 0.1 * rng());
  const cuts = [{ start: Number(cutStart.toFixed(4)), end: Number((cutStart + 0.05 * durationSeconds).toFixed(4)) }];
  const inserts = [{ at: Number((durationSeconds * (0.1 + 0.05 * rng())).toFixed(4)), duration: Number((0.02 * durationSeconds).toFixed(4)) }];

  return {
    detectorInput: { wav: encodeWav(samples, sampleRate), sampleRate, transcript: { words }, edits: { cuts, inserts } },
    groundTruth: { seed, sampleRate, durationSeconds, defects, cleanIntervals },
  };
}
