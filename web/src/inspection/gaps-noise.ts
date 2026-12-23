// Long-gap and elevated-background-noise detection (#24, part of #17).
// Silence and noise are measured independently, per channel, on non-overlapping
// 10 ms RMS frames. Overlapping analysis windows are merged into one finding per event.
//
// Thresholds:
//   SILENCE_DB (-70 dBFS)    frame RMS below this is digital/near-digital silence.
//                            Quiet speech and room tone sit well above it.
//   MIN_SILENCE_SECONDS 2.5  shortest silent run reported (one frame of tolerance).
//   SILENCE_PAD_SECONDS 0.35 reported interval is the run padded by this on each side.
//   NOISE_WINDOW 0.5 s, hop 0.25 s; the floor of a window is the 10th-percentile frame level.
//   NOISE_RISE_DB 12         window floor this far above the baseline floor counts as elevated
//                            (targets rises of ~15 dB).
//   MIN_NOISE_SECONDS 1.5    shortest merged elevated span reported (tolerates window alignment
//                            for ~2 s events; a 1 s burst is not reported).
//   Windows whose median frame is within SPEECH_MARGIN_DB (6) of the channel's 95th-percentile
//   level are treated as speech and ignored; windows mostly digital silence are ignored.
//   Baseline = median floor of non-elevated windows; at least MIN_BASELINE_WINDOWS of them are
//   required, otherwise nothing is reported (missing evidence).
export interface GapNoiseFinding {
  category: "silence" | "noise"; channel: number;
  interval: { startSeconds: number; endSeconds: number };
  evidence: { durationSeconds: number; noiseFloorDb?: number; baselineDb?: number; differenceDb?: number };
}
export const SILENCE_DB = -70;
export const MIN_SILENCE_SECONDS = 2.5;
export const SILENCE_PAD_SECONDS = 0.35;
export const NOISE_RISE_DB = 12;
export const MIN_NOISE_SECONDS = 1.5;
const FRAME_SECONDS = 0.01, WINDOW_FRAMES = 50, HOP_FRAMES = 25;
const SPEECH_MARGIN_DB = 6, MIN_BASELINE_WINDOWS = 4;

const pct = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;
const median = (v: number[]) => { const s = [...v].sort((a, b) => a - b); return pct(s, 0.5); };

function frameDb(ch: Float32Array, frameLen: number): number[] {
  const n = Math.floor(ch.length / frameLen), out: number[] = [];
  for (let f = 0; f < n; f++) {
    let sum = 0;
    for (let i = f * frameLen; i < (f + 1) * frameLen; i++) { const x = ch[i]!; sum += Number.isFinite(x) ? x * x : 0; }
    out.push(20 * Math.log10(Math.max(Math.sqrt(sum / frameLen), 1e-6)));
  }
  return out;
}

function subtract(run: [number, number], pauses: readonly { start: number; end: number }[]): [number, number][] {
  let parts: [number, number][] = [run];
  for (const p of pauses) {
    if (!(Number.isFinite(p.start) && Number.isFinite(p.end)) || p.end <= p.start) continue;
    parts = parts.flatMap(([s, e]): [number, number][] => {
      if (p.end <= s || p.start >= e) return [[s, e]];
      const r: [number, number][] = [];
      if (p.start > s) r.push([s, p.start]);
      if (p.end < e) r.push([p.end, e]);
      return r;
    });
  }
  return parts;
}

export function detectGapsAndNoise(channels: readonly Float32Array[], sampleRate: number,
  options?: { intentionalPauses?: readonly { start: number; end: number }[] }): GapNoiseFinding[] {
  if (!channels || channels.length === 0 || !(sampleRate > 0)) return [];
  const frameLen = Math.max(1, Math.round(sampleRate * FRAME_SECONDS));
  const frameSec = frameLen / sampleRate;
  const pauses = options?.intentionalPauses ?? [];
  const findings: GapNoiseFinding[] = [];
  channels.forEach((ch, channel) => {
    const db = frameDb(ch, frameLen);
    if (db.length === 0) return;
    const total = ch.length / sampleRate;
    const silent = db.map(d => d < SILENCE_DB);

    // Silence
    for (let i = 0; i < db.length;) {
      if (!silent[i]) { i++; continue; }
      let j = i; while (j < db.length && silent[j]) j++;
      for (const [s, e] of subtract([i * frameSec, j * frameSec], pauses)) {
        if (e - s < MIN_SILENCE_SECONDS - frameSec) continue;
        findings.push({ category: "silence", channel,
          interval: { startSeconds: Math.max(0, s - SILENCE_PAD_SECONDS), endSeconds: Math.min(total, e + SILENCE_PAD_SECONDS) },
          evidence: { durationSeconds: e - s } });
      }
      i = j;
    }

    // Noise floor
    const sortedAll = [...db].sort((a, b) => a - b);
    const speechLevel = pct(sortedAll, 0.95);
    const wins: { start: number; floor: number }[] = [];
    for (let f = 0; f + WINDOW_FRAMES <= db.length; f += HOP_FRAMES) {
      const w = db.slice(f, f + WINDOW_FRAMES);
      const live = w.filter(d => d >= SILENCE_DB).sort((a, b) => a - b);
      if (live.length < w.length / 2) continue;
      if (median(live) >= speechLevel - SPEECH_MARGIN_DB) continue;
      wins.push({ start: f, floor: pct(live, 0.1) });
    }
    if (wins.length === 0) return;
    let baseline = median(wins.map(w => w.floor));
    let normal = wins.filter(w => w.floor < baseline + NOISE_RISE_DB);
    if (normal.length < MIN_BASELINE_WINDOWS) return;
    baseline = median(normal.map(w => w.floor));
    const hot = wins.filter(w => w.floor >= baseline + NOISE_RISE_DB);
    for (let i = 0; i < hot.length;) {
      let j = i;
      while (j + 1 < hot.length && hot[j + 1]!.start <= hot[j]!.start + WINDOW_FRAMES) j++;
      const group = hot.slice(i, j + 1);
      const s = group[0]!.start * frameSec, e = (group[j - i]!.start + WINDOW_FRAMES) * frameSec;
      if (e - s >= MIN_NOISE_SECONDS) {
        const floor = median(group.map(g => g.floor));
        findings.push({ category: "noise", channel, interval: { startSeconds: s, endSeconds: e },
          evidence: { durationSeconds: e - s, noiseFloorDb: floor, baselineDb: baseline, differenceDb: floor - baseline } });
      }
      i = j + 1;
    }
  });
  return findings;
}
