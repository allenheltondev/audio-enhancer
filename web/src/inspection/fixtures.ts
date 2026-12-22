// Deterministic labeled fixtures (#18). Ground truth is returned separately from the
// detector input: detectorInput carries only WAV + transcript + edits, never labels.
import type { Finding } from "./finding";

function rng(seed: number) { // mulberry32
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const round3 = (x: number) => Math.round(x * 1000) / 1000;

export function generateLabeledFixture(options: { seed: number; sampleRate?: number; durationSeconds?: number }) {
  const seed = options.seed;
  const sampleRate = options.sampleRate ?? 48000;
  const durationSeconds = options.durationSeconds ?? 8;
  const rand = rng(seed);
  const total = Math.round(sampleRate * durationSeconds);
  const samples = new Float32Array(total);
  // Speech-like base: amplitude-modulated tone over faint room tone.
  for (let i = 0; i < total; i++) {
    const t = i / sampleRate;
    const burst = (t % 0.8) < 0.55 ? 1 : 0.15;
    samples[i] = burst * 0.22 * Math.sin(2*Math.PI*170*t) + burst * 0.06 * Math.sin(2*Math.PI*340*t)
      + (rand()*2-1) * 0.002;
  }
  // Three defect slots with seeded jitter, kept apart and inside the duration.
  const slot = durationSeconds / 4;
  const place = (k: number, len: number) => {
    const start = round3(k*slot + 0.15 + rand() * Math.max(0.01, slot - len - 0.3));
    return { start, end: round3(start + len) };
  };
  const clip = place(1, 0.4), sil = place(2, 0.8), noi = place(3, 0.8);
  const fill = (iv: {start:number;end:number}, fn: (i:number)=>number) => {
    for (let i = Math.round(iv.start*sampleRate); i < Math.min(total, Math.round(iv.end*sampleRate)); i++) samples[i] = fn(i);
  };
  fill(clip, (i) => (Math.sin(2*Math.PI*170*i/sampleRate) >= 0 ? 1 : -1));
  fill(sil, () => 0);
  fill(noi, () => (rand()*2-1) * 0.09);
  const clean = { startSeconds: round3(0.1), endSeconds: round3(Math.min(slot - 0.05, 0.9)) };
  const mk = (category: Finding["category"], iv: {start:number;end:number}, evidence: Finding["evidence"]): Finding => ({
    id: `${category}:${seed}:${iv.start}`, category, severity: "medium",
    interval: { startSeconds: iv.start, endSeconds: iv.end },
    timebase: { sampleRate, startSample: Math.round(iv.start*sampleRate), endSample: Math.round(iv.end*sampleRate) },
    channel: 0, evidence, sourceRevision: `fixture-seed-${seed}`,
  });
  const defects = [
    mk("clipping", clip, { peak: 1 }),
    mk("silence", sil, { peak: 0, durationSeconds: round3(sil.end-sil.start) }),
    mk("noise", noi, { noiseFloorDbfs: -24 }),
  ];
  const words = [];
  for (let t = 0.1, n = 0; t + 0.3 <= durationSeconds; t = round3(t + 0.45), n++) {
    if (t >= sil.start - 0.3 && t < sil.end) continue;
    words.push({ text: `word${n}`, start: round3(t), end: round3(t + 0.3) });
  }
  const wav = encodeWav(samples, sampleRate);
  return {
    detectorInput: {
      wav, sampleRate,
      transcript: { words },
      edits: { cuts: [{ start: round3(durationSeconds*0.05), end: round3(durationSeconds*0.05+0.2) }],
               inserts: [{ at: round3(durationSeconds*0.5), duration: 0.3 }] },
    },
    groundTruth: { seed, sampleRate, durationSeconds, defects, cleanIntervals: [clean] },
  };
}
function encodeWav(samples: Float32Array, sampleRate: number): Uint8Array {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const v = new DataView(bytes.buffer);
  const str = (off: number, s: string) => { for (let i=0;i<s.length;i++) v.setUint8(off+i, s.charCodeAt(i)); };
  str(0,"RIFF"); v.setUint32(4, 36 + samples.length*2, true); str(8,"WAVE"); str(12,"fmt ");
  v.setUint32(16,16,true); v.setUint16(20,1,true); v.setUint16(22,1,true);
  v.setUint32(24,sampleRate,true); v.setUint32(28,sampleRate*2,true); v.setUint16(32,2,true); v.setUint16(34,16,true);
  str(36,"data"); v.setUint32(40, samples.length*2, true);
  samples.forEach((s,i) => v.setInt16(44+i*2, Math.max(-1,Math.min(1,s))*32767, true));
  return bytes;
}
