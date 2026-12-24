// Inconsistent speech levels (#22, part of #17): sustained active speech that sits well above or
// below the active speech around it. Each channel is judged on its own, from the whole buffer.
//
// The channel is cut into 20 ms frames of RMS level. Silent frames are dropped before anything
// else, so a pause never counts toward a level, a baseline or a duration. What is left is smoothed
// by a running median and compared with the level most of the speech around it sits at.
import type { Finding } from "./finding";

export type LevelChangeFinding = Finding & {
  category: "level-change";
  channel: number;
  /** differenceDb = levelDb - baselineDb: positive is louder than the speech around it. Levels in dBFS RMS. */
  evidence: { differenceDb: number; levelDb: number; baselineDb: number };
};

const FRAME_SECONDS = 0.02;

// A frame is silent below the highest of three gates:
/** 1. digital silence and near it; */
const SILENCE_DBFS = -65;
/** 2. this far under the loud speech (95th percentile of the frames above gate 1); */
const SILENCE_BELOW_LOUD_DB = 38;
/** 3. just over the room tone, when a 300 ms stretch can be told to be a pause rather than quiet
 *  speech. It must hold steady, as speech does not between syllables, and either be far under the
 *  loud speech or (for noisier rooms) be under it and cross zero at a rate unlike the voice's,
 *  which a change of gain alone would not do. */
const ROOM_SECONDS = 0.3;
const ROOM_BELOW_LOUD_DB = 24;
const NOISY_ROOM_BELOW_LOUD_DB = 10;
const ROOM_STEADY_DB = 4;
const ROOM_CROSSING_RATIO = 2;
const ROOM_MARGIN_DB = 6;
/** Then dips are dropped: frames this far under the peaks on both sides of them, within 150 ms.
 *  Being relative, it takes the same share out of loud and quiet speech, so it does not skew the
 *  difference. A step has its peak on one side only, so speech next to a louder stretch stays. */
const DIP_DB = 10;
const DIP_REACH_SECONDS = 0.15;

/** Running median over this much active speech: syllables and gaps even out, level steps stay sharp. */
const SMOOTH_SECONDS = 0.5;
/** The baseline comes from this much active speech on either side. */
const CONTEXT_SECONDS = 30;
/** Levels this close to each other count as one when looking for where most of the speech sits. */
const BAND_DB = 4;
/** A new baseline must hold this much more speech than the current one to replace it. */
const SWITCH_RATIO = 1.1;

/** A change starts, and is reported, at this difference from the baseline ("about 10 dB")... */
const CHANGE_DB = 7;
/** ...and lasts until the level is back within this much of it. */
const RELEASE_DB = 5;
// Durations are active speech: the frames kept above, plus any dip of up to DIP_REACH_SECONDS
// between two of them. Longer gaps are pauses and count for nothing.
/** Active speech a change must last ("about 1 s"); emphasis of 0.4 s or less never gets here. */
const MIN_CHANGE_SECONDS = 0.8;
/** Dips this short do not break a change in two. */
const BRIDGE_SECONDS = 0.2;
/** A scrap this short that a pause cuts off from either end of a change (the tail of the word
 *  before it, say) is not part of it. */
const SCRAP_SECONDS = 0.3;
/** Two changes the same way with less active speech than this between them are one event. */
const MERGE_SECONDS = 1;
/** Less active speech than this in all, or in the baseline, is not enough to judge. */
const MIN_TOTAL_SECONDS = 2;
const MIN_BASELINE_SECONDS = 1;

const BIN_DB = 0.5;

/** `crossings` is the share of samples at which the signal changes sign. */
interface Frame { start: number; end: number; db: number; crossings: number }
/** A run of active frames [from, to) on one side of the baseline it started from. */
interface Run { from: number; to: number; sign: number; baselineDb: number }

const toDb = (power: number) => 10 * Math.log10(power);
const toPower = (db: number) => 10 ** (db / 10);

function percentile(values: number[], p: number): number {
  const sorted = Float64Array.from(values).sort();
  return sorted[Math.round(p * (sorted.length - 1))]!;
}
const median = (values: number[]) => percentile(values, 0.5);

function frameLevels(samples: Float32Array, size: number): Frame[] {
  const frames: Frame[] = [];
  for (let start = 0; start < samples.length; start += size) {
    const end = Math.min(samples.length, start + size);
    if (end - start < size / 2) break;
    let sum = 0;
    let crossings = 0;
    for (let i = start; i < end; i++) {
      sum += samples[i]! * samples[i]!;
      if (i > start && samples[i]! < 0 !== samples[i - 1]! < 0) crossings++;
    }
    frames.push({ start, end, db: toDb(sum / (end - start)), crossings: crossings / (end - start) });
  }
  return frames;
}

/** The level of the quietest stretch that is recognizably a pause, if there is one. */
function roomTone(frames: Frame[], audible: Frame[], loud: number): number | undefined {
  const voice = median(audible.filter((f) => f.db >= loud - 6).map((f) => f.crossings));
  const width = Math.round(ROOM_SECONDS / FRAME_SECONDS);
  let room: number | undefined;
  for (let i = 0; i + width <= frames.length; i++) {
    const stretch = frames.slice(i, i + width);
    if (!stretch.every((f) => f.db > SILENCE_DBFS)) continue;
    const levels = stretch.map((f) => f.db);
    const level = toDb(levels.reduce((total, db) => total + toPower(db), 0) / width);
    if (room !== undefined && level >= room) continue;
    if (level > loud - NOISY_ROOM_BELOW_LOUD_DB) continue;
    if (Math.max(...levels) - Math.min(...levels) > ROOM_STEADY_DB) continue;
    if (level > loud - ROOM_BELOW_LOUD_DB) {
      const crossings = median(stretch.map((f) => f.crossings));
      if (crossings <= voice * ROOM_CROSSING_RATIO && crossings * ROOM_CROSSING_RATIO >= voice) continue;
    }
    room = level;
  }
  return room;
}

function activeFrames(frames: Frame[]): Frame[] {
  const audible = frames.filter((f) => f.db > SILENCE_DBFS);
  if (audible.length === 0) return [];
  const loud = percentile(audible.map((f) => f.db), 0.95);
  let gate = Math.max(SILENCE_DBFS, loud - SILENCE_BELOW_LOUD_DB);

  const room = roomTone(frames, audible, loud);
  if (room !== undefined) gate = Math.max(gate, room + ROOM_MARGIN_DB);

  const reach = Math.round(DIP_REACH_SECONDS / FRAME_SECONDS);
  const peak = (from: number, to: number) => {
    let db = -Infinity;
    for (let j = Math.max(0, from); j <= Math.min(frames.length - 1, to); j++) {
      if (frames[j]!.db > db) db = frames[j]!.db;
    }
    return db;
  };
  return frames.filter((f, i) => f.db > gate && f.db > Math.min(peak(i - reach, i), peak(i, i + reach)) - DIP_DB);
}

function smooth(levels: number[]): number[] {
  const half = Math.round(SMOOTH_SECONDS / FRAME_SECONDS / 2);
  return levels.map((_, i) => median(levels.slice(Math.max(0, i - half), i + half + 1)));
}

/** For each frame, the level most of the speech within CONTEXT_SECONDS of it sits at. */
function baselines(levels: number[]): number[] {
  const context = Math.round(CONTEXT_SECONDS / FRAME_SECONDS);
  const band = Math.round(BAND_DB / BIN_DB);
  const bins = Math.ceil((10 - SILENCE_DBFS) / BIN_DB);
  const binOf = (db: number) => Math.min(bins - 1, Math.max(0, Math.floor((db - SILENCE_DBFS) / BIN_DB)));
  const counts = new Int32Array(bins);
  const scores = new Int32Array(bins);
  const result: number[] = [];
  let current = -1;
  let low = 0;
  let high = 0;

  for (let i = 0; i < levels.length; i++) {
    while (high < Math.min(levels.length, i + context + 1)) counts[binOf(levels[high++]!)]!++;
    while (low < i - context) counts[binOf(levels[low++]!)]!--;

    let sum = 0;
    for (let b = 0; b < band; b++) sum += counts[b]!;
    let best = 0;
    for (let c = 0; c < bins; c++) {
      sum += (c + band < bins ? counts[c + band]! : 0) - (c - band > 0 ? counts[c - band - 1]! : 0);
      scores[c] = sum;
      best = Math.max(best, sum);
    }

    // Keep the current baseline unless another clearly holds more speech. At the start, a near tie
    // goes to the level heard first.
    if (current < 0 || scores[current]! * SWITCH_RATIO < best) {
      const near = binOf(levels[i]!);
      let choice = -1;
      for (let c = 0; c < bins; c++) {
        if (scores[c]! * SWITCH_RATIO >= best && (choice < 0 || Math.abs(c - near) < Math.abs(choice - near))) choice = c;
      }
      current = choice;
    }

    // The median of the band, which then centers on it.
    const from = Math.max(0, current - band);
    const to = Math.min(bins - 1, current + band);
    let seen = 0;
    let middle = from;
    for (; middle < to; middle++) {
      seen += counts[middle]!;
      if (seen * 2 >= scores[current]!) break;
    }
    current = middle;
    result.push(SILENCE_DBFS + (middle + 0.5) * BIN_DB);
  }
  return result;
}

/** Joins neighboring runs the same way with fewer than `gap` frames between them. */
function join(runs: Run[], gap: number): Run[] {
  const joined: Run[] = [];
  for (const run of runs) {
    const last = joined[joined.length - 1];
    if (last && last.sign === run.sign && run.from - last.to < gap) last.to = run.to;
    else joined.push({ ...run });
  }
  return joined;
}

function changedRuns(smoothed: number[], durations: number[]): Run[] {
  const local = baselines(smoothed);
  const runs: Run[] = [];
  let open: Run | undefined;
  let held: number | undefined;
  smoothed.forEach((db, i) => {
    // The baseline is held for as long as the change lasts, so a long one does not become its own,
    // and afterwards until the speech around agrees with it again.
    if (open && (db - open.baselineDb) * open.sign >= RELEASE_DB) { open.to = i + 1; return; }
    if (open) held = open.baselineDb;
    open = undefined;
    if (held !== undefined && Math.abs(local[i]! - held) < RELEASE_DB) held = undefined;
    const baselineDb = held ?? local[i]!;
    const difference = db - baselineDb;
    if (Math.abs(difference) >= CHANGE_DB) {
      open = { from: i, to: i + 1, sign: Math.sign(difference), baselineDb };
      runs.push(open);
    }
  });
  const frames = (seconds: number) => Math.round(seconds / FRAME_SECONDS);
  const sustained = join(runs, frames(BRIDGE_SECONDS) + 1).filter((r) => total(durations.slice(r.from, r.to)) >= MIN_CHANGE_SECONDS);
  return join(sustained, frames(MERGE_SECONDS));
}

/** The active speech each active frame stands for: itself and any short dip that follows it. */
function speechSeconds(active: Frame[], size: number): number[] {
  const longest = Math.round(DIP_REACH_SECONDS / FRAME_SECONDS) + 1;
  return active.map((f, i) => {
    const next = active[i + 1];
    const step = next ? Math.round((next.start - f.start) / size) : 1;
    return (step <= longest ? step : 1) * FRAME_SECONDS;
  });
}
const total = (values: number[]) => values.reduce((sum, value) => sum + value, 0);

/** The run without scraps at its ends, so that its interval does not reach back across a pause. */
function trim(run: Run, active: Frame[], size: number): Run {
  const longest = Math.round(DIP_REACH_SECONDS / FRAME_SECONDS) + 1;
  const scrap = Math.round(SCRAP_SECONDS / FRAME_SECONDS);
  const paused = (i: number) => (active[i + 1]!.start - active[i]!.start) / size > longest;
  let { from, to } = run;
  for (let i = run.from; i < Math.min(run.to - 1, run.from + scrap); i++) if (paused(i)) from = i + 1;
  for (let i = run.to - 2; i >= Math.max(from, run.to - 1 - scrap); i--) if (paused(i)) to = i + 1;
  return { ...run, from, to };
}

const round = (value: number, places: number) => Math.round(value * 10 ** places) / 10 ** places;

function detectChannel(samples: Float32Array, sampleRate: number, channel: number): LevelChangeFinding[] {
  const size = Math.max(1, Math.round(sampleRate * FRAME_SECONDS));
  const active = activeFrames(frameLevels(samples, size));
  const durations = speechSeconds(active, size);
  if (total(durations) < MIN_TOTAL_SECONDS) return [];
  const levels = active.map((f) => f.db);
  const smoothed = smooth(levels);
  const context = Math.round(CONTEXT_SECONDS / FRAME_SECONDS);

  return changedRuns(smoothed, durations).flatMap((found) => {
    const run = trim(found, active, size);
    const around: number[] = [];
    let aroundSeconds = 0;
    for (let i = Math.max(0, run.from - context); i < Math.min(levels.length, run.to + context); i++) {
      if ((i < run.from || i >= run.to) && Math.abs(smoothed[i]! - run.baselineDb) < RELEASE_DB) {
        around.push(levels[i]!);
        aroundSeconds += durations[i]!;
      }
    }
    if (aroundSeconds < MIN_BASELINE_SECONDS) return [];
    const levelDb = median(levels.slice(run.from, run.to));
    const baselineDb = median(around);
    const differenceDb = levelDb - baselineDb;
    if (Math.abs(differenceDb) < CHANGE_DB) return [];

    const startSample = active[run.from]!.start;
    const endSample = active[run.to - 1]!.end;
    return [{
      id: `level-change:${channel}:${startSample}`,
      category: "level-change" as const,
      severity: Math.abs(differenceDb) >= 18 ? "high" as const : Math.abs(differenceDb) >= 12 ? "medium" as const : "low" as const,
      channel,
      interval: { startSeconds: startSample / sampleRate, endSeconds: endSample / sampleRate },
      timebase: { sampleRate, startSample, endSample },
      evidence: { differenceDb: round(differenceDb, 1), levelDb: round(levelDb, 1), baselineDb: round(baselineDb, 1) },
    }];
  });
}

/**
 * Sustained level steps of about 10 dB or more, one per channel per event, in time order within a
 * channel. `[]` when the levels are consistent or there is too little speech to tell. When two
 * levels hold about the same amount of speech, the first is the baseline.
 */
export function detectLevelChanges(channels: readonly Float32Array[], sampleRate: number): LevelChangeFinding[] {
  if (!(Number.isFinite(sampleRate) && sampleRate > 0)) throw new RangeError("sampleRate must be positive");
  return channels.flatMap((samples, channel) => detectChannel(samples, sampleRate, channel));
}
