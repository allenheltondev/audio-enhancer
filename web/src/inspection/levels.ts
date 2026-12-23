// Sustained speech-level inconsistency detector (#22, part of #17).
//
// detectLevelChanges compares sustained active speech against its local baseline
// and reports stretches whose level steps away from the surrounding active-speech
// level. Silent windows are excluded from both the level and the baseline, so
// pauses inside or around speech neither create findings nor dilute the baseline.
//
// Method, per channel:
// 1. Frame the whole buffer (40 ms window, 20 ms hop) and measure each frame's
//    RMS level in dBFS.
// 2. A frame counts as active speech when its level is at most 30 dB below the
//    channel's 90th-percentile frame level and at or above an absolute -50 dBFS
//    floor. Anything quieter is treated as silence.
// 3. With under 2 s of active speech in total, report nothing (insufficient
//    context).
// 4. Smooth each active frame's level with a median over its active neighbors
//    within +/-0.08 s (suppresses syllabic fluctuation); the median smoothed
//    level over all active frames is the channel's typical level.
// 5. Seed candidate events from active frames whose smoothed level deviates from
//    the typical level by 7 dB or more, grouping frames at most 0.5 s apart into
//    one seed. A seed's level is the median smoothed level of its frames.
// 6. Assign every active frame to the nearest level among {typical} + {seed
//    levels} (ties stay with typical). A seed's members are the frames assigned
//    to it, so a candidate grows past its seed frames to cover the whole stepped
//    stretch, including syllabic troughs that fall under the 7 dB seed
//    threshold. Seeds that attract no frames are dropped.
// 7. Merge runs whose levels are within 3 dB of each other when the gap between
//    them is at most 0.5 s, or at most 2 s with no active frame in between that
//    belongs to the typical level or to a third run. This merges a stepped
//    stretch across a pause without merging distinct events separated by
//    baseline speech.
// 8. Keep runs with at least 0.7 s of active speech (a sustained step of 1 s or
//    more still qualifies after edge effects; emphases up to ~0.4 s do not) and
//    with sufficient local baseline: active frames assigned to the typical level
//    within +/-8 s of the run, either at least 0.5 s on both sides of the run or
//    at least max(1 s, twice the run's active duration) on one side. Without
//    such context, report nothing rather than guess; in particular an even
//    permanent split between two levels has no clear baseline and yields no
//    finding.
// 9. Report the run when its median level differs from the context median by
//    8 dB or more. differenceDb is signed: positive when the run is louder than
//    its baseline.
//
// Limits: a step that pushes audio below the active floor (-50 dBFS, or 30 dB
// under the channel's typical level) is indistinguishable from silence and is
// not reported; when one level covers most of the active speech, the minority
// stretch is reported as the inconsistency.

export interface LevelChangeFinding {
  category: "level-change";
  channel: number;
  interval: { startSeconds: number; endSeconds: number };
  evidence: { differenceDb: number; levelDb: number; baselineDb: number };
}

const FRAME_WINDOW_S = 0.04;
const FRAME_HOP_S = 0.02;
const ACTIVE_FLOOR_DBFS = -50;
const ACTIVE_BELOW_PEAK_DB = 30;
const PEAK_PERCENTILE = 0.9;
const SMOOTH_HALF_WINDOW_S = 0.08;
const SEED_DEVIATION_DB = 7;
const MERGE_GAP_S = 0.5;
const SILENT_MERGE_GAP_S = 2;
const LEVEL_MERGE_DB = 3;
const MIN_TOTAL_ACTIVE_S = 2;
const MIN_RUN_ACTIVE_S = 0.7;
const MIN_CONTEXT_ACTIVE_S = 1;
const SIDE_CONTEXT_ACTIVE_S = 0.5;
const ONE_SIDED_CONTEXT_RATIO = 2;
const CONTEXT_RANGE_S = 8;
const REPORT_DIFFERENCE_DB = 8;
const RMS_FLOOR = 1e-7; // -140 dBFS

const round2 = (x: number) => Math.round(x * 100) / 100;

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function detectLevelChanges(
  channels: readonly Float32Array[],
  sampleRate: number,
): LevelChangeFinding[] {
  if (!(sampleRate > 0)) return [];
  const findings: LevelChangeFinding[] = [];
  for (let channel = 0; channel < channels.length; channel++) {
    findings.push(...detectChannelLevels(channels[channel]!, sampleRate, channel));
  }
  return findings;
}

interface Run {
  members: number[]; // active frame indices assigned to this run
  seeds: number[]; // seed indices merged into this run
  first: number;
  last: number;
}

function detectChannelLevels(samples: Float32Array, sampleRate: number, channel: number): LevelChangeFinding[] {
  const n = samples.length;
  if (n === 0) return [];
  const window = Math.max(1, Math.round(FRAME_WINDOW_S * sampleRate));
  const hop = Math.max(1, Math.round(FRAME_HOP_S * sampleRate));
  const hopS = hop / sampleRate;

  const starts: number[] = [];
  for (let s = 0; s + window <= n; s += hop) starts.push(s);
  if (starts.length === 0) starts.push(0); // buffer shorter than one window
  const ends = starts.map((s) => Math.min(s + window, n));

  const dbs = starts.map((s, i) => {
    const e = ends[i]!;
    let sum = 0;
    for (let j = s; j < e; j++) { const v = samples[j]!; sum += v * v; }
    const db = 20 * Math.log10(Math.max(Math.sqrt(sum / (e - s)), RMS_FLOOR));
    return Number.isFinite(db) ? db : 20 * Math.log10(RMS_FLOOR);
  });
  const frameStartS = (i: number) => starts[i]! / sampleRate;
  const frameEndS = (i: number) => ends[i]! / sampleRate;

  // Active speech mask: within 30 dB of the typical (90th percentile) level,
  // above the absolute floor.
  const sorted = [...dbs].sort((a, b) => a - b);
  const peak = sorted[Math.floor(PEAK_PERCENTILE * (sorted.length - 1))]!;
  const activeThreshold = Math.max(ACTIVE_FLOOR_DBFS, peak - ACTIVE_BELOW_PEAK_DB);
  const active = dbs.map((db) => db >= activeThreshold);
  const activeIdx: number[] = [];
  active.forEach((isActive, i) => { if (isActive) activeIdx.push(i); });
  if (activeIdx.length * hopS < MIN_TOTAL_ACTIVE_S) return [];

  // Smoothed level per active frame: median of active neighbors within +/-0.08 s.
  const halfWin = Math.max(1, Math.round(SMOOTH_HALF_WINDOW_S / hopS));
  const smoothed = dbs.map((db, i) => {
    if (!active[i]) return db;
    const neighbors: number[] = [];
    for (let j = Math.max(0, i - halfWin); j <= Math.min(dbs.length - 1, i + halfWin); j++) {
      if (active[j]) neighbors.push(dbs[j]!);
    }
    return median(neighbors);
  });
  const typical = median(activeIdx.map((i) => smoothed[i]!));

  // Seed candidates from frames that deviate strongly from the typical level.
  const strong = activeIdx.filter((i) => Math.abs(smoothed[i]! - typical) >= SEED_DEVIATION_DB);
  if (strong.length === 0) return [];
  const seedFrames: number[][] = [];
  for (const i of strong) {
    const last = seedFrames[seedFrames.length - 1];
    if (last && frameStartS(i) - frameEndS(last[last.length - 1]!) <= MERGE_GAP_S) last.push(i);
    else seedFrames.push([i]);
  }
  const seedLevels = seedFrames.map((frames) => median(frames.map((i) => smoothed[i]!)));

  // Assign every active frame to the nearest level (typical = -1, seeds = index).
  const assign = new Array<number>(dbs.length).fill(-1);
  for (const i of activeIdx) {
    const level = smoothed[i]!;
    let best = -1;
    let bestDist = Math.abs(level - typical);
    for (let k = 0; k < seedLevels.length; k++) {
      const d = Math.abs(level - seedLevels[k]!);
      if (d < bestDist) { bestDist = d; best = k; }
    }
    assign[i] = best;
  }

  // One run per seed that attracted frames.
  const runs: Run[] = [];
  for (let k = 0; k < seedLevels.length; k++) {
    const members = activeIdx.filter((i) => assign[i] === k);
    if (members.length === 0) continue;
    runs.push({ members, seeds: [k], first: members[0]!, last: members[members.length - 1]! });
  }
  if (runs.length === 0) return [];
  runs.sort((a, b) => a.first - b.first);

  // Merge runs at the same level across short or purely silent gaps.
  const runLevel = (run: Run) => median(run.members.map((i) => smoothed[i]!));
  const merged: Run[] = [];
  for (const run of runs) {
    const prev = merged[merged.length - 1];
    if (prev && Math.abs(runLevel(prev) - runLevel(run)) <= LEVEL_MERGE_DB) {
      const gapS = frameStartS(run.first) - frameEndS(prev.last);
      let bridge = gapS <= MERGE_GAP_S;
      if (!bridge && gapS <= SILENT_MERGE_GAP_S) {
        const own = new Set([...prev.seeds, ...run.seeds]);
        bridge = true;
        for (let j = prev.last + 1; j < run.first; j++) {
          if (!active[j]) continue;
          const a = assign[j]!;
          if (a === -1 || !own.has(a)) { bridge = false; break; }
        }
      }
      if (bridge) {
        prev.members = [...prev.members, ...run.members].sort((a, b) => a - b);
        prev.seeds.push(...run.seeds);
        prev.first = Math.min(prev.first, run.first);
        prev.last = Math.max(prev.last, run.last);
        continue;
      }
    }
    merged.push({ members: [...run.members], seeds: [...run.seeds], first: run.first, last: run.last });
  }

  // Evaluate each run against its local baseline (active frames that belong to
  // the typical level).
  const findings: LevelChangeFinding[] = [];
  for (const run of merged) {
    const runActiveS = run.members.length * hopS;
    if (runActiveS < MIN_RUN_ACTIVE_S) continue;
    const startSeconds = frameStartS(run.first);
    const endSeconds = frameEndS(run.last);
    const left: number[] = [];
    const right: number[] = [];
    const inside: number[] = [];
    for (const i of activeIdx) {
      if (assign[i] !== -1) continue;
      if (frameEndS(i) < startSeconds - CONTEXT_RANGE_S) continue;
      if (frameStartS(i) > endSeconds + CONTEXT_RANGE_S) continue;
      if (frameEndS(i) <= startSeconds) left.push(i);
      else if (frameStartS(i) >= endSeconds) right.push(i);
      else inside.push(i);
    }
    const leftS = left.length * hopS;
    const rightS = right.length * hopS;
    const contextS = (left.length + right.length + inside.length) * hopS;
    const twoSided = leftS >= SIDE_CONTEXT_ACTIVE_S && rightS >= SIDE_CONTEXT_ACTIVE_S;
    const oneSided = contextS >= Math.max(MIN_CONTEXT_ACTIVE_S, ONE_SIDED_CONTEXT_RATIO * runActiveS);
    if (!twoSided && !oneSided) continue;
    const context = [...left, ...right, ...inside];
    const levelDb = median(run.members.map((i) => smoothed[i]!));
    const baselineDb = median(context.map((i) => smoothed[i]!));
    const differenceDb = levelDb - baselineDb;
    if (Math.abs(differenceDb) < REPORT_DIFFERENCE_DB) continue;
    findings.push({
      category: "level-change",
      channel,
      interval: { startSeconds: round2(startSeconds), endSeconds: round2(endSeconds) },
      evidence: {
        differenceDb: round2(differenceDb),
        levelDb: round2(levelDb),
        baselineDb: round2(baselineDb),
      },
    });
  }
  return findings;
}
