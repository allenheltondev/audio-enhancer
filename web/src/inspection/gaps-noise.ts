// Gaps and noise inspection (#24, part of #17): per channel, flags long digital-silence
// gaps and sustained rises of the non-speech noise floor. The two are measured
// independently — silence from sample peaks, noise from the floor of frame levels — so a
// silent gap inside otherwise steady room tone yields a silence finding only, and an
// elevated floor with no long gap yields a noise finding only.
//
// Thresholds (seconds unless noted; measured on 50 ms frames with a 25 ms hop):
// - SILENCE_PEAK = 1e-3 (-60 dBFS): a frame whose peak sample is at or below this is
//   digital/near-digital silence. Exact zeros and 16-bit LSB dither qualify; quiet
//   speech and room tone (peaks well above -60 dBFS) do not.
// - SILENCE_GAP_MIN_SECONDS = 2.5: a run of silent frames at least this long is a
//   "silence" finding (triggered at 2.45 s to allow for frame-edge measurement error;
//   a ~1 s gap is not reported). Runs bridge up to 2 non-silent frames so an isolated
//   click does not split a gap, and run edges are refined to 5 ms by scanning samples
//   outward, so reported intervals sit well inside the ±0.35 s the issue allows.
// - options.intentionalPauses: silence covered by these intervals is subtracted before
//   measuring; an uncovered remainder of 2.5 s or more is reported for the remainder.
// - Noise floor: per-frame RMS dBFS (clamped at -120). The floor track is the 20th
//   percentile of frame levels over a centered 0.6 s window, ignoring silent frames
//   (digital silence is not floor evidence). A candidate event is a span where the
//   floor sits at least NOISE_RISE_TRIGGER_DB = 12 dB above its surroundings, found
//   both against the global 10th percentile of the floor track and against local
//   up/down edges over the previous 3 s (which catches events that dominate the
//   channel). Only the first frame of a rise or drop counts as an edge — later
//   frames see the same history and would emit degenerate runs that merge into
//   the event. Candidates that overlap or nearly touch are merged, and refined
//   intervals that overlap are merged again, so one event yields one finding per
//   channel and overlapping windows are never double-counted.
// - NOISE_EVENT_MIN_SECONDS = 2: after edge refinement (trimming low edge frames,
//   expanding into adjacent elevated ones) the event must span at least 2 s (triggered
//   at 1.9 s). Rises of ~15 dB or more are what the issue asks to flag; the 12 dB
//   trigger leaves room for estimation error, and the reported differenceDb is the
//   measured value (noiseFloorDb - baselineDb, signed).
// - Evidence and missing data: baselineDb is the 10th percentile of frame levels in the
//   surrounding non-silent audio (within 4 s of the event, else anywhere outside it);
//   at least 0.5 s of such context is required, otherwise the event is not reported
//   rather than guessed. noiseFloorDb is the 10th percentile inside the event. An
//   event whose frame levels spread more than 6 dB (p90 - p10) is speech-like rather
//   than a steady floor and is skipped, so speech itself is not mistaken for noise.
//   Empty input, empty channels, and channels with no usable frames yield no findings.

export interface IntentionalPause {
  start: number;
  end: number;
}

export interface GapsNoiseOptions {
  intentionalPauses?: readonly IntentionalPause[];
}

export interface GapsNoiseEvidence {
  durationSeconds: number;
  noiseFloorDb?: number;
  baselineDb?: number;
  differenceDb?: number;
}

export interface GapsNoiseFinding {
  category: "silence" | "noise";
  channel: number;
  interval: { startSeconds: number; endSeconds: number };
  evidence: GapsNoiseEvidence;
}

/** A frame at or below this peak sample (-60 dBFS) counts as digital/near-digital silence. */
export const SILENCE_PEAK = 1e-3;
/** A silent run at least this long is reported as a silence finding. */
export const SILENCE_GAP_MIN_SECONDS = 2.5;
/** A noise-floor rise must span at least this long to be reported. */
export const NOISE_EVENT_MIN_SECONDS = 2;
/** Measured floor rise that triggers a noise finding; rises of ~15 dB or more are reported. */
export const NOISE_RISE_TRIGGER_DB = 12;

const FRAME_SECONDS = 0.05;
const HOP_SECONDS = 0.025;
const SILENCE_TRIGGER_SECONDS = SILENCE_GAP_MIN_SECONDS - 0.05;
const SILENCE_BRIDGE_FRAMES = 2;
const EDGE_SUBFRAME_SECONDS = 0.005;
const EDGE_SCAN_SECONDS = 0.1;
const DB_FLOOR = -120;
const FLOOR_WINDOW_SECONDS = 0.6;
const FLOOR_PERCENTILE = 0.2;
const FLOOR_MIN_FRAMES = 6;
const NOISE_TRIGGER_SECONDS = NOISE_EVENT_MIN_SECONDS - 0.1;
const NOISE_BRIDGE_SECONDS = 0.25;
const MERGE_GAP_SECONDS = 0.3;
const CANDIDATE_MIN_SECONDS = 0.3;
const EDGE_LOOKBACK_SECONDS = 3;
const EDGE_GUARD_SECONDS = 0.15;
const EDGE_MIN_HISTORY_SECONDS = 0.5;
const REFINE_MARGIN_DB = 6;
const REFINE_MAX_SECONDS = 0.75;
const TRIM_MAX_SECONDS = 1;
const CONTEXT_MARGIN_SECONDS = 4;
const CONTEXT_MIN_SECONDS = 0.5;
const LEVEL_PERCENTILE = 0.1;
const SPEECH_SPREAD_DB = 6;

const round3 = (x: number) => Math.round(x * 1000) / 1000;
const round1 = (x: number) => Math.round(x * 10) / 10;

interface Frame {
  startSeconds: number;
  endSeconds: number;
  peak: number;
  levelDb: number;
  silent: boolean;
}

interface Run {
  start: number;
  end: number;
}

function analyzeFrames(samples: Float32Array, sampleRate: number): Frame[] {
  const frameLength = Math.max(1, Math.round(FRAME_SECONDS * sampleRate));
  const hop = Math.max(1, Math.round(HOP_SECONDS * sampleRate));
  const frames: Frame[] = [];
  for (let start = 0; start + frameLength <= samples.length; start += hop) {
    let peak = 0;
    let sum = 0;
    for (let i = start; i < start + frameLength; i++) {
      const v = samples[i]!;
      const a = v < 0 ? -v : v;
      if (a > peak) peak = a;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / frameLength);
    frames.push({
      startSeconds: start / sampleRate,
      endSeconds: (start + frameLength) / sampleRate,
      peak,
      levelDb: rms > 0 ? Math.max(DB_FLOOR, 20 * Math.log10(rms)) : DB_FLOOR,
      silent: peak <= SILENCE_PEAK,
    });
  }
  return frames;
}

/** Linear-interpolated percentile of the sorted values. */
function percentile(values: readonly number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  if (n === 0) return NaN;
  const index = (n - 1) * p;
  const lo = Math.floor(index);
  const hi = Math.ceil(index);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (index - lo);
}

function rangePeak(samples: Float32Array, sampleRate: number, startSeconds: number, endSeconds: number): number {
  const from = Math.max(0, Math.round(startSeconds * sampleRate));
  const to = Math.min(samples.length, Math.round(endSeconds * sampleRate));
  let peak = 0;
  for (let i = from; i < to; i++) {
    const v = samples[i]!;
    const a = v < 0 ? -v : v;
    if (a > peak) peak = a;
  }
  return peak;
}

function rangeRms(samples: Float32Array, sampleRate: number, startSeconds: number, endSeconds: number): number {
  const from = Math.max(0, Math.round(startSeconds * sampleRate));
  const to = Math.min(samples.length, Math.round(endSeconds * sampleRate));
  if (to <= from) return 0;
  let sum = 0;
  for (let i = from; i < to; i++) {
    const v = samples[i]!;
    sum += v * v;
  }
  return Math.sqrt(sum / (to - from));
}

// ---------------------------------------------------------------------------------------------
// Silence

/** Maximal runs of silent frames, bridging up to SILENCE_BRIDGE_FRAMES non-silent frames (clicks). */
function silentRuns(frames: readonly Frame[]): Array<{ first: number; last: number }> {
  const runs: Array<{ first: number; last: number }> = [];
  let i = 0;
  while (i < frames.length) {
    if (!frames[i]!.silent) {
      i++;
      continue;
    }
    let last = i;
    let k = i + 1;
    while (k < frames.length) {
      if (frames[k]!.silent) {
        last = k;
        k++;
        continue;
      }
      let m = k;
      while (m < frames.length && !frames[m]!.silent && m - k < SILENCE_BRIDGE_FRAMES) m++;
      if (m < frames.length && frames[m]!.silent && m - k <= SILENCE_BRIDGE_FRAMES) {
        last = m;
        k = m + 1;
      } else break;
    }
    runs.push({ first: i, last });
    i = last + 1;
  }
  return runs;
}

/** Refines a silent run's edges to 5 ms by scanning samples outward from the frame grid. */
function refineSilenceEdges(
  samples: Float32Array,
  sampleRate: number,
  frames: readonly Frame[],
  first: number,
  last: number,
  durationSeconds: number,
): Run {
  let start = frames[first]!.startSeconds;
  let end = frames[last]!.endSeconds;
  if (first === 0) {
    start = 0;
  } else {
    const steps = Math.ceil(Math.min(EDGE_SCAN_SECONDS, start) / EDGE_SUBFRAME_SECONDS);
    for (let k = 1; k <= steps; k++) {
      const subEnd = start - (k - 1) * EDGE_SUBFRAME_SECONDS;
      const subStart = Math.max(0, start - k * EDGE_SUBFRAME_SECONDS);
      if (rangePeak(samples, sampleRate, subStart, subEnd) > SILENCE_PEAK) {
        start = subEnd;
        break;
      }
    }
  }
  const steps = Math.ceil(Math.min(EDGE_SCAN_SECONDS, durationSeconds - end) / EDGE_SUBFRAME_SECONDS);
  let found = false;
  for (let k = 1; k <= steps; k++) {
    const subStart = end + (k - 1) * EDGE_SUBFRAME_SECONDS;
    const subEnd = Math.min(durationSeconds, end + k * EDGE_SUBFRAME_SECONDS);
    if (rangePeak(samples, sampleRate, subStart, subEnd) > SILENCE_PEAK) {
      end = subStart;
      found = true;
      break;
    }
  }
  if (!found && last === frames.length - 1) end = durationSeconds;
  return { start, end };
}

/** The parts of [start, end] not covered by any intentional pause. */
function subtractPauses(start: number, end: number, pauses: readonly IntentionalPause[]): Run[] {
  const clipped = pauses
    .map((p) => ({ start: Math.max(p.start, start), end: Math.min(p.end, end) }))
    .filter((p) => p.end > p.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const pieces: Run[] = [];
  let cursor = start;
  for (const p of clipped) {
    if (p.start > cursor) pieces.push({ start: cursor, end: Math.min(p.start, end) });
    cursor = Math.max(cursor, p.end);
    if (cursor >= end) break;
  }
  if (cursor < end) pieces.push({ start: cursor, end });
  return pieces;
}

function detectSilence(
  samples: Float32Array,
  sampleRate: number,
  frames: readonly Frame[],
  channel: number,
  pauses: readonly IntentionalPause[],
  durationSeconds: number,
): GapsNoiseFinding[] {
  const findings: GapsNoiseFinding[] = [];
  for (const run of silentRuns(frames)) {
    const { start, end } = refineSilenceEdges(samples, sampleRate, frames, run.first, run.last, durationSeconds);
    for (const piece of subtractPauses(start, end, pauses)) {
      if (piece.end - piece.start < SILENCE_TRIGGER_SECONDS) continue;
      const startSeconds = round3(piece.start);
      const endSeconds = round3(piece.end);
      const evidence: GapsNoiseEvidence = { durationSeconds: round3(endSeconds - startSeconds) };
      // The floor inside the gap, when there is measurable energy (near-digital silence);
      // exact digital silence has none, so the field is omitted rather than -Infinity.
      const rms = rangeRms(samples, sampleRate, piece.start, piece.end);
      if (rms > 0) evidence.noiseFloorDb = round1(Math.max(DB_FLOOR, 20 * Math.log10(rms)));
      findings.push({ category: "silence", channel, interval: { startSeconds, endSeconds }, evidence });
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------------------------
// Noise

/** Positions in `order` of the usable frames in [t - lookback, t - guard] (the past context). */
function priorRange(order: readonly number[], frames: readonly Frame[], pos: number, t: number): [number, number] | undefined {
  let lo = pos - 1;
  while (lo >= 0 && frames[order[lo]!]!.startSeconds >= t - EDGE_LOOKBACK_SECONDS) lo--;
  lo++;
  let hi = pos - 1;
  while (hi >= lo && frames[order[hi]!]!.startSeconds > t - EDGE_GUARD_SECONDS) hi--;
  if (hi < lo) return undefined;
  if (t - frames[order[lo]!]!.startSeconds < EDGE_MIN_HISTORY_SECONDS) return undefined;
  return [lo, hi];
}

/**
 * Extends a run from `fromPos` in direction `dir` while usable frames keep the floor at or
 * above `threshold`, bridging gaps of up to NOISE_BRIDGE_SECONDS. Returns the last position.
 */
function extendRun(
  order: readonly number[],
  frames: readonly Frame[],
  floor: readonly number[],
  fromPos: number,
  dir: 1 | -1,
  threshold: number,
): number {
  const gapFrom = (a: number, b: number) =>
    dir === 1
      ? frames[order[b]!]!.startSeconds - frames[order[a]!]!.endSeconds
      : frames[order[a]!]!.startSeconds - frames[order[b]!]!.endSeconds;
  let accepted = fromPos;
  let pos = fromPos + dir;
  while (pos >= 0 && pos < order.length) {
    if (gapFrom(accepted, pos) > NOISE_BRIDGE_SECONDS) break;
    if (floor[order[pos]!]! >= threshold) {
      accepted = pos;
      pos += dir;
      continue;
    }
    let jump = -1;
    for (let p = pos; p >= 0 && p < order.length; p += dir) {
      if (gapFrom(accepted, p) > NOISE_BRIDGE_SECONDS) break;
      if (floor[order[p]!]! >= threshold) {
        jump = p;
        break;
      }
    }
    if (jump < 0) break;
    accepted = jump;
    pos = jump + dir;
  }
  return accepted;
}

/** Refines a candidate run's edges on raw frame levels: trims low edge frames, expands into adjacent elevated ones. */
function refineRun(run: Run, frames: readonly Frame[], validIdx: readonly number[]): Run | undefined {
  let p = -1;
  let q = -1;
  for (let k = 0; k < validIdx.length; k++) {
    const f = frames[validIdx[k]!]!;
    if (f.startSeconds < run.end && f.endSeconds > run.start) {
      if (p < 0) p = k;
      q = k;
    }
  }
  if (p < 0) return undefined;
  const levels: number[] = [];
  for (let k = p; k <= q; k++) levels.push(frames[validIdx[k]!]!.levelDb);
  const lowEdge = percentile(levels, 0.5) - REFINE_MARGIN_DB;
  while (p < q && frames[validIdx[p]!]!.levelDb < lowEdge && frames[validIdx[p]!]!.startSeconds - run.start < TRIM_MAX_SECONDS) p++;
  while (q > p && frames[validIdx[q]!]!.levelDb < lowEdge && run.end - frames[validIdx[q]!]!.endSeconds < TRIM_MAX_SECONDS) q--;
  const startLimit = frames[validIdx[p]!]!.startSeconds - REFINE_MAX_SECONDS;
  while (
    p > 0 &&
    validIdx[p]! - validIdx[p - 1]! === 1 &&
    frames[validIdx[p - 1]!]!.levelDb >= lowEdge &&
    frames[validIdx[p - 1]!]!.startSeconds >= startLimit
  )
    p--;
  const endLimit = frames[validIdx[q]!]!.endSeconds + REFINE_MAX_SECONDS;
  while (
    q < validIdx.length - 1 &&
    validIdx[q + 1]! - validIdx[q]! === 1 &&
    frames[validIdx[q + 1]!]!.levelDb >= lowEdge &&
    frames[validIdx[q + 1]!]!.endSeconds <= endLimit
  )
    q++;
  return { start: frames[validIdx[p]!]!.startSeconds, end: frames[validIdx[q]!]!.endSeconds };
}

function detectNoise(frames: readonly Frame[], channel: number): GapsNoiseFinding[] {
  const n = frames.length;
  const valid: boolean[] = frames.map((f) => !f.silent);
  const validIdx: number[] = [];
  for (let i = 0; i < n; i++) if (valid[i]) validIdx.push(i);

  // Floor track: low percentile of frame levels over a centered window, silent frames ignored.
  const halfWindow = Math.max(1, Math.round(FLOOR_WINDOW_SECONDS / 2 / HOP_SECONDS));
  const floor = new Array<number>(n).fill(NaN);
  const order: number[] = []; // usable frames: valid, with enough valid neighbours
  for (let i = 0; i < n; i++) {
    if (!valid[i]) continue;
    const lo = Math.max(0, i - halfWindow);
    const hi = Math.min(n - 1, i + halfWindow);
    const values: number[] = [];
    for (let k = lo; k <= hi; k++) if (valid[k]) values.push(frames[k]!.levelDb);
    if (values.length < FLOOR_MIN_FRAMES) continue;
    floor[i] = percentile(values, FLOOR_PERCENTILE);
    order.push(i);
  }
  if (order.length === 0) return [];

  const runs: Run[] = [];

  // Pass A: frames whose floor sits well above the global low percentile.
  const global = percentile(order.map((i) => floor[i]!), LEVEL_PERCENTILE);
  let current: Run | undefined;
  let previous = -1;
  for (const i of order) {
    if (floor[i]! < global + NOISE_RISE_TRIGGER_DB) continue;
    if (current && previous >= 0 && frames[i]!.startSeconds - frames[previous]!.endSeconds <= NOISE_BRIDGE_SECONDS) {
      current.end = frames[i]!.endSeconds;
    } else {
      current = { start: frames[i]!.startSeconds, end: frames[i]!.endSeconds };
      runs.push(current);
    }
    previous = i;
  }

  // Pass B: local edges — a floor that jumps up (or drops down) by the trigger amount against
  // the previous seconds, extended while it stays elevated. Catches events that dominate the
  // channel, where the global percentile lands inside the event itself.
  let coveredUntil = -1;
  for (let pos = 0; pos < order.length; pos++) {
    if (pos <= coveredUntil) continue;
    const i = order[pos]!;
    const t = frames[i]!.startSeconds;
    const prior = priorRange(order, frames, pos, t);
    if (!prior) continue;
    let priorMin = Infinity;
    for (let k = prior[0]; k <= prior[1]; k++) priorMin = Math.min(priorMin, floor[order[k]!]!);
    if (floor[i]! < priorMin + NOISE_RISE_TRIGGER_DB) continue;
    const lastPos = extendRun(order, frames, floor, pos, 1, priorMin + REFINE_MARGIN_DB);
    runs.push({ start: frames[i]!.startSeconds, end: frames[order[lastPos]!]!.endSeconds });
    coveredUntil = Math.max(coveredUntil, lastPos);
  }
  let coveredFrom = order.length;
  for (let pos = order.length - 1; pos >= 0; pos--) {
    if (pos >= coveredFrom) continue;
    const j = order[pos]!;
    const t = frames[j]!.startSeconds;
    const prior = priorRange(order, frames, pos, t);
    if (!prior) continue;
    let priorMax = -Infinity;
    for (let k = prior[0]; k <= prior[1]; k++) priorMax = Math.max(priorMax, floor[order[k]!]!);
    if (floor[j]! > priorMax - NOISE_RISE_TRIGGER_DB) continue;
    // Only the first frame of a drop is an edge: every later quiet frame sees the same
    // elevated history and would emit a degenerate run that chain-merges into the event,
    // stretching it far into the following quiet audio.
    if (pos > 0 && floor[order[pos - 1]!]! <= priorMax - NOISE_RISE_TRIGGER_DB) continue;
    const firstPos = extendRun(order, frames, floor, pos, -1, priorMax - REFINE_MARGIN_DB);
    // No elevated floor directly behind this frame: there is no event edge here.
    if (firstPos === pos) continue;
    runs.push({ start: frames[order[firstPos]!]!.startSeconds, end: frames[j]!.startSeconds });
    coveredFrom = Math.min(coveredFrom, firstPos);
  }

  // Merge candidates that overlap or nearly touch: one event, one finding.
  runs.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Run[] = [];
  for (const run of runs) {
    const last = merged[merged.length - 1];
    if (last && run.start <= last.end + MERGE_GAP_SECONDS) {
      if (run.end > last.end) last.end = run.end;
    } else {
      merged.push({ start: run.start, end: run.end });
    }
  }

  // Refine edges on raw frame levels, then merge overlapping refined intervals again.
  const refined: Run[] = [];
  for (const run of merged) {
    if (run.end - run.start < CANDIDATE_MIN_SECONDS) continue;
    const span = refineRun(run, frames, validIdx);
    if (span) refined.push(span);
  }
  refined.sort((a, b) => a.start - b.start || a.end - b.end);
  const events: Run[] = [];
  for (const run of refined) {
    const last = events[events.length - 1];
    if (last && run.start <= last.end) {
      if (run.end > last.end) last.end = run.end;
    } else {
      events.push({ start: run.start, end: run.end });
    }
  }

  const findings: GapsNoiseFinding[] = [];
  for (const event of events) {
    if (event.end - event.start < NOISE_TRIGGER_SECONDS) continue;
    const inside: number[] = [];
    const near: number[] = [];
    const outside: number[] = [];
    for (const i of validIdx) {
      const f = frames[i]!;
      if (f.startSeconds < event.end && f.endSeconds > event.start) {
        inside.push(f.levelDb);
        continue;
      }
      outside.push(f.levelDb);
      if (
        (f.endSeconds <= event.start && f.endSeconds >= event.start - CONTEXT_MARGIN_SECONDS) ||
        (f.startSeconds >= event.end && f.startSeconds <= event.end + CONTEXT_MARGIN_SECONDS)
      )
        near.push(f.levelDb);
    }
    if (inside.length === 0) continue;
    // Missing evidence: without enough surrounding non-silent audio there is no floor to
    // compare against, so the event is not reported rather than guessed.
    const context = near.length * HOP_SECONDS >= CONTEXT_MIN_SECONDS ? near : outside;
    if (context.length * HOP_SECONDS < CONTEXT_MIN_SECONDS) continue;
    const baselineDb = percentile(context, LEVEL_PERCENTILE);
    const noiseFloorDb = percentile(inside, LEVEL_PERCENTILE);
    const differenceDb = noiseFloorDb - baselineDb;
    if (differenceDb < NOISE_RISE_TRIGGER_DB) continue;
    // Speech-like (non-stationary) elevations are not a steady noise floor.
    if (percentile(inside, 0.9) - noiseFloorDb > SPEECH_SPREAD_DB) continue;
    const startSeconds = round3(event.start);
    const endSeconds = round3(event.end);
    findings.push({
      category: "noise",
      channel,
      interval: { startSeconds, endSeconds },
      evidence: {
        durationSeconds: round3(endSeconds - startSeconds),
        noiseFloorDb: round1(noiseFloorDb),
        baselineDb: round1(baselineDb),
        differenceDb: round1(differenceDb),
      },
    });
  }
  return findings;
}

// ---------------------------------------------------------------------------------------------

/**
 * Finds long digital-silence gaps and sustained noise-floor rises, per channel. Returns one
 * merged finding per event (never double-counting overlapping windows), sorted by channel
 * and start time; `[]` when there is nothing to report. Thresholds are documented at the
 * top of this file.
 */
export function detectGapsAndNoise(
  channels: readonly Float32Array[],
  sampleRate: number,
  options?: GapsNoiseOptions,
): GapsNoiseFinding[] {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) return [];
  const pauses = options?.intentionalPauses ?? [];
  const findings: GapsNoiseFinding[] = [];
  channels.forEach((samples, channel) => {
    if (!samples || samples.length === 0) return;
    const frames = analyzeFrames(samples, sampleRate);
    if (frames.length === 0) return;
    const durationSeconds = samples.length / sampleRate;
    findings.push(...detectSilence(samples, sampleRate, frames, channel, pauses, durationSeconds));
    findings.push(...detectNoise(frames, channel));
  });
  return findings.sort(
    (a, b) =>
      a.channel - b.channel ||
      a.interval.startSeconds - b.interval.startSeconds ||
      (a.category < b.category ? -1 : a.category > b.category ? 1 : 0),
  );
}
