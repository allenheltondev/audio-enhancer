// Inconsistent speech levels (#22): sustained active speech louder or quieter than the
// speech around it. Works on a whole buffer, each channel on its own.
//
// 1. Measure RMS in short frames and drop the silent ones (digital silence, room tone).
//    Everything after this sees only active speech, so pauses neither raise findings nor
//    dilute a baseline, and durations are seconds of active speech.
// 2. Fill the dips between syllables, then take a running median, which keeps the edges of
//    a level step and removes anything much shorter than its window (emphasis).
// 3. Compare that with the median of the surrounding speech (the local baseline).
import type { Finding, FindingSeverity } from "./finding";

const FRAME_SECONDS = 0.02;

// Silence. A frame is silent when it is below the highest of: the absolute floor, the
// recording's loud speech (95th percentile) less SILENCE_BELOW_LOUD_DB, and its room tone
// plus ROOM_TONE_MARGIN_DB. Room tone is sound well under loud speech that holds steady,
// has no pitch and makes up ROOM_TONE_MIN_SHARE of the audible frames, so that quiet speech
// (pitched) and soft consonants (brief and few) are not mistaken for it. "Well under" is
// ROOM_TONE_BELOW_LOUD_DB, or more where the loud sound has no pitch either (a whisper) and
// only level separates quiet speech from the room.
const ABSOLUTE_FLOOR_DBFS = -65;
const SILENCE_BELOW_LOUD_DB = 40;
const ROOM_TONE_BELOW_LOUD_DB = 15;
const UNPITCHED_ROOM_TONE_BELOW_LOUD_DB = 24;
const ROOM_TONE_MIN_SHARE = 0.02;
const ROOM_TONE_STEADY_SECONDS = 0.2;
const ROOM_TONE_STEADY_DB = 6; // the most its frames may differ by over that time
const ROOM_TONE_MARGIN_DB = 6;
const PITCH_CORRELATION = 0.5; // normalized autocorrelation at a 70-400 Hz pitch period
const PITCHED_SHARE = 0.2; // of loud frames, for speech to count as pitched

const DIP_SECONDS = 0.28; // dips in active speech up to this long are filled
const SMOOTHING_SECONDS = 1; // running median: changes under half of this disappear
// Speech on each side that makes up the local baseline. A change lasting longer than
// about this becomes its own baseline.
const BASELINE_SECONDS = 60;

const THRESHOLD_DB = 8; // a change this large is reported (steps of about 10 dB or more)
const EDGE_DB = 5; // and extends while the level stays this far from the baseline
const MIN_EVENT_SECONDS = 0.8; // active speech; "1 s sustained" with room for edge error
const MERGE_GAP_SECONDS = 0.5; // same-direction changes closer than this are one event
const EDGE_SEARCH_SECONDS = 0.5;
const PAUSE_SECONDS = 0.3; // an edge within DIP_SECONDS of a pause this long moves to it
const MIN_SPEECH_SECONDS = 2; // less active speech than this is not enough to judge
const MIN_BASELINE_SECONDS = 1; // nor is less than this outside the changed speech

export interface LevelChange extends Finding {
  category: "level-change";
  channel: number;
  evidence: { differenceDb: number; levelDb: number; baselineDb: number };
}

/** A run of active frames, [from, to), that is louder (sign 1) or quieter (-1). */
interface Run {
  from: number;
  to: number;
  sign: number;
}

export function detectLevelChanges(channels: readonly Float32Array[], sampleRate: number): LevelChange[] {
  if (!(sampleRate > 0)) return [];
  return channels.flatMap((samples, channel) => detectInChannel(samples, channel, sampleRate));
}

function detectInChannel(samples: Float32Array, channel: number, sampleRate: number): LevelChange[] {
  const size = Math.max(1, Math.round(sampleRate * FRAME_SECONDS));
  const frames = (seconds: number) => Math.round(seconds / FRAME_SECONDS);
  const { index, levels } = activeFrames(samples, sampleRate, size);
  if (levels.length < frames(MIN_SPEECH_SECONDS)) return [];

  // Max then min (a morphological closing): fills short dips without widening peaks.
  const dip = frames(DIP_SECONDS / 2);
  const envelope = slidingExtreme(slidingExtreme(levels, dip, Math.max), dip, Math.min);
  const smoothed = slidingMedian(envelope, frames(SMOOTHING_SECONDS / 2));
  const local = slidingMedian(smoothed, frames(BASELINE_SECONDS));

  const events: Run[] = [];
  for (let from = 0; from < smoothed.length;) {
    const sign = direction(smoothed[from]! - local[from]!);
    let to = from + 1;
    while (to < smoothed.length && direction(smoothed[to]! - local[to]!) === sign) to++;
    if (sign !== 0) {
      const baseline = median(local.slice(from, to));
      const run = snapToPauses(
        refineEdges(envelope, { from, to, sign }, baseline, frames(EDGE_SEARCH_SECONDS)),
        index, frames(PAUSE_SECONDS), frames(DIP_SECONDS),
      );
      const difference = median(envelope.slice(run.from, run.to)) - baseline;
      if (run.to - run.from >= frames(MIN_EVENT_SECONDS) && sign * difference >= THRESHOLD_DB) {
        const last = events.at(-1);
        if (last && last.sign === sign && run.from - last.to <= frames(MERGE_GAP_SECONDS)) last.to = run.to;
        else events.push(run);
      }
    }
    from = to;
  }

  const changed = new Uint8Array(envelope.length);
  for (const { from, to } of events) changed.fill(1, from, to);
  const reach = frames(BASELINE_SECONDS);

  return events.flatMap(({ from, to }) => {
    const around: number[] = [];
    for (let i = Math.max(0, from - reach); i < Math.min(envelope.length, to + reach); i++) {
      if (!changed[i]) around.push(envelope[i]!);
    }
    if (around.length < frames(MIN_BASELINE_SECONDS)) return [];
    const levelDb = median(envelope.slice(from, to));
    const baselineDb = median(around);
    const differenceDb = levelDb - baselineDb;
    if (Math.abs(differenceDb) < THRESHOLD_DB) return [];

    const startSample = index[from]! * size;
    const endSample = (index[to - 1]! + 1) * size;
    const severity: FindingSeverity = Math.abs(differenceDb) >= 18 ? "high" : Math.abs(differenceDb) >= 12 ? "medium" : "low";
    return [{
      id: `level-change:${channel}:${startSample}`,
      category: "level-change" as const,
      severity,
      channel,
      interval: { startSeconds: startSample / sampleRate, endSeconds: endSample / sampleRate },
      timebase: { sampleRate, startSample, endSample },
      evidence: { differenceDb, levelDb, baselineDb },
    }];
  });
}

const direction = (difference: number) => (difference >= EDGE_DB ? 1 : difference <= -EDGE_DB ? -1 : 0);

/** The level (dBFS) of each frame that is not silent, and which frame it was. */
function activeFrames(samples: Float32Array, sampleRate: number, size: number) {
  const all = new Float64Array(Math.floor(samples.length / size));
  for (let f = 0; f < all.length; f++) {
    let power = 0;
    for (let i = f * size; i < (f + 1) * size; i++) power += samples[i]! * samples[i]!;
    all[f] = 10 * Math.log10(power / size);
  }

  const audible = [...all.filter((db) => db > ABSOLUTE_FLOOR_DBFS)].sort((a, b) => a - b);
  const loud = audible[Math.floor(audible.length * 0.95)] ?? 0;
  const pitched = (f: number) => hasPitch(samples, sampleRate, f * size, size);
  // A spread of at most about 100 loud frames is enough to tell.
  const loudFrames = [...all.keys()].filter((f) => all[f]! >= loud);
  const tried = loudFrames.filter((_, n) => n % Math.ceil(loudFrames.length / 100) === 0);
  const pitchedSpeech = tried.filter(pitched).length >= tried.length * PITCHED_SHARE;
  const ceiling = loud - (pitchedSpeech ? ROOM_TONE_BELOW_LOUD_DB : UNPITCHED_ROOM_TONE_BELOW_LOUD_DB);

  const reach = Math.round(ROOM_TONE_STEADY_SECONDS / FRAME_SECONDS / 2);
  const roomTone: number[] = [];
  all.forEach((db, f) => {
    if (db <= ABSOLUTE_FLOOR_DBFS || db > ceiling) return;
    const near = all.subarray(Math.max(0, f - reach), f + reach + 1);
    if (near.some((other) => Math.abs(other - db) > ROOM_TONE_STEADY_DB)) return;
    if (!pitched(f)) roomTone.push(db);
  });
  const silent = Math.max(
    ABSOLUTE_FLOOR_DBFS,
    loud - SILENCE_BELOW_LOUD_DB,
    roomTone.length > audible.length * ROOM_TONE_MIN_SHARE ? median(roomTone) + ROOM_TONE_MARGIN_DB : -Infinity,
  );

  const index: number[] = [];
  const levels: number[] = [];
  all.forEach((db, f) => {
    if (db > silent && db < Infinity) { // a damaged float file can hold Infinity
      index.push(f);
      levels.push(db);
    }
  });
  return { index, levels };
}

/** Whether the audio around a frame repeats at a voice's pitch period. */
function hasPitch(samples: Float32Array, sampleRate: number, start: number, size: number): boolean {
  // Averaged down to about 4 kHz, over twice the frame so that a low voice fits.
  const step = Math.max(1, Math.floor(sampleRate / 4000));
  const rate = sampleRate / step;
  const from = Math.max(0, start - (size >> 1));
  const x = new Float64Array(Math.floor((Math.min(samples.length, from + 2 * size) - from) / step));
  for (let n = 0; n < x.length; n++) {
    for (let i = 0; i < step; i++) x[n] = x[n]! + samples[from + n * step + i]! / step;
  }

  const correlate = (lag: number) => {
    let product = 0, head = 0, tail = 0;
    for (let n = 0; n + lag < x.length; n++) {
      const a = x[n]!, b = x[n + lag]!;
      product += a * b;
      head += a * a;
      tail += b * b;
    }
    return head > 0 && tail > 0 ? product / Math.sqrt(head * tail) : 0;
  };
  const shortest = Math.max(2, Math.floor(rate / 400));
  const longest = Math.min(x.length >> 1, Math.ceil(rate / 70));
  let before = correlate(shortest - 1);
  let here = correlate(shortest);
  for (let lag = shortest; lag <= longest; lag++) {
    const after = correlate(lag + 1);
    // Only a peak counts: low rumble correlates at short lags without having a pitch.
    if (here >= PITCH_CORRELATION && here > before && here >= after) return true;
    before = here;
    here = after;
  }
  return false;
}

/**
 * Moves each edge of a run to where the frames on either side of it best match the changed
 * level and the baseline; the smoothed level places an edge only roughly.
 */
function refineEdges(levels: number[], run: Run, baseline: number, reach: number): Run {
  const level = median(levels.slice(run.from, run.to));
  const best = (edge: number, left: number, right: number) => {
    // The ends of the recording are edges already.
    if (edge === 0 || edge === levels.length) return edge;
    const low = Math.max(0, edge - reach);
    const high = Math.min(levels.length, edge + reach);
    let cost = 0, lowest = 0, at = low;
    for (let i = low; i < high; i++) {
      cost += Math.abs(levels[i]! - left) - Math.abs(levels[i]! - right);
      if (cost < lowest) {
        lowest = cost;
        at = i + 1;
      }
    }
    return at;
  };
  return { from: best(run.from, baseline, level), to: best(run.to, level, baseline), sign: run.sign };
}

/**
 * Moves an edge that is just short of a pause onto it. The syllable dip before a pause looks
 * like quieter speech, and taking it would stretch an interval back across the whole pause.
 */
function snapToPauses(run: Run, index: number[], pause: number, reach: number): Run {
  const afterPause = (i: number) => i > 0 && i < index.length && index[i]! - index[i - 1]! > pause;
  const snap = (edge: number) => {
    for (let distance = 0; distance <= reach; distance++) {
      if (afterPause(edge + distance)) return edge + distance;
      if (afterPause(edge - distance)) return edge - distance;
    }
    return edge;
  };
  return { from: snap(run.from), to: snap(run.to), sign: run.sign };
}

/** The max or min of each value's neighborhood of `reach` on either side. */
function slidingExtreme(values: number[], reach: number, pick: (a: number, b: number) => number): number[] {
  return values.map((value, i) => {
    let result = value;
    for (let j = Math.max(0, i - reach); j <= Math.min(values.length - 1, i + reach); j++) result = pick(result, values[j]!);
    return result;
  });
}

/**
 * The median (the lower of two) of each value's neighborhood of `reach` on either side, to
 * 0.1 dB. A histogram of the window keeps long recordings quick.
 */
function slidingMedian(values: number[], reach: number): number[] {
  const bins = values.map((value) => Math.round(value * 10));
  const lowest = bins.reduce((a, b) => Math.min(a, b), Infinity);
  const counts = new Int32Array(bins.reduce((a, b) => Math.max(a, b), lowest) - lowest + 1);
  // `below` is how many values in the window are in bins under `middle`.
  let size = 0, middle = 0, below = 0;
  const add = (i: number, by: 1 | -1) => {
    const bin = bins[i]! - lowest;
    counts[bin] = counts[bin]! + by;
    size += by;
    if (bin < middle) below += by;
  };
  for (let i = 0; i < Math.min(reach, bins.length); i++) add(i, 1);
  return bins.map((_, i) => {
    if (i + reach < bins.length) add(i + reach, 1);
    if (i - reach - 1 >= 0) add(i - reach - 1, -1);
    const rank = (size - 1) >> 1;
    while (below > rank) below -= counts[--middle]!;
    while (below + counts[middle]! <= rank) below += counts[middle++]!;
    return (middle + lowest) / 10;
  });
}

function median(values: number[]): number {
  return [...values].sort((a, b) => a - b)[(values.length - 1) >> 1]!;
}
