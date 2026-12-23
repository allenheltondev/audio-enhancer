// Inconsistent speech level detection (#22, part of #17).
//
// Method (per channel, whole buffer):
//  1. Measure RMS in 100 ms windows. Windows below SILENCE_DBFS are silent and are
//     dropped from everything that follows, so pauses neither dilute the baseline
//     nor produce findings.
//  2. Over the sequence of active windows, take a local level: the 60th percentile
//     of window levels within +/-1 s of active speech. A short emphasis (<= ~0.4 s)
//     covers well under 40% of that span, so it does not move the local level.
//  3. Cut the sequence into segments wherever the local level moves more than
//     SEGMENT_SPLIT_DB from the running mean of the current segment.
//  4. Segments with < MIN_SEGMENT_ACTIVE_SECONDS of active speech are ignored.
//     Remaining segments are grouped into level clusters (within CLUSTER_DB). The
//     cluster with the most active speech (earliest unless a later one has >15% more) is the baseline.
//  5. A segment whose level differs from the baseline by >= REPORT_DB is reported;
//     adjacent same-direction segments merge into one event.
//  Under MIN_TOTAL_ACTIVE_SECONDS of active speech, or without a baseline cluster
//  holding >= MIN_SEGMENT_ACTIVE_SECONDS, nothing is reported.
// differenceDb = levelDb - baselineDb (negative: quieter than baseline).
// Segment level is the 75th percentile of window levels (ignores dips between words).
export interface LevelChangeFinding {
  category: "level-change"; channel: number;
  interval: { startSeconds: number; endSeconds: number };
  evidence: { differenceDb: number; levelDb: number; baselineDb: number };
}

const WINDOW_SECONDS = 0.1;
const SILENCE_DBFS = -50;
const LOCAL_HALF_SPAN = 10; // windows each side
const LOCAL_PERCENTILE = 0.6;
const SEGMENT_SPLIT_DB = 5;
const CLUSTER_DB = 5;
const REPORT_DB = 8;
const MIN_SEGMENT_ACTIVE_SECONDS = 1;
const MIN_TOTAL_ACTIVE_SECONDS = 2;
const LEVEL_PERCENTILE = 0.75;
const BASELINE_MARGIN = 1.15; // a later cluster must have 15% more speech to displace the earlier baseline

function percentile(values: readonly number[], p: number): number {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))]!;
}
const mean = (v: readonly number[]) => v.reduce((a, b) => a + b, 0) / v.length;

interface Seg { first: number; last: number; db: number[]; start: number; end: number; level: number }

function analyzeChannel(x: Float32Array, sampleRate: number, channel: number): LevelChangeFinding[] {
  const win = Math.max(1, Math.round(sampleRate * WINDOW_SECONDS));
  const act: { start: number; end: number; db: number }[] = [];
  for (let s = 0; s + win <= x.length || (s < x.length && s + win > x.length && x.length - s >= win / 2); s += win) {
    const e = Math.min(x.length, s + win);
    let sum = 0;
    for (let i = s; i < e; i++) { const v = x[i]!; sum += v * v; }
    const db = 10 * Math.log10(sum / (e - s) + 1e-20);
    if (Number.isFinite(db) && db >= SILENCE_DBFS) act.push({ start: s / sampleRate, end: e / sampleRate, db });
  }
  const n = act.length;
  if (n * WINDOW_SECONDS < MIN_TOTAL_ACTIVE_SECONDS) return [];

  const local = act.map((_, i) =>
    percentile(act.slice(Math.max(0, i - LOCAL_HALF_SPAN), i + LOCAL_HALF_SPAN + 1).map((w) => w.db), LOCAL_PERCENTILE));
  const ranges: [number, number][] = [];
  let from = 0, acc = [local[0]!];
  for (let i = 1; i < n; i++) {
    if (Math.abs(local[i]! - mean(acc)) > SEGMENT_SPLIT_DB) { ranges.push([from, i - 1]); from = i; acc = []; }
    acc.push(local[i]!);
  }
  ranges.push([from, n - 1]);

  const minWin = MIN_SEGMENT_ACTIVE_SECONDS / WINDOW_SECONDS - 1e-9;
  const segs: Seg[] = ranges.filter(([a, b]) => b - a + 1 >= minWin).map(([a, b]) => {
    const db = act.slice(a, b + 1).map((w) => w.db);
    return { first: a, last: b, db, start: act[a]!.start, end: act[b]!.end, level: percentile(db, LEVEL_PERCENTILE) };
  });

  const clusters: Seg[][] = [];
  for (const sg of segs) {
    const c = clusters.find((cl) => Math.abs(mean(cl.map((q) => q.level)) - sg.level) <= CLUSTER_DB);
    if (c) c.push(sg); else clusters.push([sg]);
  }
  const weight = (cl: Seg[]) => cl.reduce((a, q) => a + q.db.length, 0);
  let base: Seg[] | undefined;
  for (const cl of clusters) if (!base || weight(cl) > weight(base) * BASELINE_MARGIN) base = cl;
  if (!base || weight(base) * WINDOW_SECONDS < MIN_SEGMENT_ACTIVE_SECONDS) return [];
  const baselineDb = percentile(base.flatMap((q) => q.db), LEVEL_PERCENTILE);

  const out: LevelChangeFinding[] = [];
  let prev: { sign: number; last: Seg; f: LevelChangeFinding; db: number[] } | undefined;
  for (const sg of segs) {
    const diff = sg.level - baselineDb;
    if (base.includes(sg) || Math.abs(diff) < REPORT_DB) { prev = undefined; continue; }
    const sign = Math.sign(diff);
    if (prev && prev.sign === sign) {
      prev.db.push(...sg.db);
      prev.f.interval.endSeconds = sg.end;
      const lv = percentile(prev.db, LEVEL_PERCENTILE);
      prev.f.evidence.levelDb = lv; prev.f.evidence.differenceDb = lv - baselineDb;
      continue;
    }
    const f: LevelChangeFinding = {
      category: "level-change", channel,
      interval: { startSeconds: sg.start, endSeconds: sg.end },
      evidence: { differenceDb: diff, levelDb: sg.level, baselineDb },
    };
    out.push(f);
    prev = { sign, last: sg, f, db: [...sg.db] };
  }
  return out;
}

export function detectLevelChanges(channels: readonly Float32Array[], sampleRate: number): LevelChangeFinding[] {
  if (!(sampleRate > 0)) return [];
  return channels.flatMap((x, c) => analyzeChannel(x, sampleRate, c));
}
