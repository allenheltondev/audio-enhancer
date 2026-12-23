// Gap and background-noise detection (#24, part of #17). Silence and noise are measured
// independently, per channel, on non-overlapping 10 ms RMS frames, so one event yields one finding.
//
// Thresholds:
//   SILENCE_DB = -60 dBFS    frame RMS below this is digital / near-digital silence.
//                            Quiet speech and room tone sit well above it.
//   MIN_SILENCE_S = 2.5      a silent run (after removing intentional pauses) must last this long.
//   SILENCE_PAD_S = 0.35     reported silence interval is widened by this on both sides (clamped).
//   NOISE_RISE_DB = 13       non-speech floor must exceed the surrounding floor by this
//                            (nominal target 15 dB, with margin for estimator error).
//   MIN_NOISE_S = 1.9        elevated floor must be sustained this long (nominal 2 s, frame tolerance).
//   MAX_NOISE_SPREAD_DB = 8  inside a candidate run the 10th-90th percentile frame-level spread
//                            must stay below this; modulated signal is speech, not noise.
//   MIN_BASELINE_S = 1       at least this much non-elevated, non-silent audio must exist to
//                            compare against, otherwise nothing is reported.
// The floor at each frame is the median frame level over a 0.5 s window; the surrounding
// floor is the lower quartile of that value over all non-silent frames.
export interface GapNoiseFinding {
  category: "silence" | "noise"; channel: number;
  interval: { startSeconds: number; endSeconds: number };
  evidence: { durationSeconds: number; noiseFloorDb?: number; baselineDb?: number; differenceDb?: number };
}
export interface GapNoiseOptions { intentionalPauses?: readonly { start: number; end: number }[] }

const FRAME_S = 0.01, SILENCE_DB = -60, MIN_SILENCE_S = 2.5, SILENCE_PAD_S = 0.35;
const NOISE_RISE_DB = 13, MIN_NOISE_S = 1.9, MAX_NOISE_SPREAD_DB = 8, MIN_BASELINE_S = 1;
const FLOOR_WINDOW = 51;

const quantile = (sorted: number[], q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
const round = (n: number) => Math.round(n * 1000) / 1000;

function frameDb(ch: Float32Array, frame: number): number[] {
  const n = Math.floor(ch.length / frame), out: number[] = [];
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = i * frame, e = j + frame; j < e; j++) { const v = ch[j]!; s += v * v; }
    const rms = Math.sqrt(s / frame);
    out.push(rms > 0 ? 20 * Math.log10(rms) : -200);
  }
  return out;
}

function silence(db: number[], channel: number, duration: number, pauses: { start: number; end: number }[]): GapNoiseFinding[] {
  const out: GapNoiseFinding[] = [];
  const emit = (s: number, e: number) => {
    if (e - s < MIN_SILENCE_S - 1e-9) return;
    out.push({ category: "silence", channel,
      interval: { startSeconds: round(Math.max(0, s - SILENCE_PAD_S)), endSeconds: round(Math.min(duration, e + SILENCE_PAD_S)) },
      evidence: { durationSeconds: round(e - s) } });
  };
  const run = (s: number, e: number) => {
    let segs: [number, number][] = [[s, e]];
    for (const p of pauses) {
      const next: [number, number][] = [];
      for (const [a, b] of segs) {
        if (p.end <= a || p.start >= b) { next.push([a, b]); continue; }
        if (p.start > a) next.push([a, p.start]);
        if (p.end < b) next.push([p.end, b]);
      }
      segs = next;
    }
    for (const [a, b] of segs) emit(a, b);
  };
  let start = -1;
  for (let i = 0; i <= db.length; i++) {
    const quiet = i < db.length && db[i]! < SILENCE_DB;
    if (quiet && start < 0) start = i;
    else if (!quiet && start >= 0) { run(start * FRAME_S, i * FRAME_S); start = -1; }
  }
  return out;
}

function noise(db: number[], channel: number): GapNoiseFinding[] {
  const n = db.length, half = FLOOR_WINDOW >> 1;
  const live = db.map((v) => v >= SILENCE_DB);
  const floor = new Array<number>(n).fill(-200);
  for (let i = 0; i < n; i++) {
    if (!live[i]) continue;
    const w: number[] = [];
    for (let j = Math.max(0, i - half); j <= Math.min(n - 1, i + half); j++) if (live[j]) w.push(db[j]!);
    w.sort((a, b) => a - b);
    floor[i] = w[w.length >> 1]!;
  }
  const liveFloors = floor.filter((_, i) => live[i]).sort((a, b) => a - b);
  if (liveFloors.length === 0) return [];
  const ref = quantile(liveFloors, 0.25);
  const hot = floor.map((f, i) => live[i] && f - ref >= NOISE_RISE_DB);
  const out: GapNoiseFinding[] = [];
  const events: [number, number][] = [];
  for (let i = 0, s = -1; i <= n; i++) {
    if (i < n && hot[i]) { if (s < 0) s = i; }
    else if (s >= 0) { events.push([s, i]); s = -1; }
  }
  const inEvent = new Array<boolean>(n).fill(false);
  for (const [s, e] of events) for (let i = s; i < e; i++) inEvent[i] = true;
  const base = floor.filter((f, i) => live[i] && !inEvent[i] && f - ref < NOISE_RISE_DB / 2).sort((a, b) => a - b);
  if (base.length * FRAME_S < MIN_BASELINE_S) return [];
  const baselineDb = base[base.length >> 1]!;
  for (const [s, e] of events) {
    if ((e - s) * FRAME_S < MIN_NOISE_S - 1e-9) continue;
    const levels = db.slice(s, e).filter((v) => v >= SILENCE_DB).sort((a, b) => a - b);
    if (levels.length === 0) continue;
    if (quantile(levels, 0.9) - quantile(levels, 0.1) > MAX_NOISE_SPREAD_DB) continue;
    const noiseFloorDb = floor.slice(s, e).sort((a, b) => a - b)[(e - s) >> 1]!;
    out.push({ category: "noise", channel,
      interval: { startSeconds: round(s * FRAME_S), endSeconds: round(e * FRAME_S) },
      evidence: { durationSeconds: round((e - s) * FRAME_S), noiseFloorDb: round(noiseFloorDb),
        baselineDb: round(baselineDb), differenceDb: round(noiseFloorDb - baselineDb) } });
  }
  return out;
}

export function detectGapsAndNoise(channels: readonly Float32Array[], sampleRate: number, options?: GapNoiseOptions): GapNoiseFinding[] {
  if (!channels || channels.length === 0 || !(sampleRate > 0)) return [];
  const pauses = (options?.intentionalPauses ?? []).filter((p) => Number.isFinite(p.start) && Number.isFinite(p.end) && p.end > p.start)
    .map((p) => ({ start: p.start, end: p.end })).sort((a, b) => a.start - b.start);
  const frame = Math.max(1, Math.round(sampleRate * FRAME_S));
  const out: GapNoiseFinding[] = [];
  channels.forEach((ch, c) => {
    if (!ch || ch.length < frame) return;
    const db = frameDb(ch, frame);
    const duration = ch.length / sampleRate;
    out.push(...silence(db, c, duration, pauses), ...noise(db, c));
  });
  return out;
}
