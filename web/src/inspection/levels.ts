// Level-change detector (#22): finds sustained stretches of active speech whose level
// differs from the local speech baseline. Whole-buffer, synchronous, per channel.
//
// Thresholds:
//  WINDOW_SECONDS      50 ms RMS windows.
//  SILENCE_DB          windows below -55 dBFS are silent: excluded from baseline and level.
//  MIN_ACTIVE_SECONDS  under 2 s of active speech in a channel -> no findings.
//  SMOOTH_WINDOWS      9-window running median (removes bursts up to ~0.2 s).
//  SPLIT_DB            a level more than 5 dB from the running segment level, held for
//                      MIN_RUN_SECONDS (1 s), starts a new level segment. Shorter
//                      excursions (natural emphasis) are absorbed.
//  MIN_SEGMENT_SECONDS a reported segment needs >= 1 s of active speech.
//  REPORT_DB           a segment is reported when >= 8 dB from the baseline (the level
//                      cluster, +-4 dB, with the most active time). The baseline must
//                      hold >= 1 s of active speech outside the reported segment.
export interface LevelChange {
  category: "level-change"; channel: number;
  interval: { startSeconds: number; endSeconds: number };
  evidence: { differenceDb: number; levelDb: number; baselineDb: number };
}
const WINDOW_SECONDS = 0.05, SILENCE_DB = -55, MIN_ACTIVE_SECONDS = 2, SMOOTH_WINDOWS = 9;
const SPLIT_DB = 5, MIN_RUN_SECONDS = 1, MIN_SEGMENT_SECONDS = 1, REPORT_DB = 8, CLUSTER_DB = 4;

const median = (v: number[]): number => {
  const s = [...v].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
interface Seg { from: number; to: number; level: number } // indices into active list, [from,to)

function analyzeChannel(x: Float32Array, sampleRate: number, channel: number): LevelChange[] {
  const win = Math.max(1, Math.round(sampleRate * WINDOW_SECONDS));
  const levels: number[] = [], starts: number[] = [], ends: number[] = [];
  for (let p = 0; p + win <= x.length; p += win) {
    let sum = 0;
    for (let i = p; i < p + win; i++) { const v = x[i]!; sum += v * v; }
    const db = 20 * Math.log10(Math.sqrt(sum / win) || 1e-12);
    if (db > SILENCE_DB) { levels.push(db); starts.push(p / sampleRate); ends.push((p + win) / sampleRate); }
  }
  const n = levels.length, wsec = win / sampleRate;
  if (n * wsec < MIN_ACTIVE_SECONDS) return [];
  const half = SMOOTH_WINDOWS >> 1;
  const sm = levels.map((_, i) => median(levels.slice(Math.max(0, i - half), Math.min(n, i + half + 1))));

  const minRun = Math.round(MIN_RUN_SECONDS / wsec);
  const segs: Seg[] = [];
  let s0 = 0, i = 0;
  while (i < n) {
    const ref = i - s0 >= 5 ? median(sm.slice(Math.max(s0, i - 40), i)) : median(sm.slice(s0, Math.min(n, s0 + 10)));
    if (i > s0 && Math.abs(sm[i]! - ref) > SPLIT_DB) {
      let k = i; while (k < n && Math.abs(sm[k]! - ref) > SPLIT_DB) k++;
      if (k - i >= minRun) { segs.push({ from: s0, to: i, level: 0 }); s0 = i; }
      i = Math.max(i + 1, s0 === i ? i + 1 : k); // skip an absorbed excursion
      continue;
    }
    i++;
  }
  segs.push({ from: s0, to: n, level: 0 });
  for (const g of segs) g.level = median(sm.slice(g.from, g.to));

  const weight = (g: Seg) => segs.reduce((a, h) => a + (Math.abs(h.level - g.level) <= CLUSTER_DB ? h.to - h.from : 0), 0);
  let best = segs[0]!, bw = -1;
  for (const g of segs) { const w = weight(g); if (w > bw) { best = g; bw = w; } }
  const members = segs.filter(h => Math.abs(h.level - best.level) <= CLUSTER_DB);
  const baseline = median(members.flatMap(h => sm.slice(h.from, h.to)));

  const flagged = segs.map(g => (g.to - g.from) * wsec >= MIN_SEGMENT_SECONDS && Math.abs(g.level - baseline) >= REPORT_DB &&
    (members.reduce((a, h) => a + h.to - h.from, 0)) * wsec >= MIN_SEGMENT_SECONDS);
  const out: LevelChange[] = [];
  for (let a = 0; a < segs.length; a++) {
    if (!flagged[a]) continue;
    let b = a;
    while (b + 1 < segs.length && flagged[b + 1] && Math.sign(segs[b + 1]!.level - baseline) === Math.sign(segs[a]!.level - baseline)) b++;
    const from = segs[a]!.from, to = segs[b]!.to;
    const level = median(sm.slice(from, to));
    const r = (v: number) => Math.round(v * 100) / 100;
    out.push({ category: "level-change", channel, interval: { startSeconds: starts[from]!, endSeconds: ends[to - 1]! },
      evidence: { differenceDb: r(level - baseline), levelDb: r(level), baselineDb: r(baseline) } });
    a = b;
  }
  return out;
}

export function detectLevelChanges(channels: readonly Float32Array[], sampleRate: number): LevelChange[] {
  if (!(sampleRate > 0)) return [];
  return channels.flatMap((x, c) => analyzeChannel(x, sampleRate, c));
}
