// Gap and noise inspection (#24, part of #17): long near-digital silences and sustained
// rises of the non-speech noise floor, measured independently per channel. Thresholds
// (documented here as the issue requires):
//
// - Analysis frames of 50 ms (WINDOW_SECONDS) every 25 ms (HOP_SECONDS), half
//   overlapping. Frame levels are RMS dBFS clamped to >= LEVEL_FLOOR_DB (-120), so
//   digital silence reads a finite -120.
// - Silence: a frame is near-digital silent when its peak sample is <= SILENCE_PEAK
//   (0.001, -60 dBFS, the ffmpeg silencedetect convention). Runs of silent frames are
//   refined to exact sample boundaries, and a gap of at least MIN_SILENCE_SECONDS (2.5 s)
//   is a finding. intentionalPauses cover is subtracted first: covered silence does not
//   count, and an uncovered remainder of at least 2.5 s is reported for the remainder.
//   A channel with no non-silent audio has no speech context around any gap, so nothing
//   is reported for it.
// - Noise: the baseline floor is the 10th percentile of the non-silent frame levels. A
//   frame is elevated when it is non-silent and at least NOISE_DETECT_DB (12 dB) over the
//   baseline; the issue's bound is a ~15 dB rise (NOISE_RISE_DB) and detection triggers
//   3 dB lower to allow for frame measurement error while staying far above a steady
//   floor (0 dB). Maximal runs of elevated frames spanning at least MIN_NOISE_SECONDS
//   (2 s) minus NOISE_SPAN_TOLERANCE (0.1 s of frame-edge loss) are candidates; a
//   candidate whose levels look like speech (>= 20% of its frames >= 6 dB below its
//   median, or a p90-p10 spread >= 8 dB) is rejected so speech is not mistaken for
//   noise. The rest are findings: noiseFloorDb is the candidate's median level,
//   baselineDb the 10th percentile of the surrounding non-elevated floor (frames within
//   +/-4 s, else channel-wide), and differenceDb their signed difference.
// - Missing evidence - empty input, a channel shorter than one frame, no non-silent
//   context, or no floor outside the elevated regions - reports nothing rather than
//   guessing.
//
// The two paths are independent: silent frames are excluded from the noise path, so a
// long silent gap inside steady room tone yields silence only, and an elevated floor
// with no long gap yields noise only. Each event yields one merged finding (no
// double-counting of the overlapping frames). Every finding also carries the #18 Finding
// fields (id, severity, timebase), so it passes validateFinding.
import type { FindingSeverity } from "./finding";

/** Measured evidence for one finding; all levels are dBFS. */
export interface GapNoiseEvidence {
  durationSeconds: number;
  noiseFloorDb?: number;
  baselineDb?: number;
  differenceDb?: number;
}

/**
 * One gap or noise finding. category/channel/interval/evidence are the #24 contract;
 * id/severity/timebase are the #18 Finding fields (extra fields are allowed).
 */
export interface GapNoiseFinding {
  category: "silence" | "noise";
  channel: number;
  interval: { startSeconds: number; endSeconds: number };
  evidence: GapNoiseEvidence;
  id: string;
  severity: FindingSeverity;
  timebase: { sampleRate: number; startSample: number; endSample: number };
}

export interface GapNoiseOptions {
  /** Intentional added pauses, in seconds; silence they cover does not count. */
  intentionalPauses?: readonly { start: number; end: number }[];
}

/** Analysis frame width, in seconds. */
export const WINDOW_SECONDS = 0.05;
/** Analysis frame hop, in seconds (frames overlap by half). */
export const HOP_SECONDS = 0.025;
/** Peak sample at or below which a frame counts as near-digital silence (-60 dBFS). */
export const SILENCE_PEAK = 0.001;
/** A near-digital silent gap at least this long is a silence finding. */
export const MIN_SILENCE_SECONDS = 2.5;
/** The issue's bound: a sustained rise of about this many dB over the surrounding floor. */
export const NOISE_RISE_DB = 15;
/** Detection triggers this far below NOISE_RISE_DB to allow for measurement error. */
export const NOISE_DETECT_DB = 12;
/** A rise must be sustained for at least this long to be a noise finding. */
export const MIN_NOISE_SECONDS = 2;
/** Frame edges straddling a level change cost up to this much measured span. */
export const NOISE_SPAN_TOLERANCE = 0.1;
/** Frame levels are clamped to this floor so digital silence reads a finite number. */
export const LEVEL_FLOOR_DB = -120;

// Floor-estimate percentile, context radius, speech-rejection thresholds and the
// refinement cap (see the header comment for what each means).
const BASELINE_PERCENTILE = 10;
const CONTEXT_SECONDS = 4;
const SPEECH_DIP_DB = 6;
const SPEECH_DIP_FRACTION = 0.2;
const SPEECH_SPREAD_DB = 8;
const REFINE_CAP_SECONDS = 0.25;

const round3 = (x: number) => Math.round(x * 1000) / 1000;
const round1 = (x: number) => Math.round(x * 10) / 10;
const levelFloor = Math.pow(10, LEVEL_FLOOR_DB / 20);

interface Frame {
  startSample: number;
  endSample: number; // one past the last sample
  start: number; // seconds
  end: number; // seconds
  levelDb: number;
  silent: boolean;
}

function analyze(samples: Float32Array, sampleRate: number): Frame[] {
  const width = Math.max(1, Math.round(WINDOW_SECONDS * sampleRate));
  const hop = Math.max(1, Math.round(HOP_SECONDS * sampleRate));
  const n = samples.length;
  if (n < width) return [];
  const starts: number[] = [];
  for (let s = 0; s + width <= n; s += hop) starts.push(s);
  if (starts[starts.length - 1]! + width < n) starts.push(n - width); // cover the tail
  return starts.map((s) => {
    let peak = 0;
    let sum = 0;
    for (let i = s; i < s + width; i++) {
      const v = samples[i]!;
      if (!Number.isFinite(v)) continue;
      const a = v < 0 ? -v : v;
      if (a > peak) peak = a;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / width);
    return {
      startSample: s,
      endSample: s + width,
      start: s / sampleRate,
      end: (s + width) / sampleRate,
      levelDb: 20 * Math.log10(Math.max(rms, levelFloor)),
      silent: peak <= SILENCE_PEAK,
    };
  });
}

/** Linear-interpolated percentile of an ascending-sorted list. */
function percentile(sorted: readonly number[], p: number): number {
  const i = (sorted.length - 1) * (p / 100);
  const lo = Math.floor(i);
  const hi = Math.min(lo + 1, sorted.length - 1);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (i - lo);
}

/** Maximal runs of true values, as inclusive [first, last] index pairs. */
function runs(mask: readonly boolean[]): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let i = 0;
  while (i < mask.length) {
    if (!mask[i]) { i++; continue; }
    let j = i;
    while (j + 1 < mask.length && mask[j + 1]) j++;
    out.push([i, j]);
    i = j + 1;
  }
  return out;
}

/** Pauses clamped to [0, duration], dropping invalid ranges, sorted and merged. */
function mergePauses(
  pauses: readonly { start: number; end: number }[],
  duration: number,
): Array<{ start: number; end: number }> {
  const clamped = pauses
    .map((p) => ({ start: Math.max(0, p.start), end: Math.min(duration, p.end) }))
    .filter((p) => p.end > p.start)
    .sort((a, b) => a.start - b.start);
  const merged: Array<{ start: number; end: number }> = [];
  for (const p of clamped) {
    const last = merged[merged.length - 1];
    if (last && p.start <= last.end) last.end = Math.max(last.end, p.end);
    else merged.push({ ...p });
  }
  return merged;
}

/** The parts of [start, end] not covered by the merged pauses. */
function uncovered(
  start: number,
  end: number,
  pauses: readonly { start: number; end: number }[],
): Array<{ start: number; end: number }> {
  const pieces: Array<{ start: number; end: number }> = [];
  let cursor = start;
  for (const p of pauses) {
    if (p.end <= cursor) continue;
    if (p.start >= end) break;
    if (p.start > cursor) pieces.push({ start: cursor, end: Math.min(p.start, end) });
    cursor = Math.max(cursor, p.end);
    if (cursor >= end) break;
  }
  if (cursor < end) pieces.push({ start: cursor, end });
  return pieces;
}

/** RMS level in dBFS over [from, to) in samples, clamped to >= LEVEL_FLOOR_DB. */
function rangeLevelDb(samples: Float32Array, from: number, to: number): number {
  const lo = Math.max(0, from);
  const hi = Math.min(samples.length, to);
  let sum = 0;
  for (let i = lo; i < hi; i++) {
    const v = samples[i]!;
    if (Number.isFinite(v)) sum += v * v;
  }
  const rms = Math.sqrt(sum / Math.max(1, hi - lo));
  return 20 * Math.log10(Math.max(rms, levelFloor));
}

function makeFinding(
  category: "silence" | "noise",
  channel: number,
  sampleRate: number,
  startSeconds: number,
  endSeconds: number,
  evidence: Omit<GapNoiseEvidence, "durationSeconds">,
): GapNoiseFinding {
  const start = round3(startSeconds);
  const end = round3(endSeconds);
  // Severity scales with how far past its threshold the event is: duration/2.5 s for
  // silence, differenceDb/15 dB for noise; >= 3 high, >= 1.5 medium, else low.
  const ratio = category === "silence"
    ? (end - start) / MIN_SILENCE_SECONDS
    : (evidence.differenceDb ?? 0) / NOISE_RISE_DB;
  return {
    category,
    channel,
    interval: { startSeconds: start, endSeconds: end },
    evidence: { durationSeconds: round3(end - start), ...evidence },
    id: `${category}:ch${channel}:${start.toFixed(3)}`,
    severity: ratio >= 3 ? "high" : ratio >= 1.5 ? "medium" : "low",
    timebase: {
      sampleRate,
      startSample: Math.round(start * sampleRate),
      endSample: Math.round(end * sampleRate),
    },
  };
}

function silenceFindings(
  samples: Float32Array,
  sampleRate: number,
  frames: Frame[],
  channel: number,
  pauses: readonly { start: number; end: number }[],
): GapNoiseFinding[] {
  const out: GapNoiseFinding[] = [];
  const cap = Math.max(1, Math.round(REFINE_CAP_SECONDS * sampleRate));
  for (const [a, b] of runs(frames.map((f) => f.silent))) {
    // Frame edges straddle the true gap edges; refine to exact sample boundaries.
    let from = frames[a]!.startSample;
    let steps = 0;
    while (from > 0 && steps < cap && Math.abs(samples[from - 1]!) <= SILENCE_PEAK) { from--; steps++; }
    let to = frames[b]!.endSample;
    steps = 0;
    while (to < samples.length && steps < cap && Math.abs(samples[to]!) <= SILENCE_PEAK) { to++; steps++; }
    const start = from / sampleRate;
    const end = to / sampleRate;
    if (end - start < MIN_SILENCE_SECONDS) continue;
    for (const piece of uncovered(start, end, pauses)) {
      if (piece.end - piece.start < MIN_SILENCE_SECONDS) continue;
      out.push(makeFinding("silence", channel, sampleRate, piece.start, piece.end, {
        noiseFloorDb: round1(rangeLevelDb(
          samples,
          Math.round(piece.start * sampleRate),
          Math.round(piece.end * sampleRate),
        )),
      }));
    }
  }
  return out;
}

function noiseFindings(frames: Frame[], channel: number, sampleRate: number): GapNoiseFinding[] {
  const out: GapNoiseFinding[] = [];
  const nonSilent = frames.filter((f) => !f.silent);
  if (nonSilent.length === 0) return out;
  const baseline = percentile(nonSilent.map((f) => f.levelDb).sort((x, y) => x - y), BASELINE_PERCENTILE);
  const elevated = frames.map((f) => !f.silent && f.levelDb >= baseline + NOISE_DETECT_DB);
  for (const [a, b] of runs(elevated)) {
    const start = frames[a]!.start;
    const end = frames[b]!.end;
    if (end - start < MIN_NOISE_SECONDS - NOISE_SPAN_TOLERANCE) continue;
    const levels = frames.slice(a, b + 1).map((f) => f.levelDb).sort((x, y) => x - y);
    const median = percentile(levels, 50);
    const dips = levels.filter((l) => l <= median - SPEECH_DIP_DB).length / levels.length;
    if (dips >= SPEECH_DIP_FRACTION || percentile(levels, 90) - percentile(levels, 10) >= SPEECH_SPREAD_DB) continue;
    // Surrounding floor: non-elevated, non-silent frames near the candidate.
    const near = frames.filter((f, i) => !f.silent && !elevated[i]
      && f.end > start - CONTEXT_SECONDS && f.start < end + CONTEXT_SECONDS);
    const pool = near.length > 0 ? near : frames.filter((f, i) => !f.silent && !elevated[i]);
    if (pool.length === 0) continue; // no surrounding floor to compare against
    const floor = percentile(pool.map((f) => f.levelDb).sort((x, y) => x - y), BASELINE_PERCENTILE);
    const noiseFloorDb = round1(median);
    const baselineDb = round1(floor);
    const differenceDb = round1(noiseFloorDb - baselineDb);
    if (differenceDb < NOISE_DETECT_DB) continue;
    out.push(makeFinding("noise", channel, sampleRate, start, end, { noiseFloorDb, baselineDb, differenceDb }));
  }
  return out;
}

/**
 * Detects long near-digital silence gaps and sustained rises of the non-speech noise
 * floor, per channel. Returns one merged finding per event, sorted by channel and
 * start; [] when there is nothing to report. See the module header for thresholds.
 */
export function detectGapsAndNoise(
  channels: readonly Float32Array[],
  sampleRate: number,
  options?: GapNoiseOptions,
): GapNoiseFinding[] {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) return [];
  const findings: GapNoiseFinding[] = [];
  for (let channel = 0; channel < channels.length; channel++) {
    const samples = channels[channel]!;
    const frames = analyze(samples, sampleRate);
    if (frames.length === 0) continue; // shorter than one frame: no evidence
    if (!frames.some((f) => !f.silent)) continue; // no non-silent context to compare against
    const pauses = mergePauses(options?.intentionalPauses ?? [], samples.length / sampleRate);
    findings.push(...silenceFindings(samples, sampleRate, frames, channel, pauses));
    findings.push(...noiseFindings(frames, channel, sampleRate));
  }
  return findings.sort((x, y) => x.channel - y.channel
    || x.interval.startSeconds - y.interval.startSeconds
    || x.category.localeCompare(y.category));
}
