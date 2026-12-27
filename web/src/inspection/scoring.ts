// Scores what a detector found against labeled intervals. Pure: no React, no DOM, and the report is
// plain JSON. Unit tested in scoring.test.ts.
//
// The rule is fixed, so reports can be compared between detectors and over time. A prediction and a
// label match only in the same category and, when both name a track, in the same track:
// - a labeled interval, when their intersection over union is at least SCORING_OVERLAP_THRESHOLD;
// - a labeled point event (zero length), when the prediction starts within
//   SCORING_TIMING_TOLERANCE_SECONDS of it, however long the prediction is.
// Pairs are taken best first and each side is used once, so a second detection of the same defect is
// a false positive, and one long prediction finds only one defect.
//
// A figure with nothing to compute it from is null, never 0: a category nothing was predicted for has
// no precision.

/** The smallest intersection over union at which a labeled interval counts as found. */
export const SCORING_OVERLAP_THRESHOLD = 0.5;
/** How far from a labeled point event a prediction may start and still count as finding it. */
export const SCORING_TIMING_TOLERANCE_SECONDS = 0.25;

/** A predicted or labeled defect. Ids are unique within the predictions, and within the labels. */
export interface ScoredInterval {
  id: string;
  category: string;
  /** Seconds. A label whose end is not after its start is a point event. */
  interval: { startSeconds: number; endSeconds: number };
  /** The recording it is in, when several are scored together. */
  trackId?: string;
}

/** The defaults are the fixed rule. Scores made with another do not compare; the report says which was used. */
export interface ScoringOptions {
  overlapThreshold?: number;
  timingToleranceSeconds?: number;
  /** Tracks known to have no defects: the false positives on them are also counted apart. */
  cleanTrackIds?: readonly string[];
}

export interface Score {
  tp: number;
  fp: number;
  fn: number;
  precision: number | null;
  recall: number | null;
  f1: number | null;
  /** How far apart matched pairs start, early or late alike. The median of an even count is the upper one. */
  timingErrorSeconds: { count: number; mean: number | null; median: number | null; max: number | null };
}

export interface ScoredMatch {
  predictedId: string;
  labeledId: string;
  category: string;
  /** Intersection over union; 0 for a point event. */
  iou: number;
  startErrorSeconds: number;
  endErrorSeconds: number;
}

export interface ScoringReport {
  /** The rule the report was made with. */
  overlapThreshold: number;
  timingToleranceSeconds: number;
  /** Every category that was predicted or labeled. */
  classes: Record<string, Score>;
  overall: Score;
  /** In the order they were accepted: best first. */
  matches: ScoredMatch[];
  unmatchedPredictedIds: string[];
  unmatchedLabeledIds: string[];
  cleanTracks: { count: number; falsePositives: number; perTrack: number | null };
}

/** A prediction and a label that may match, with their positions in the input. */
interface Pair extends Fit {
  prediction: ScoredInterval;
  label: ScoredInterval;
  p: number;
  l: number;
}

/** How well a prediction fits a label (0 to 1), and their overlap. */
interface Fit {
  score: number;
  iou: number;
}

const ratio = (part: number, whole: number) => (whole > 0 ? part / whole : null);
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/**
 * Drops floating-point noise from what decides a match. 0.7 - 0.6 is a hair under 0.1, so without this a
 * pair exactly on a limit, or tied with another, would go either way depending on where in the audio it is.
 */
const round = (x: number) => Math.round(x * 1e9) / 1e9;

export function scoreDetections(predicted: readonly ScoredInterval[], labeled: readonly ScoredInterval[],
  options: ScoringOptions = {}): ScoringReport {
  const overlapThreshold = options.overlapThreshold ?? SCORING_OVERLAP_THRESHOLD;
  const timingToleranceSeconds = options.timingToleranceSeconds ?? SCORING_TIMING_TOLERANCE_SECONDS;

  const pairs: Pair[] = [];
  predicted.forEach((prediction, p) => labeled.forEach((label, l) => {
    const fit = fitOf(prediction, label, overlapThreshold, timingToleranceSeconds);
    if (fit) pairs.push({ ...fit, prediction, label, p, l });
  }));
  // Best first. Ties go by id, so the order of the input does not decide who matches.
  pairs.sort((a, b) => b.score - a.score || compare(a.prediction.id, b.prediction.id) || compare(a.label.id, b.label.id));

  const matches: ScoredMatch[] = [];
  const usedPredictions = new Set<number>();
  const usedLabels = new Set<number>();
  for (const { prediction, label, p, l, iou } of pairs) {
    if (usedPredictions.has(p) || usedLabels.has(l)) continue;
    usedPredictions.add(p);
    usedLabels.add(l);
    matches.push({
      predictedId: prediction.id, labeledId: label.id, category: label.category, iou,
      startErrorSeconds: Math.abs(prediction.interval.startSeconds - label.interval.startSeconds),
      endErrorSeconds: Math.abs(prediction.interval.endSeconds - label.interval.endSeconds),
    });
  }
  const falsePositives = predicted.filter((_, p) => !usedPredictions.has(p));
  const misses = labeled.filter((_, l) => !usedLabels.has(l));

  const categories = [...new Set([...predicted, ...labeled].map((item) => item.category))].sort();
  const classes = categories.map((category): [string, Score] => {
    const inClass = (item: { category: string }) => item.category === category;
    return [category, tally(matches.filter(inClass), falsePositives.filter(inClass).length, misses.filter(inClass).length)];
  });
  const cleanTrackIds = new Set(options.cleanTrackIds);
  const onCleanTracks = falsePositives.filter(({ trackId }) => trackId != null && cleanTrackIds.has(trackId)).length;

  return {
    overlapThreshold,
    timingToleranceSeconds,
    classes: Object.fromEntries(classes),
    overall: tally(matches, falsePositives.length, misses.length),
    matches,
    unmatchedPredictedIds: falsePositives.map(({ id }) => id),
    unmatchedLabeledIds: misses.map(({ id }) => id),
    cleanTracks: { count: cleanTrackIds.size, falsePositives: onCleanTracks, perTrack: ratio(onCleanTracks, cleanTrackIds.size) },
  };
}

/** Undefined when the two cannot match. Whether it is a point event is up to the label alone. */
function fitOf(prediction: ScoredInterval, label: ScoredInterval,
  overlapThreshold: number, timingTolerance: number): Fit | undefined {
  if (prediction.category !== label.category) return undefined;
  if (prediction.trackId != null && label.trackId != null && prediction.trackId !== label.trackId) return undefined;
  if (label.interval.endSeconds > label.interval.startSeconds) {
    const iou = intersectionOverUnion(prediction.interval, label.interval);
    return round(iou) >= round(overlapThreshold) ? { score: round(iou), iou } : undefined;
  }
  const error = Math.abs(prediction.interval.startSeconds - label.interval.startSeconds);
  if (!(round(error) <= round(timingTolerance))) return undefined;
  // With no error there is nothing to divide, which matters when the tolerance is 0.
  return { score: round(error) > 0 ? round(1 - error / timingTolerance) : 1, iou: 0 };
}

function intersectionOverUnion(a: ScoredInterval["interval"], b: ScoredInterval["interval"]): number {
  const intersection = Math.min(a.endSeconds, b.endSeconds) - Math.max(a.startSeconds, b.startSeconds);
  if (!(intersection > 0)) return 0;
  // They overlap, so together they run from the first start to the last end.
  return intersection / (Math.max(a.endSeconds, b.endSeconds) - Math.min(a.startSeconds, b.startSeconds));
}

function tally(matches: readonly ScoredMatch[], fp: number, fn: number): Score {
  const tp = matches.length;
  const precision = ratio(tp, tp + fp);
  const recall = ratio(tp, tp + fn);
  const errors = matches.map((match) => match.startErrorSeconds).sort((a, b) => a - b);
  return {
    tp, fp, fn, precision, recall,
    f1: precision && recall ? (2 * precision * recall) / (precision + recall) : null,
    timingErrorSeconds: {
      count: tp,
      mean: ratio(errors.reduce((sum, error) => sum + error, 0), tp),
      median: errors[Math.floor(tp / 2)] ?? null,
      max: errors[tp - 1] ?? null,
    },
  };
}
