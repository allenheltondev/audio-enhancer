// Inconsistent speech level detection (#22, part of #17). Whole-buffer, synchronous.
//
// Thresholds:
//  - Analysis windows are 50 ms of RMS, in dBFS, per channel.
//  - A window is "active" above -50 dBFS. Silent windows are dropped from the level
//    sequence entirely, so pauses neither dilute the baseline nor create findings.
//  - Active levels are smoothed with a ~1.05 s (21 active windows) running median, so
//    emphasis of 0.4 s or less cannot move the smoothed level.
//  - The smoothed sequence is split into segments whose level stays within 4 dB of the
//    segment mean. A segment must hold at least 1 s of active speech to be a candidate.
//  - The reference segment is the one with the most active speech. A candidate differs
//    from it by at least 8 dB. Its baseline is the median level of the windows in the
//    non-candidate segments. Nothing is reported with under 2 s of active speech in
//    total or under 1 s of baseline speech.
//  - differenceDb = levelDb - baselineDb (negative when quieter than the baseline).
const WINDOW_SECONDS = 0.05;
const ACTIVE_DBFS = -50;
const MEDIAN_WINDOWS = 21;
const SEGMENT_TOLERANCE_DB = 4;
const MIN_SEGMENT_SECONDS = 1;
const MIN_TOTAL_SECONDS = 2;
const MIN_BASELINE_SECONDS = 1;
const MIN_DIFFERENCE_DB = 8;

export interface LevelChangeFinding {
  category: "level-change"; channel: number;
  interval: { startSeconds: number; endSeconds: number };
  evidence: { differenceDb: number; levelDb: number; baselineDb: number };
}

const median = (v: number[]): number => {
  const s = [...v].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const round2 = (x: number) => Math.round(x * 100) / 100;

function detectChannel(data: Float32Array, sampleRate: number, channel: number): LevelChangeFinding[] {
  const win = Math.max(1, Math.round(sampleRate * WINDOW_SECONDS));
  const count = Math.floor(data.length / win);
  const levels: number[] = [], index: number[] = [];
  for (let w = 0; w < count; w++) {
    let sum = 0;
    for (let i = w * win, e = i + win; i < e; i++) { const x = data[i]!; sum += x * x; }
    const db = 10 * Math.log10(sum / win + 1e-20);
    if (Number.isFinite(db) && db > ACTIVE_DBFS) { levels.push(db); index.push(w); }
  }
  const n = levels.length;
  if (n * WINDOW_SECONDS < MIN_TOTAL_SECONDS) return [];

  const half = MEDIAN_WINDOWS >> 1;
  const smooth = levels.map((_, k) => median(levels.slice(Math.max(0, k - half), Math.min(n, k + half + 1))));

  const segs: { from: number; to: number }[] = []; // inclusive active-window indices
  let from = 0, sum = smooth[0]!;
  for (let k = 1; k < n; k++) {
    if (Math.abs(smooth[k]! - sum / (k - from)) > SEGMENT_TOLERANCE_DB) { segs.push({ from, to: k - 1 }); from = k; sum = 0; }
    sum += smooth[k]!;
  }
  segs.push({ from, to: n - 1 });

  const minWin = MIN_SEGMENT_SECONDS / WINDOW_SECONDS - 1e-9;
  const info = segs.map((s) => ({ ...s, len: s.to - s.from + 1, level: median(levels.slice(s.from, s.to + 1)) }));
  const ref = info.reduce((a, b) => (b.len > a.len ? b : a));
  if (ref.len < minWin) return [];
  const isCand = (s: typeof info[number]) => s.len >= minWin && Math.abs(s.level - ref.level) >= MIN_DIFFERENCE_DB;
  const cands = info.filter(isCand);
  if (!cands.length) return [];
  const baseLevels: number[] = [];
  for (const s of info) if (!isCand(s)) for (let k = s.from; k <= s.to; k++) baseLevels.push(levels[k]!);
  if (baseLevels.length * WINDOW_SECONDS < MIN_BASELINE_SECONDS - 1e-9) return [];
  const baseline = median(baseLevels);

  return cands.map((s) => {
    const level = s.level, diff = level - baseline;
    return {
      category: "level-change" as const, channel,
      interval: { startSeconds: round2(index[s.from]! * WINDOW_SECONDS), endSeconds: round2((index[s.to]! + 1) * WINDOW_SECONDS) },
      evidence: { differenceDb: round2(diff), levelDb: round2(level), baselineDb: round2(baseline) },
    };
  }).filter((f) => Math.abs(f.evidence.differenceDb) >= MIN_DIFFERENCE_DB);
}

export function detectLevelChanges(channels: readonly Float32Array[], sampleRate: number): LevelChangeFinding[] {
  if (!(sampleRate > 0)) return [];
  return channels.flatMap((c, i) => detectChannel(c, sampleRate, i));
}
