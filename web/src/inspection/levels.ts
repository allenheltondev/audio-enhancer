// Inconsistent speech levels (#22): a stretch of active speech well above or below the
// speech around it. Whole buffer in, findings out; each channel is judged on its own.
//
// 1. RMS of 20 ms windows. Silent windows are dropped here, so everything after works
//    in active-speech time: pauses neither count as a level nor dilute one.
// 2. An envelope over the active windows: dips too short to be a level change (between
//    syllables) are filled, then peaks too short to be one (emphasis) are removed.
//    Both keep the edges of a longer step where they are.
// 3. The envelope is split where its level steps, and each part is compared with the
//    median of the speech around it.
import type { Finding, FindingSeverity } from "./finding";

const WINDOW_SECONDS = 0.02;
// A window is silent below this, or this far under the loud speech (95th percentile).
const SILENCE_DBFS = -60;
const SILENCE_BELOW_SPEECH_DB = 30;
// Steady hiss (room tone, injected noise) is not speech either. Hiss is broadband: the
// sample-to-sample difference is large next to the signal. It is dropped when it stays
// within a few dB for a moment and sits well under the loud speech, unless most of that
// loud speech is broadband too. Low hum or rumble over the thresholds above counts as speech.
const HISS_DIFFERENCE_RATIO = 0.8;
const HISS_BELOW_SPEECH_DB = 6;
const HISS_STEADY_DB = 3;
const HISS_STEADY_SECONDS = 0.1;
// The envelope fills dips up to twice this radius and removes peaks up to twice this one.
const DIP_RADIUS_SECONDS = 0.2;
const PEAK_RADIUS_SECONDS = 0.3;
// A step: the mean envelope this long before and after a point differs by this much.
const STEP_WINDOW_SECONDS = 0.6;
const STEP_DB = 5;
// A step this close (in active speech) to a pause this long happened at the pause.
const SNAP_SECONDS = 0.2;
const PAUSE_SECONDS = 0.2;
// Reported: at least this far from the baseline, for at least this much active speech.
const CHANGE_DB = 7;
const MIN_EVENT_SECONDS = 0.7;
// The baseline is the active speech up to this far either side of the event.
const BASELINE_SECONDS = 30;
const MIN_BASELINE_SECONDS = 1;
const MIN_SPEECH_SECONDS = 2;

export type LevelChange = Finding & {
  category: "level-change";
  channel: number;
  evidence: { differenceDb: number; levelDb: number; baselineDb: number };
};

/** Active windows from..to (exclusive), and how their level compares with the baseline. */
interface Part { from: number; to: number; level: number; baseline: number; difference: number; baselineWindows: number }

export function detectLevelChanges(channels: readonly Float32Array[], sampleRate: number): LevelChange[] {
  if (!(sampleRate > 0)) return [];
  const size = Math.max(1, Math.round(sampleRate * WINDOW_SECONDS));
  return channels.flatMap((samples, channel) => detectChannel(samples, channel, sampleRate, size));
}

function detectChannel(samples: Float32Array, channel: number, sampleRate: number, size: number): LevelChange[] {
  const windows = (seconds: number) => Math.max(1, Math.round((seconds * sampleRate) / size));
  const { active, levels } = activeWindows(samples, size, windows(HISS_STEADY_SECONDS));
  const count = active.length;
  if (count < windows(MIN_SPEECH_SECONDS)) return [];

  const dip = windows(DIP_RADIUS_SECONDS), peak = windows(PEAK_RADIUS_SECONDS);
  const filled = slide(slide(levels, dip, Math.max), dip, Math.min);
  const envelope = slide(slide(filled, peak, Math.min), peak, Math.max);
  const sorted = Float64Array.from(envelope).sort();
  const reach = windows(BASELINE_SECONDS);

  // Compares from..to with the speech around it, leaving out the `skip` ranges.
  const compare = (from: number, to: number, skip: readonly Part[]): Part => {
    const around: number[] = [];
    for (let i = Math.max(0, from - reach); i < Math.min(count, to + reach); i++) {
      if ((i < from || i >= to) && !skip.some((p) => i >= p.from && i < p.to)) around.push(envelope[i]!);
    }
    const level = median(envelope.slice(from, to));
    const baseline = around.length ? median(around) : level;
    return { from, to, level, baseline, difference: level - baseline, baselineWindows: around.length };
  };

  // Is there enough to report, and is this the odd one out? Of two levels, the one with
  // less speech in the whole recording is the change; when they are even, the later one.
  const isEvent = (part: Part) => {
    const length = part.to - part.from;
    if (Math.abs(part.difference) < CHANGE_DB || length < windows(MIN_EVENT_SECONDS)) return false;
    if (part.baselineWindows < windows(MIN_BASELINE_SECONDS)) return false;
    const low = part.baseline - CHANGE_DB / 2, high = part.baseline + CHANGE_DB / 2;
    let support = lowerBound(sorted, high) - lowerBound(sorted, low);
    for (let i = part.from; i < part.to; i++) if (envelope[i]! >= low && envelope[i]! < high) support--;
    if (Math.abs(length - support) > 0.1 * Math.max(length, support)) return length < support;
    let before = 0;
    for (let i = 0; i < part.from; i++) if (envelope[i]! >= low && envelope[i]! < high) before++;
    return before > support / 2;
  };

  // Otherwise a few windows on the far side of a pause would stretch the interval over it.
  const snap = windows(SNAP_SECONDS), pause = windows(PAUSE_SECONDS);
  const toPause = (at: number) => {
    for (let off = 0; off <= snap; off++) {
      for (const i of [at - off, at + off]) {
        if (i > 0 && i < count && active[i]! - active[i - 1]! > pause) return i;
      }
    }
    return at;
  };

  // Neighboring parts on the same side of their baseline are one event.
  const edges = [0, ...stepsIn(envelope, windows(STEP_WINDOW_SECONDS)).map(toPause), count];
  const merged: Part[] = [];
  for (let k = 0; k + 1 < edges.length; k++) {
    const part = compare(edges[k]!, edges[k + 1]!, []);
    if (Math.abs(part.difference) < CHANGE_DB) continue;
    const last = merged.at(-1);
    if (last && last.to === part.from && Math.sign(last.difference) === Math.sign(part.difference)) {
      merged[merged.length - 1] = compare(last.from, part.to, []);
    } else merged.push(part);
  }

  // Second look with the other events left out of each baseline.
  const events = merged.filter(isEvent);
  return events
    .map((event) => compare(event.from, event.to, events.filter((other) => other !== event)))
    .filter(isEvent)
    .map((part) => finding(part, channel, sampleRate, active[part.from]! * size, (active[part.to - 1]! + 1) * size));
}

/** The indices and dBFS levels of the windows that hold speech. */
function activeWindows(samples: Float32Array, size: number, steady: number) {
  const total = Math.floor(samples.length / size);
  const db = new Float64Array(total);
  const hissy = new Uint8Array(total);
  for (let w = 0; w < total; w++) {
    let power = 0, difference = 0;
    for (let i = w * size; i < (w + 1) * size; i++) {
      const x = samples[i]!;
      const step = x - (samples[i - 1] ?? 0);
      power += x * x;
      difference += step * step;
    }
    db[w] = 10 * Math.log10(power / size);
    hissy[w] = difference > HISS_DIFFERENCE_RATIO ** 2 * power ? 1 : 0;
  }
  const audible = db.filter((level) => level >= SILENCE_DBFS).sort();
  const speech = audible[Math.floor(audible.length * 0.95)] ?? 0;
  const floor = Math.max(SILENCE_DBFS, speech - SILENCE_BELOW_SPEECH_DB);
  // Steady on one side is enough, so the first and last windows of a pause count as hiss.
  const steadyTo = (w: number, direction: 1 | -1) => {
    for (let n = 1; n <= steady; n++) {
      if (!(Math.abs(db[w + n * direction]! - db[w]!) <= HISS_STEADY_DB)) return false;
    }
    return true;
  };
  const hissBelow = speech - HISS_BELOW_SPEECH_DB;
  let loud = 0, loudHiss = 0;
  db.forEach((level, w) => { if (level >= hissBelow) { loud++; loudHiss += hissy[w]!; } });
  const dropHiss = loudHiss * 2 < loud;
  const active: number[] = [];
  for (let w = 0; w < total; w++) {
    if (!(db[w]! >= floor)) continue;
    if (dropHiss && hissy[w] && db[w]! < hissBelow && (steadyTo(w, 1) || steadyTo(w, -1))) continue;
    active.push(w);
  }
  return { active, levels: Float64Array.from(active, (w) => db[w]!) };
}

/** Sliding maximum or minimum over `radius` values either side. */
function slide(values: Float64Array, radius: number, pick: (a: number, b: number) => number): Float64Array {
  return values.map((value, i) => {
    let best = value;
    for (let j = Math.max(0, i - radius); j < Math.min(values.length, i + radius + 1); j++) best = pick(best, values[j]!);
    return best;
  });
}

/** Where the level steps: the strongest change points, at least `width` apart, in order. */
function stepsIn(envelope: Float64Array, width: number): number[] {
  const sums = new Float64Array(envelope.length + 1);
  envelope.forEach((value, i) => { sums[i + 1] = sums[i]! + value; });
  const mean = (from: number, to: number) => (sums[to]! - sums[from]!) / (to - from);
  const candidates: { at: number; size: number }[] = [];
  for (let at = 1; at < envelope.length; at++) {
    const size = Math.abs(mean(at, Math.min(envelope.length, at + width)) - mean(Math.max(0, at - width), at));
    if (size >= STEP_DB) candidates.push({ at, size });
  }
  const steps: number[] = [];
  for (const { at } of candidates.sort((a, b) => b.size - a.size)) {
    if (steps.every((other) => Math.abs(other - at) >= width)) steps.push(at);
  }
  return steps.sort((a, b) => a - b);
}

function median(values: ArrayLike<number>): number {
  const sorted = Float64Array.from(values).sort();
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function lowerBound(sorted: Float64Array, value: number): number {
  let low = 0, high = sorted.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (sorted[mid]! < value) low = mid + 1;
    else high = mid;
  }
  return low;
}

function finding(part: Part, channel: number, sampleRate: number, startSample: number, endSample: number): LevelChange {
  const round = (db: number) => Math.round(db * 10) / 10;
  const size = Math.abs(part.difference);
  const severity: FindingSeverity = size >= 15 ? "high" : size >= 10 ? "medium" : "low";
  return {
    id: `level-change:${channel}:${startSample}`,
    category: "level-change",
    severity,
    channel,
    interval: { startSeconds: startSample / sampleRate, endSeconds: endSample / sampleRate },
    timebase: { sampleRate, startSample, endSample },
    evidence: { differenceDb: round(part.difference), levelDb: round(part.level), baselineDb: round(part.baseline) },
  };
}
