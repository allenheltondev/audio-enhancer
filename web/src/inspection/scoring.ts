// Scoring a detector against labeled recordings. Pure logic: no React, no DOM. Unit tested in
// scoring.test.ts.
//
// The rule is fixed, so scores from different runs can be compared:
// - An event can match a label of the same category, in the same recording when both name one.
// - A label with a length matches an event that overlaps it enough: the intersection of the two is
//   at least SCORING_OVERLAP_THRESHOLD of their union.
// - A label without a length is a point in time (a click, a pop). It matches an event that starts
//   within SCORING_TIMING_TOLERANCE_SECONDS of it, however long that event is.
// - Matching is one to one, the best pair first. Of several detections of one label the best counts
//   and the others are false positives.

/** The least intersection over union that matches a label with a length. */
export const SCORING_OVERLAP_THRESHOLD = 0.5;
/** The furthest from a point label an event may start and still match it (seconds). */
export const SCORING_TIMING_TOLERANCE_SECONDS = 0.25;

/** A stretch of a recording. */
export interface Interval {
  startSeconds: number;
  endSeconds: number;
}

/** Something a detector found, or a person labeled. */
export interface ScoredEvent {
  /** Unique among the predictions, and among the labels. */
  id: string;
  category: string;
  /** On a label, an end at or before the start marks a point in time. */
  interval: Interval;
  /** The recording it is in. */
  trackId?: string;
}

export interface ScoringOptions {
  overlapThreshold?: number;
  timingToleranceSeconds?: number;
  /** Recordings with nothing to find in them: whatever is predicted there is a false alarm. */
  cleanTrackIds?: readonly string[];
}

/** How far off the starts of the matched events are (seconds, early or late alike). Null when nothing matched. */
export interface TimingError {
  /** How many matches this is over. */
  count: number;
  mean: number | null;
  /** The upper of the two middle values when the count is even. */
  median: number | null;
  max: number | null;
}

/** The counts and ratios of one category, or of all of them. A ratio with nothing to measure is null, not 0. */
export interface ClassScore {
  /** Events that matched a label. */
  tp: number;
  /** Events that did not. */
  fp: number;
  /** Labels no event matched. */
  fn: number;
  precision: number | null;
  recall: number | null;
  /** Null when nothing matched. */
  f1: number | null;
  timingErrorSeconds: TimingError;
}

export interface DetectionMatch {
  predictedId: string;
  labeledId: string;
  category: string;
  /** Intersection over union; 0 for a point label. */
  iou: number;
  startErrorSeconds: number;
  endErrorSeconds: number;
}

/** The result of scoreDetections: plain JSON. */
export interface DetectionReport {
  /** The rule that was applied. */
  overlapThreshold: number;
  timingToleranceSeconds: number;
  /** By category: every one that was predicted or labeled. */
  classes: Record<string, ClassScore>;
  overall: ClassScore;
  /** In the order they were made: best first. */
  matches: DetectionMatch[];
  /** The false positives and the missed labels, in the order they were given. */
  unmatchedPredictedIds: string[];
  unmatchedLabeledIds: string[];
  /** How many clean recordings there are, and the false positives on them, in all and per recording. */
  cleanTracks: { count: number; falsePositives: number; perTrack: number | null };
}

/** Matches predicted events to labeled ones and scores them, by category and overall. */
export function scoreDetections(predicted: readonly ScoredEvent[], labeled: readonly ScoredEvent[], {
  overlapThreshold = SCORING_OVERLAP_THRESHOLD, timingToleranceSeconds = SCORING_TIMING_TOLERANCE_SECONDS, cleanTrackIds = [],
}: ScoringOptions = {}): DetectionReport {
  const candidates: { event: ScoredEvent; label: ScoredEvent; iou: number; score: number }[] = [];
  for (const event of predicted) {
    for (const label of labeled) {
      if (event.category !== label.category) continue;
      if (event.trackId !== undefined && label.trackId !== undefined && event.trackId !== label.trackId) continue;
      if (label.interval.endSeconds > label.interval.startSeconds) {
        const iou = intersectionOverUnion(event.interval, label.interval);
        if (iou >= overlapThreshold) candidates.push({ event, label, iou, score: iou });
      } else {
        const off = Math.abs(event.interval.startSeconds - label.interval.startSeconds);
        // At a tolerance of 0 only an exact hit matches, and it scores 1 rather than 0 / 0.
        const score = timingToleranceSeconds > 0 ? 1 - off / timingToleranceSeconds : 1;
        if (off <= timingToleranceSeconds) candidates.push({ event, label, iou: 0, score });
      }
    }
  }
  // Ties go by id, so what matches does not depend on the order of the input.
  candidates.sort((a, b) => b.score - a.score || compareIds(a.event.id, b.event.id) || compareIds(a.label.id, b.label.id));

  const matches: DetectionMatch[] = [];
  const matchedEvents = new Set<string>();
  const matchedLabels = new Set<string>();
  for (const { event, label, iou } of candidates) {
    if (matchedEvents.has(event.id) || matchedLabels.has(label.id)) continue;
    matchedEvents.add(event.id);
    matchedLabels.add(label.id);
    matches.push({
      predictedId: event.id, labeledId: label.id, category: label.category, iou,
      startErrorSeconds: Math.abs(event.interval.startSeconds - label.interval.startSeconds),
      endErrorSeconds: Math.abs(event.interval.endSeconds - label.interval.endSeconds),
    });
  }

  const falsePositives = predicted.filter((event) => !matchedEvents.has(event.id));
  const missed = labeled.filter((label) => !matchedLabels.has(label.id));
  const scoreOf = (isIn: (x: { category: string }) => boolean) =>
    classScore(matches.filter(isIn), falsePositives.filter(isIn).length, missed.filter(isIn).length);
  const categories = new Set([...predicted, ...labeled].map((event) => event.category));
  const clean = new Set(cleanTrackIds);
  const falseAlarms = falsePositives.filter((event) => event.trackId !== undefined && clean.has(event.trackId)).length;

  return {
    overlapThreshold,
    timingToleranceSeconds,
    classes: Object.fromEntries([...categories].map((category) => [category, scoreOf((x) => x.category === category)])),
    overall: scoreOf(() => true),
    matches,
    unmatchedPredictedIds: falsePositives.map((event) => event.id),
    unmatchedLabeledIds: missed.map((label) => label.id),
    cleanTracks: { count: clean.size, falsePositives: falseAlarms, perTrack: ratio(falseAlarms, clean.size) },
  };
}

function classScore(matches: readonly DetectionMatch[], fp: number, fn: number): ClassScore {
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

const ratio = (part: number, whole: number) => (whole ? part / whole : null);

/** From 0, for intervals that do not overlap, to 1 for the same interval. At least one must have a length. */
function intersectionOverUnion(a: Interval, b: Interval): number {
  const shared = Math.max(0, Math.min(a.endSeconds, b.endSeconds) - Math.max(a.startSeconds, b.startSeconds));
  // The union of two that overlap is everything from the first start to the last end.
  return shared / (Math.max(a.endSeconds, b.endSeconds) - Math.min(a.startSeconds, b.startSeconds));
}

/** Plain string order, the same in every locale. */
const compareIds = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
