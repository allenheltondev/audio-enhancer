// Scores a detector: what it found in some recordings against what a person labeled there. Pure
// logic: no React, no DOM. Unit tested in scoring.test.ts.
//
// The rule is fixed, so scores from different runs compare. A prediction can only find a label of its
// own category and, when both name a track, on the same track:
//
// - A label with a length is found by a prediction whose intersection over union with it (IoU) is at
//   least SCORING_OVERLAP_THRESHOLD. The IoU is the pair's score.
// - A label without one is a point event, such as a click. It is found by a prediction that starts
//   within SCORING_TIMING_TOLERANCE_SECONDS of it, however long the prediction is. The pair's score
//   goes from 1 (the same start) down to 0 (the whole tolerance away).
//
// Pairs are taken best score first, then by predicted id and labeled id, and each prediction and each
// label is used once. So a second detection of the same event is a false positive, and a prediction
// lying across two events finds one of them.

/** The least intersection over union at which a prediction finds a labeled interval. */
export const SCORING_OVERLAP_THRESHOLD = 0.5;
/** The furthest a prediction may start from a labeled point event and still find it (seconds). */
export const SCORING_TIMING_TOLERANCE_SECONDS = 0.25;

/** Something in a recording that a detector predicted or a person labeled. */
export interface InspectionEvent {
  /** Unique among the predictions, or among the labels. */
  id: string;
  category: string;
  /** A label that does not end after it starts is a point event. */
  interval: { startSeconds: number; endSeconds: number };
  /** The recording it is in, when several are scored together. */
  trackId?: string;
}

export interface ScoringOptions {
  overlapThreshold?: number;
  timingToleranceSeconds?: number;
  /** Recordings with nothing wrong in them, to count the false positives on. */
  cleanTrackIds?: readonly string[];
}

/** The scores of one category, or of all of them. A ratio with nothing to divide by is null, not 0. */
export interface ClassScore {
  /** Predictions that found a label, predictions that did not, and labels nothing found. */
  tp: number;
  fp: number;
  fn: number;
  precision: number | null;
  recall: number | null;
  f1: number | null;
  /** How far the matches' starts are off, early or late alike. The median of an even count is the upper one. */
  timingErrorSeconds: { count: number; mean: number | null; median: number | null; max: number | null };
}

export interface DetectionMatch {
  predictedId: string;
  labeledId: string;
  category: string;
  /** 0 for a point event. */
  iou: number;
  /** How far apart the two starts and the two ends are, early or late alike. */
  startErrorSeconds: number;
  endErrorSeconds: number;
}

/** Plain JSON, to save or compare. */
export interface DetectionScores {
  /** The rule these scores were made with. */
  overlapThreshold: number;
  timingToleranceSeconds: number;
  /** Every category that was predicted or labeled. */
  classes: Record<string, ClassScore>;
  overall: ClassScore;
  /** Best first: the order they were taken in. */
  matches: DetectionMatch[];
  unmatchedPredictedIds: string[];
  unmatchedLabeledIds: string[];
  /** False positives on the clean tracks, in all and per track (null when there are no clean tracks). */
  cleanTracks: { count: number; falsePositives: number; perTrack: number | null };
}

interface Pair {
  predicted: InspectionEvent;
  labeled: InspectionEvent;
  iou: number;
  score: number;
}

/**
 * Limits and ties are compared to the billionth: times are decimals kept in binary, so 0.55 - 0.3 comes
 * out a hair over 0.25, and being 0.1 s early or late at 1 s gives two different numbers.
 */
const billionths = (x: number) => Math.round(x * 1e9);

/** The pair the two make, or undefined when the prediction does not find the label. */
function pairOf(predicted: InspectionEvent, labeled: InspectionEvent, overlapThreshold: number, toleranceSeconds: number): Pair | undefined {
  if (predicted.category !== labeled.category) return undefined;
  if (predicted.trackId !== undefined && labeled.trackId !== undefined && predicted.trackId !== labeled.trackId) return undefined;
  const p = predicted.interval;
  const l = labeled.interval;
  if (l.endSeconds > l.startSeconds) {
    const shared = Math.max(0, Math.min(p.endSeconds, l.endSeconds) - Math.max(p.startSeconds, l.startSeconds));
    const iou = shared / (p.endSeconds - p.startSeconds + (l.endSeconds - l.startSeconds) - shared);
    return billionths(iou) >= billionths(overlapThreshold) ? { predicted, labeled, iou, score: iou } : undefined;
  }
  const error = Math.abs(p.startSeconds - l.startSeconds);
  const score = toleranceSeconds > 0 ? 1 - error / toleranceSeconds : 1;
  return billionths(error) <= billionths(toleranceSeconds) ? { predicted, labeled, iou: 0, score } : undefined;
}

const byId = (a: InspectionEvent, b: InspectionEvent) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function classScore(matches: readonly DetectionMatch[], fp: number, fn: number): ClassScore {
  const tp = matches.length;
  const precision = tp + fp ? tp / (tp + fp) : null;
  const recall = tp + fn ? tp / (tp + fn) : null;
  const errors = matches.map((match) => match.startErrorSeconds).sort((a, b) => a - b);
  return {
    tp, fp, fn, precision, recall,
    f1: precision && recall ? (2 * precision * recall) / (precision + recall) : null,
    timingErrorSeconds: {
      count: tp,
      mean: tp ? errors.reduce((sum, error) => sum + error, 0) / tp : null,
      median: errors[Math.floor(tp / 2)] ?? null,
      max: errors[tp - 1] ?? null,
    },
  };
}

/** Scores `predicted` against `labeled` by the rule above. */
export function scoreDetections(predicted: readonly InspectionEvent[], labeled: readonly InspectionEvent[], options: ScoringOptions = {}): DetectionScores {
  const { overlapThreshold = SCORING_OVERLAP_THRESHOLD, timingToleranceSeconds = SCORING_TIMING_TOLERANCE_SECONDS, cleanTrackIds = [] } = options;

  const pairs: Pair[] = [];
  for (const p of predicted) {
    for (const l of labeled) {
      const pair = pairOf(p, l, overlapThreshold, timingToleranceSeconds);
      if (pair) pairs.push(pair);
    }
  }
  pairs.sort((a, b) => billionths(b.score) - billionths(a.score) || byId(a.predicted, b.predicted) || byId(a.labeled, b.labeled));

  const used = new Set<InspectionEvent>();
  const found = new Set<InspectionEvent>();
  const matches: DetectionMatch[] = [];
  for (const { predicted: p, labeled: l, iou } of pairs) {
    if (used.has(p) || found.has(l)) continue;
    used.add(p);
    found.add(l);
    matches.push({
      predictedId: p.id, labeledId: l.id, category: l.category, iou,
      startErrorSeconds: Math.abs(p.interval.startSeconds - l.interval.startSeconds),
      endErrorSeconds: Math.abs(p.interval.endSeconds - l.interval.endSeconds),
    });
  }

  const extra = predicted.filter((p) => !used.has(p));
  const missed = labeled.filter((l) => !found.has(l));
  const categories = new Set([...predicted, ...labeled].map((event) => event.category));
  const clean = new Set(cleanTrackIds);
  const falsePositives = extra.filter((p) => p.trackId !== undefined && clean.has(p.trackId)).length;
  return {
    overlapThreshold, timingToleranceSeconds,
    classes: Object.fromEntries([...categories].map((category) => {
      const isIn = (item: { category: string }) => item.category === category;
      return [category, classScore(matches.filter(isIn), extra.filter(isIn).length, missed.filter(isIn).length)];
    })),
    overall: classScore(matches, extra.length, missed.length),
    matches,
    unmatchedPredictedIds: extra.map((p) => p.id),
    unmatchedLabeledIds: missed.map((l) => l.id),
    cleanTracks: { count: clean.size, falsePositives, perTrack: clean.size ? falsePositives / clean.size : null },
  };
}
