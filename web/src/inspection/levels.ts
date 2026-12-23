// Sustained level changes in active speech (#22): stretches where the short-term level steps
// away from the surrounding active-speech baseline. Silent windows (pauses, leading and
// trailing silence) are excluded from both the baseline and the level measurement, so they
// neither create findings nor dilute the baseline.
//
// Thresholds, against the issue's grading bounds:
// - FRAME_SECONDS 0.05: analysis frames; reported interval edges land within one frame, well
//   inside the ~±0.35 s bound.
// - SILENCE_FLOOR_DB -60 / SILENCE_RANGE_DB 30: a frame is active when its RMS sits above the
//   absolute floor and within 30 dB of the buffer's loudest frame, keeping pauses and room
//   tone out of the measurement. A downward step larger than ~30 dB reads as silence.
// - STEP_DB 6: a frame counts as deviant at this distance from the baseline. Deliberately
//   below the ~10 dB grading bound so a true 10 dB step is always caught; natural sustained
//   variation (a few dB) stays under it.
// - REPORT_DB 8: a run is reported only when its median level ends up at least this far from
//   the baseline, again below the ~10 dB bound so true steps are never dropped by measurement
//   error, while the reported differenceDb stays the measured (signed) value.
// - MIN_SEGMENT_SECONDS 0.8: a run needs this much deviant active speech. A short natural
//   emphasis (<=0.4 s) never reaches it; a sustained (>=1 s) step always does, allowing for
//   boundary frames that straddle the step.
// - MIN_TOTAL_ACTIVE_SECONDS 2 / MIN_BASELINE_SECONDS 0.5: under ~2 s of active speech in
//   total, or without baseline active speech outside the candidate runs, nothing is reported
//   rather than guessed.
// - BRIDGE_GAP_SECONDS 0.25: deviant frames separated by less non-deviant active speech than
//   this stay one run; silent gaps never split a run, so a pause inside a stepped stretch
//   does not break it into pieces.
//
// The baseline is the median active-frame level, refined by re-medianing the non-deviant
// frames over a few passes so a large deviant minority cannot drag it. A deviant stretch
// covering half or more of the active speech leaves no clear surrounding baseline and yields
// no finding. Unit tested in levels.test.ts.
export interface LevelChangeFinding {
  category: "level-change";
  channel: number;
  interval: { startSeconds: number; endSeconds: number };
  evidence: { differenceDb: number; levelDb: number; baselineDb: number };
}

const FRAME_SECONDS = 0.05;
const SILENCE_FLOOR_DB = -60;
const SILENCE_RANGE_DB = 30;
const STEP_DB = 6;
const REPORT_DB = 8;
const MIN_SEGMENT_SECONDS = 0.8;
const MIN_TOTAL_ACTIVE_SECONDS = 2;
const MIN_BASELINE_SECONDS = 0.5;
const BRIDGE_GAP_SECONDS = 0.25;
const MAX_BASELINE_PASSES = 5;

interface Frame {
  startSeconds: number;
  endSeconds: number;
  levelDb: number;
}

interface Run {
  sign: number;
  frames: Frame[];
  startSeconds: number;
  endSeconds: number;
}

const round1 = (x: number) => Math.round(x * 10) / 10;
const round3 = (x: number) => Math.round(x * 1000) / 1000;

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Active (non-silent) frames of one channel, with their RMS level in dBFS. */
function activeFrames(channel: Float32Array, sampleRate: number): Frame[] {
  const frameSamples = Math.max(1, Math.round(FRAME_SECONDS * sampleRate));
  const count = Math.ceil(channel.length / frameSamples);
  const levels = new Array<number>(count);
  for (let f = 0; f < count; f++) {
    const from = f * frameSamples;
    const to = Math.min(channel.length, from + frameSamples);
    let sum = 0;
    for (let i = from; i < to; i++) sum += channel[i]! * channel[i]!;
    levels[f] = 20 * Math.log10(Math.sqrt(sum / (to - from)) + 1e-10);
  }
  let peak = -Infinity;
  for (const level of levels) if (level > peak) peak = level;
  const threshold = Math.max(SILENCE_FLOOR_DB, peak - SILENCE_RANGE_DB);
  const frames: Frame[] = [];
  for (let f = 0; f < count; f++) {
    if (levels[f]! > threshold) {
      frames.push({
        startSeconds: (f * frameSamples) / sampleRate,
        endSeconds: Math.min(channel.length, (f + 1) * frameSamples) / sampleRate,
        levelDb: levels[f]!,
      });
    }
  }
  return frames;
}

/**
 * Groups deviant frames into runs. Same-sign deviant frames stay in one run across silent gaps
 * and across up to BRIDGE_GAP_SECONDS of non-deviant active speech; anything longer starts a
 * new run.
 */
function groupRuns(frames: readonly Frame[], deviant: readonly boolean[], baselineDb: number): Run[] {
  const runs: Run[] = [];
  let current: Run | undefined;
  let gap = 0;
  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i]!;
    if (!deviant[i]) {
      if (current) gap += frame.endSeconds - frame.startSeconds;
      continue;
    }
    const sign = frame.levelDb > baselineDb ? 1 : -1;
    if (current && current.sign === sign && gap <= BRIDGE_GAP_SECONDS + 1e-9) {
      current.frames.push(frame);
      current.endSeconds = frame.endSeconds;
    } else {
      if (current) runs.push(current);
      current = { sign, frames: [frame], startSeconds: frame.startSeconds, endSeconds: frame.endSeconds };
    }
    gap = 0;
  }
  if (current) runs.push(current);
  return runs;
}

function detectChannel(channel: Float32Array, sampleRate: number, index: number): LevelChangeFinding[] {
  const frames = activeFrames(channel, sampleRate);
  const seconds = (f: Frame) => f.endSeconds - f.startSeconds;
  const totalActive = frames.reduce((sum, f) => sum + seconds(f), 0);
  if (totalActive < MIN_TOTAL_ACTIVE_SECONDS) return [];

  // Settle the baseline: median of all active frames, refined against the non-deviant ones.
  let baselineDb = median(frames.map((f) => f.levelDb));
  for (let pass = 0; pass < MAX_BASELINE_PASSES; pass++) {
    const deviant = frames.map((f) => Math.abs(f.levelDb - baselineDb) >= STEP_DB);
    const context = frames.filter((_, i) => !deviant[i]);
    if (context.reduce((sum, f) => sum + seconds(f), 0) < MIN_BASELINE_SECONDS) return [];
    const refined = median(context.map((f) => f.levelDb));
    const settled = Math.abs(refined - baselineDb) < 0.01;
    baselineDb = refined;
    if (settled) break;
  }

  const deviant = frames.map((f) => Math.abs(f.levelDb - baselineDb) >= STEP_DB);
  const contextSeconds = frames.reduce((sum, f, i) => sum + (deviant[i] ? 0 : seconds(f)), 0);
  if (contextSeconds < MIN_BASELINE_SECONDS) return [];

  const findings: LevelChangeFinding[] = [];
  for (const run of groupRuns(frames, deviant, baselineDb)) {
    const activeSeconds = run.frames.reduce((sum, f) => sum + seconds(f), 0);
    if (activeSeconds < MIN_SEGMENT_SECONDS) continue;
    const levelDb = median(run.frames.map((f) => f.levelDb));
    const differenceDb = levelDb - baselineDb;
    if (Math.abs(differenceDb) < REPORT_DB) continue;
    findings.push({
      category: "level-change",
      channel: index,
      interval: { startSeconds: round3(run.startSeconds), endSeconds: round3(run.endSeconds) },
      evidence: { differenceDb: round1(differenceDb), levelDb: round1(levelDb), baselineDb: round1(baselineDb) },
    });
  }
  return findings;
}

/**
 * Detects sustained level steps in active speech, synchronously over the whole buffer: one
 * finding per affected channel per merged event, [] when there is nothing to report (silence,
 * empty input, uniform speech, short emphases, insufficient context). Silent windows are
 * excluded from the baseline and the level measurement alike.
 */
export function detectLevelChanges(channels: readonly Float32Array[], sampleRate: number): LevelChangeFinding[] {
  if (!(sampleRate > 0)) return [];
  const findings: LevelChangeFinding[] = [];
  for (let c = 0; c < channels.length; c++) {
    const channel = channels[c]!;
    if (channel.length === 0) continue;
    findings.push(...detectChannel(channel, sampleRate, c));
  }
  return findings;
}
