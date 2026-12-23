// Detector scoring: match predicted events to labeled events one-to-one per category and report
// precision, recall and timing error. Pure logic, no React, no DOM. Unit tested in scoring.test.ts.
//
// The matching rule is fixed and documented here. Whether an event is an interval or a point is
// decided on the labeled side only: a labeled interval with endSeconds > startSeconds is an
// interval event and matches a prediction at IoU >= SCORING_OVERLAP_THRESHOLD (intersection over
// union of the two intervals, in seconds); a labeled interval with endSeconds <= startSeconds is a
// point event and matches at |predicted start - labeled start| <= SCORING_TIMING_TOLERANCE_SECONDS.
// A pair is a candidate only when the categories are equal and, when both sides carry a trackId,
// the trackIds are equal. Candidates are accepted greedily, best score first (IoU for interval
// pairs, 1 - |start difference| / tolerance for point pairs), ties broken by predictedId then
// labeledId ascending; each prediction and each label is used at most once, so duplicate
// detections leave all but one as false positives.

/** The fixed IoU threshold an interval prediction must reach to match a labeled interval. */
export const SCORING_OVERLAP_THRESHOLD = 0.5;
/** The fixed timing tolerance (seconds) for point events. */
export const SCORING_TIMING_TOLERANCE_SECONDS = 0.25;

export interface ScoringInterval {
  startSeconds: number;
  endSeconds: number;
}

/** One predicted or labeled event. Ids are assumed unique within each side. */
export interface ScoringEvent {
  id: string;
  category: string;
  interval: ScoringInterval;
  trackId?: string;
}

export interface ScoringOptions {
  /** Defaults to SCORING_OVERLAP_THRESHOLD. */
  overlapThreshold?: number;
  /** Defaults to SCORING_TIMING_TOLERANCE_SECONDS. */
  timingToleranceSeconds?: number;
  /** Tracks known to be clean: unmatched predictions on them count as false positives. */
  cleanTrackIds?: readonly string[];
}

export interface TimingErrorSummary {
  count: number;
  mean: number | null;
  median: number | null;
  max: number | null;
}

export interface ClassScore {
  tp: number;
  fp: number;
  fn: number;
  precision: number | null;
  recall: number | null;
  f1: number | null;
  timingErrorSeconds: TimingErrorSummary;
}

export interface ScoringMatch {
  predictedId: string;
  labeledId: string;
  category: string;
  /** IoU for interval pairs; 0 for point-event matches. */
  iou: number;
  startErrorSeconds: number;
  endErrorSeconds: number;
}

export interface ScoringResult {
  overlapThreshold: number;
  timingToleranceSeconds: number;
  classes: Record<string, ClassScore>;
  overall: ClassScore;
  matches: ScoringMatch[];
  unmatchedPredictedIds: string[];
  unmatchedLabeledIds: string[];
  cleanTracks: {
    count: number;
    falsePositives: number;
    perTrack: number | null;
  };
}

interface Candidate {
  predicted: ScoringEvent;
  labeled: ScoringEvent;
  score: number;
  iou: number;
}

/** Intersection over union of two intervals, in seconds. 0 when the union is empty. */
function iou(a: ScoringInterval, b: ScoringInterval): number {
  const intersection = Math.max(0, Math.min(a.endSeconds, b.endSeconds) - Math.max(a.startSeconds, b.startSeconds));
  const union = (a.endSeconds - a.startSeconds) + (b.endSeconds - b.startSeconds) - intersection;
  return union > 0 ? intersection / union : 0;
}

/** A labeled event is a point event when its interval has no length; the rule is keyed on the labeled side only. */
const isPoint = (event: ScoringEvent) => event.interval.endSeconds <= event.interval.startSeconds;

/** Precision, recall and f1 for a tp/fp/fn count. Null when the denominator is zero, never NaN or 0-by-fiat. */
function metrics(tp: number, fp: number, fn: number): Pick<ClassScore, "precision" | "recall" | "f1"> {
  const precision = tp + fp > 0 ? tp / (tp + fp) : null;
  const recall = tp + fn > 0 ? tp / (tp + fn) : null;
  const f1 = precision !== null && recall !== null && precision + recall > 0
    ? (2 * precision * recall) / (precision + recall)
    : null;
  return { precision, recall, f1 };
}

/** Timing error over the matches' startErrorSeconds: count, mean, upper median (index floor(count/2)) and max. */
function timingError(errors: readonly number[]): TimingErrorSummary {
  if (errors.length === 0) return { count: 0, mean: null, median: null, max: null };
  const sorted = [...errors].sort((a, b) => a - b);
  const sum = sorted.reduce((total, error) => total + error, 0);
  return {
    count: sorted.length,
    mean: sum / sorted.length,
    median: sorted[Math.floor(sorted.length / 2)]!,
    max: sorted[sorted.length - 1]!,
  };
}

function classScore(tp: number, fp: number, fn: number, errors: readonly number[]): ClassScore {
  return { tp, fp, fn, ...metrics(tp, fp, fn), timingErrorSeconds: timingError(errors) };
}

/**
 * Scores predicted events against labeled events. Matching is one-to-one per category, greedy
 * best-first; see the header comment for the fixed rule. The result is JSON-able.
 */
export function scoreDetections(
  predicted: readonly ScoringEvent[],
  labeled: readonly ScoringEvent[],
  options: ScoringOptions = {},
): ScoringResult {
  const overlapThreshold = options.overlapThreshold ?? SCORING_OVERLAP_THRESHOLD;
  const timingToleranceSeconds = options.timingToleranceSeconds ?? SCORING_TIMING_TOLERANCE_SECONDS;

  // Build every candidate pair, then accept them greedily in deterministic order.
  const candidates: Candidate[] = [];
  for (const p of predicted) {
    for (const l of labeled) {
      if (p.category !== l.category) continue;
      if (p.trackId !== undefined && l.trackId !== undefined && p.trackId !== l.trackId) continue;
      if (isPoint(l)) {
        const difference = Math.abs(p.interval.startSeconds - l.interval.startSeconds);
        if (difference <= timingToleranceSeconds) {
          candidates.push({ predicted: p, labeled: l, score: 1 - difference / timingToleranceSeconds, iou: 0 });
        }
      } else {
        const overlap = iou(p.interval, l.interval);
        if (overlap >= overlapThreshold) candidates.push({ predicted: p, labeled: l, score: overlap, iou: overlap });
      }
    }
  }
  candidates.sort((a, b) =>
    b.score - a.score
    || (a.predicted.id < b.predicted.id ? -1 : a.predicted.id > b.predicted.id ? 1 : 0)
    || (a.labeled.id < b.labeled.id ? -1 : a.labeled.id > b.labeled.id ? 1 : 0));

  const usedPredicted = new Set<string>();
  const usedLabeled = new Set<string>();
  const matches: ScoringMatch[] = [];
  for (const candidate of candidates) {
    if (usedPredicted.has(candidate.predicted.id) || usedLabeled.has(candidate.labeled.id)) continue;
    usedPredicted.add(candidate.predicted.id);
    usedLabeled.add(candidate.labeled.id);
    matches.push({
      predictedId: candidate.predicted.id,
      labeledId: candidate.labeled.id,
      category: candidate.predicted.category,
      iou: candidate.iou,
      startErrorSeconds: Math.abs(candidate.predicted.interval.startSeconds - candidate.labeled.interval.startSeconds),
      endErrorSeconds: Math.abs(candidate.predicted.interval.endSeconds - candidate.labeled.interval.endSeconds),
    });
  }

  const unmatchedPredictedIds = predicted.filter((p) => !usedPredicted.has(p.id)).map((p) => p.id);
  const unmatchedLabeledIds = labeled.filter((l) => !usedLabeled.has(l.id)).map((l) => l.id);

  // One class entry per category in the union of both sides, plus the overall aggregate.
  const categories = new Set<string>();
  for (const event of predicted) categories.add(event.category);
  for (const event of labeled) categories.add(event.category);

  const errorsByCategory = new Map<string, number[]>();
  const tpByCategory = new Map<string, number>();
  for (const match of matches) {
    tpByCategory.set(match.category, (tpByCategory.get(match.category) ?? 0) + 1);
    const errors = errorsByCategory.get(match.category) ?? [];
    errors.push(match.startErrorSeconds);
    errorsByCategory.set(match.category, errors);
  }
  const fpByCategory = new Map<string, number>();
  for (const p of predicted) {
    if (!usedPredicted.has(p.id)) fpByCategory.set(p.category, (fpByCategory.get(p.category) ?? 0) + 1);
  }
  const fnByCategory = new Map<string, number>();
  for (const l of labeled) {
    if (!usedLabeled.has(l.id)) fnByCategory.set(l.category, (fnByCategory.get(l.category) ?? 0) + 1);
  }

  const classes: Record<string, ClassScore> = {};
  for (const category of categories) {
    classes[category] = classScore(
      tpByCategory.get(category) ?? 0,
      fpByCategory.get(category) ?? 0,
      fnByCategory.get(category) ?? 0,
      errorsByCategory.get(category) ?? [],
    );
  }
  const overall = classScore(matches.length, unmatchedPredictedIds.length, unmatchedLabeledIds.length,
    matches.map((match) => match.startErrorSeconds));

  // False positives on clean tracks: unmatched predictions whose trackId is in the clean set.
  const cleanTrackIds = new Set(options.cleanTrackIds ?? []);
  const cleanFalsePositives = predicted.filter((p) => !usedPredicted.has(p.id) && p.trackId !== undefined && cleanTrackIds.has(p.trackId)).length;

  return {
    overlapThreshold,
    timingToleranceSeconds,
    classes,
    overall,
    matches,
    unmatchedPredictedIds,
    unmatchedLabeledIds,
    cleanTracks: {
      count: cleanTrackIds.size,
      falsePositives: cleanFalsePositives,
      perTrack: cleanTrackIds.size > 0 ? cleanFalsePositives / cleanTrackIds.size : null,
    },
  };
}
