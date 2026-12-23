// Long-gap and elevated-noise detection (#24, part of #17). Silence and noise are
// measured independently, per channel, on NON-overlapping windows so one event yields
// one merged finding.
//
// Thresholds (all documented here, exported for reporting):
//  - Frame: 50 ms RMS in dBFS. A frame is "silent" when RMS < -70 dBFS (digital or
//    near-digital silence). Room tone and quiet speech sit well above this.
//  - Silence: a run of silent frames >= 2.5 s is a `silence` finding. Parts of the run
//    covered by `intentionalPauses` are removed first; each uncovered remainder
//    >= 2.5 s is reported on its own.
//  - Noise: audio is split into 0.5 s blocks. A block is "steady" when the spread of its
//    frame levels (p90 - p10) is <= 6 dB and it has noise-like high-frequency content
//    (first-difference energy >= 10% of signal energy); modulated speech and pitched
//    tones are therefore not treated as noise. The reference floor is the median level of
//    the quietest cluster of steady blocks (within 6 dB of their 10th percentile).
//    Steady blocks >= 10 dB above that floor, sustained >= 2 s, are one `noise` finding.
//    With no steady non-silent floor to compare against, nothing is reported.
export const SILENCE_FRAME_SECONDS = 0.05;
export const SILENCE_THRESHOLD_DBFS = -70;
export const MIN_SILENCE_SECONDS = 2.5;
export const NOISE_BLOCK_SECONDS = 0.5;
export const NOISE_STEADY_SPREAD_DB = 6;
export const NOISE_RISE_DB = 10;
export const MIN_NOISE_SECONDS = 2;

export interface GapNoiseFinding {
  category: "silence" | "noise"; channel: number;
  interval: { startSeconds: number; endSeconds: number };
  evidence: { durationSeconds: number; noiseFloorDb?: number; baselineDb?: number; differenceDb?: number };
}
export interface GapNoiseOptions { intentionalPauses?: readonly { start: number; end: number }[] }

const MIN_DB = -120;
const toDb = (ms: number) => (ms > 0 ? Math.max(MIN_DB, 10 * Math.log10(ms)) : MIN_DB);
const pct = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;
const median = (v: number[]) => { const s = [...v].sort((a, b) => a - b); return s[Math.floor((s.length - 1) / 2)]! / 2 + s[Math.floor(s.length / 2)]! / 2; };
const round = (x: number) => Math.round(x * 1000) / 1000;

export function detectGapsAndNoise(channels: readonly Float32Array[], sampleRate: number,
  options?: GapNoiseOptions): GapNoiseFinding[] {
  const out: GapNoiseFinding[] = [];
  if (!channels || channels.length === 0 || !(sampleRate > 0)) return out;
  const pauses = (options?.intentionalPauses ?? []).filter((p) => Number.isFinite(p.start) && Number.isFinite(p.end) && p.end > p.start)
    .map((p) => ({ start: p.start, end: p.end })).sort((a, b) => a.start - b.start);
  const frameLen = Math.max(1, Math.round(SILENCE_FRAME_SECONDS * sampleRate));
  const framesPerBlock = Math.round(NOISE_BLOCK_SECONDS / SILENCE_FRAME_SECONDS);
  const frameSec = frameLen / sampleRate;

  channels.forEach((x, channel) => {
    const n = Math.floor(x.length / frameLen);
    if (n === 0) return;
    const db = new Float64Array(n), hf = new Float64Array(n);
    for (let f = 0; f < n; f++) {
      let e = 0, d = 0;
      for (let i = f * frameLen, end = i + frameLen; i < end; i++) {
        const v = x[i]!, p = i > 0 ? x[i - 1]! : v;
        e += v * v; d += (v - p) * (v - p);
      }
      db[f] = toDb(e / frameLen); hf[f] = e > 0 ? d / e : 0;
    }

    // Silence
    let f = 0;
    while (f < n) {
      if (db[f]! >= SILENCE_THRESHOLD_DBFS) { f++; continue; }
      let g = f; while (g < n && db[g]! < SILENCE_THRESHOLD_DBFS) g++;
      let segs = [{ start: f * frameSec, end: g * frameSec }];
      for (const p of pauses) {
        const next: typeof segs = [];
        for (const s of segs) {
          if (p.end <= s.start || p.start >= s.end) { next.push(s); continue; }
          if (p.start > s.start) next.push({ start: s.start, end: p.start });
          if (p.end < s.end) next.push({ start: p.end, end: s.end });
        }
        segs = next;
      }
      for (const s of segs) {
        const dur = s.end - s.start;
        if (dur >= MIN_SILENCE_SECONDS - 1e-9)
          out.push({ category: "silence", channel, interval: { startSeconds: round(s.start), endSeconds: round(s.end) },
            evidence: { durationSeconds: round(dur), noiseFloorDb: SILENCE_THRESHOLD_DBFS } });
      }
      f = g;
    }

    // Noise
    const nb = Math.floor(n / framesPerBlock);
    const levels: number[] = [], steady: boolean[] = [];
    for (let b = 0; b < nb; b++) {
      const fr = Array.from(db.subarray(b * framesPerBlock, (b + 1) * framesPerBlock));
      const sorted = [...fr].sort((a, c) => a - c);
      const lvl = median(fr);
      let h = 0; for (let k = b * framesPerBlock; k < (b + 1) * framesPerBlock; k++) h += hf[k]!;
      h /= framesPerBlock;
      levels.push(lvl);
      steady.push(lvl >= SILENCE_THRESHOLD_DBFS && pct(sorted, 0.9) - pct(sorted, 0.1) <= NOISE_STEADY_SPREAD_DB && h >= 0.1);
    }
    const sl = levels.filter((_, i) => steady[i]);
    if (sl.length === 0) return;
    const ref = pct([...sl].sort((a, c) => a - c), 0.1);
    const baseline = median(sl.filter((l) => l <= ref + NOISE_STEADY_SPREAD_DB));
    let b = 0;
    while (b < nb) {
      if (!(steady[b] && levels[b]! - baseline >= NOISE_RISE_DB)) { b++; continue; }
      let e = b; while (e < nb && steady[e] && levels[e]! - baseline >= NOISE_RISE_DB) e++;
      const dur = (e - b) * framesPerBlock * frameSec;
      if (dur >= MIN_NOISE_SECONDS - 1e-9) {
        const lvl = median(levels.slice(b, e));
        out.push({ category: "noise", channel,
          interval: { startSeconds: round(b * framesPerBlock * frameSec), endSeconds: round(e * framesPerBlock * frameSec) },
          evidence: { durationSeconds: round(dur), noiseFloorDb: round(lvl), baselineDb: round(baseline), differenceDb: round(lvl - baseline) } });
      }
      b = e;
    }
  });
  return out;
}
