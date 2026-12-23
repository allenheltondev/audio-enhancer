// Sustained speech-level inconsistency detection (#22, part of #17, on the #18 finding
// schema). Compares sustained active speech against its surrounding active-speech
// baseline, excluding silent windows from both, and reports level steps in dB.
//
// Algorithm, per channel:
// 1. Frame the buffer (50 ms window, 25 ms hop) and measure each frame's level in
//    dBFS (20*log10 of RMS; digital silence clamps to -100).
// 2. Classify frames: a frame is silent when its level is below
//    max(peakDb - 30, -70 dBFS), where peakDb is the 95th percentile frame level.
//    Silent frames are excluded from every measurement below, so pauses inside or
//    around speech neither create findings nor dilute the baseline.
// 3. Bail out when the whole buffer holds under 2.0 s of active speech (insufficient
//    context). The reference level M is the median of the active frame levels.
// 4. Mark active frames that deviate from M by 6 dB or more (high or low), and group
//    same-sign marks into runs: consecutive marks merge when their start times are
//    at most 0.75 s apart (bridging pauses and momentary dips inside one event);
//    an opposite-sign mark always breaks a run.
// 5. For each run, the event span runs from the first mark's window start to the
//    last mark's window end. Its level is the median of the active frames inside
//    the span; the baseline is the median of the active frames outside it. The run
//    is reported when it holds at least 0.7 s of active speech (a sustained step;
//    a short emphasis of 0.4 s stays under), the baseline holds at least 0.5 s of
//    active speech (otherwise there is no context to compare against), and the
//    signed difference level - baseline is at least 8 dB in magnitude (a true 10 dB
//    step measures close to 10, so 8 leaves margin for measurement error while
//    uniform speech, whose natural variation stays well under, is not reported).
//
// Thresholds (all documented above): window 50 ms, hop 25 ms, silent below
// max(peak - 30 dB, -70 dBFS), mark at +/-6 dB from the median, merge gap 0.75 s,
// minimum event 0.7 s active, minimum total 2.0 s active, minimum baseline 0.5 s
// active, report at |difference| >= 8 dB.
export interface LevelChangeFinding {
  category: "level-change";
  channel: number;
  interval: { startSeconds: number; endSeconds: number };
  evidence: { differenceDb: number; levelDb: number; baselineDb: number };
}

const WINDOW_SECONDS = 0.05;
const HOP_SECONDS = 0.025;
const SILENCE_BELOW_PEAK_DB = 30;
const SILENCE_FLOOR_DBFS = -70;
const LEVEL_CLAMP_DBFS = -100;
const MARK_DEVIATION_DB = 6;
const MERGE_GAP_SECONDS = 0.75;
const MIN_EVENT_ACTIVE_SECONDS = 0.7;
const MIN_TOTAL_ACTIVE_SECONDS = 2.0;
const MIN_BASELINE_ACTIVE_SECONDS = 0.5;
const REPORT_DIFFERENCE_DB = 8;

const round = (x: number, digits: number) => {
  const f = 10 ** digits;
  return Math.round(x * f) / f;
};

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length / 2;
  return sorted.length % 2 === 1
    ? sorted[Math.floor(mid)]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index]!;
}

// Frame levels in dBFS, plus the frame geometry needed to map frames back to seconds.
function frameLevels(samples: Float32Array, sampleRate: number) {
  const window = Math.max(1, Math.round(WINDOW_SECONDS * sampleRate));
  const hop = Math.max(1, Math.round(HOP_SECONDS * sampleRate));
  const count = samples.length >= window ? Math.floor((samples.length - window) / hop) + 1 : 0;
  const levels: number[] = [];
  for (let f = 0; f < count; f++) {
    const start = f * hop;
    let sum = 0;
    for (let i = start; i < start + window; i++) {
      const s = samples[i]!;
      sum += Number.isFinite(s) ? s * s : 0;
    }
    const rms = Math.sqrt(sum / window);
    levels.push(rms > 0 ? Math.max(LEVEL_CLAMP_DBFS, 20 * Math.log10(rms)) : LEVEL_CLAMP_DBFS);
  }
  return { levels, window, hop, count };
}

function detectChannel(samples: Float32Array, sampleRate: number): Omit<LevelChangeFinding, "channel">[] {
  const { levels, window, hop, count } = frameLevels(samples, sampleRate);
  if (count === 0) return [];
  const hopSeconds = hop / sampleRate;
  const windowSeconds = window / sampleRate;
  const frameStart = (f: number) => (f * hop) / sampleRate;

  const peakDb = percentile(levels, 0.95);
  const activeThreshold = Math.max(peakDb - SILENCE_BELOW_PEAK_DB, SILENCE_FLOOR_DBFS);
  const active = levels.map((l) => l >= activeThreshold);
  const activeCount = active.filter(Boolean).length;
  if (activeCount * hopSeconds < MIN_TOTAL_ACTIVE_SECONDS) return [];

  const reference = median(levels.filter((_, i) => active[i]));
  // +1 high, -1 low, 0 unmarked (silent frames are never marked).
  const marks = levels.map((l, i) =>
    !active[i] ? 0 : l >= reference + MARK_DEVIATION_DB ? 1 : l <= reference - MARK_DEVIATION_DB ? -1 : 0,
  );

  // Group same-sign marks into runs, bridging gaps up to MERGE_GAP_SECONDS.
  const runs: { sign: number; first: number; last: number }[] = [];
  for (let f = 0; f < count; f++) {
    const mark = marks[f]!;
    if (mark === 0) continue;
    const run = runs[runs.length - 1];
    if (run && run.sign === mark && frameStart(f) - frameStart(run.last) <= MERGE_GAP_SECONDS) {
      run.last = f;
    } else {
      runs.push({ sign: mark, first: f, last: f });
    }
  }

  const findings: Omit<LevelChangeFinding, "channel">[] = [];
  for (const run of runs) {
    const inSpan = (i: number) => i >= run.first && i <= run.last;
    const spanLevels = levels.filter((_, i) => active[i] && inSpan(i));
    const activeSeconds = spanLevels.length * hopSeconds;
    if (activeSeconds < MIN_EVENT_ACTIVE_SECONDS) continue;
    const outsideLevels = levels.filter((_, i) => active[i] && !inSpan(i));
    if (outsideLevels.length * hopSeconds < MIN_BASELINE_ACTIVE_SECONDS) continue;
    const levelDb = median(spanLevels);
    const baselineDb = median(outsideLevels);
    const differenceDb = levelDb - baselineDb;
    if (Math.abs(differenceDb) < REPORT_DIFFERENCE_DB) continue;
    findings.push({
      category: "level-change",
      interval: {
        startSeconds: round(frameStart(run.first), 3),
        endSeconds: round(frameStart(run.last) + windowSeconds, 3),
      },
      evidence: {
        differenceDb: round(differenceDb, 2),
        levelDb: round(levelDb, 2),
        baselineDb: round(baselineDb, 2),
      },
    });
  }
  return findings;
}

// Synchronous whole-buffer detection: one equal-length Float32Array per channel.
// Returns one finding per affected channel per merged event, [] when there is
// nothing to report (silence, empty input, uniform levels, insufficient context).
export function detectLevelChanges(
  channels: readonly Float32Array[],
  sampleRate: number,
): LevelChangeFinding[] {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) return [];
  const findings: LevelChangeFinding[] = [];
  channels.forEach((samples, channel) => {
    for (const finding of detectChannel(samples, sampleRate)) {
      findings.push({ ...finding, channel });
    }
  });
  return findings;
}
