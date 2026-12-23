// Detector scoring: how well predicted detections match labeled ones. Pure logic: no React, no DOM.
// Unit tested in scoring.test.ts. Run it with `npm run test -- inspection` in web/ (or `npx vitest
// run src/inspection`); `npm run verify` typechecks, tests and builds everything.
//
// Matching is one-to-one per category, greedy best-first, under a documented fixed rule: interval
// events match at IoU >= SCORING_OVERLAP_THRESHOLD, point events (a zero-length labeled interval)
// at |start difference| <= SCORING_TIMING_TOLERANCE_SECONDS. Both are reported back in the result,
// so a score sheet always says which rule produced it. Candidates are ordered by score descending,
// then predicted id, then labeled id (both lexicographic), and accepted in that order; each
// prediction and each label is used at most once, so duplicate detections leave all but one as
// false positives.
//
// The result is JSON-able: precision, recall and f1 are null (never NaN, never 0 by fiat) when
// their denominator is empty, and timing error aggregates the matches' absolute start errors.

/** The fixed overlap rule: an interval pair matches at IoU >= this. */
export const SCORING_OVERLAP_THRESHOLD = 0.5;
/** The fixed timing rule: a point pair matches at |start difference| <= this (seconds). */
export const SCORING_TIMING_TOLERANCE_SECONDS = 0.25;

/** A predicted or labeled detection. Ids are assumed unique within each side. */
export interface Detection {
  id: string;
  category: string;
  interval: { startSeconds: number; endSeconds: number };
  trackId?: string;
}

export interface ScoreOptions {
  /** Defaults to SCORING_OVERLAP_THRESHOLD. */
  overlapThreshold?: number;
  /** Defaults to SCORING_TIMING_TOLERANCE_SECONDS. */
  timingToleranceSeconds?: number;
  /** Tracks known to be clean: unmatched predictions on them count as false positives. */
  cleanTrackIds?: readonly string[];
}

/** Timing error over a class's matches: absolute start errors, in seconds. */
export interface TimingError {
  count: number;
  mean: number | null;
  /** The upper median: index floor(count/2) of the ascending-sorted errors. */
  median: number | null;
  max: number | null;
}

/** One category's (or the overall) score. Null means "no cases", never zero. */
export interface ClassScore {
  tp: number;
  fp: number;
  fn: number;
  precision: number | null;
  recall: number | null;
  f1: number | null;
  timingErrorSeconds: TimingError;
}

/** One accepted pair, in greedy acceptance order. */
export interface DetectionMatch {
  predictedId: string;
  labeledId: string;
  category: string;
  /** IoU for interval pairs; 0 for point-event matches. */
  iou: number;
  /** |predicted start - labeled start|, seconds. */
  startErrorSeconds: number;
  /** |predicted end - labeled end|, seconds. */
  endErrorSeconds: number;
}

export interface CleanTrackScore {
  /** The number of distinct clean track ids. */
  count: number;
  /** Unmatched predictions whose trackId is a clean track. */
  falsePositives: number;
  /** falsePositives / count; null when there are no clean tracks. */
  perTrack: number | null;
}

export interface ScoreResult {
  overlapThreshold: number;
  timingToleranceSeconds: number;
  /** One entry per category in the union of predicted and labeled categories. */
  classes: Record<string, ClassScore>;
  overall: ClassScore;
  matches: DetectionMatch[];
  unmatchedPredictedIds: string[];
  unmatchedLabeledIds: string[];
  cleanTracks: CleanTrackScore;
}

/** Code-unit order: deterministic across locales, unlike localeCompare. */
function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Intersection over union of two intervals, in seconds. 0 when the union is empty. */
function intervalIou(a: Detection["interval"], b: Detection["interval"]): number {
  const intersection = Math.max(0, Math.min(a.endSeconds, b.endSeconds) - Math.max(a.startSeconds, b.startSeconds));
  const union = a.endSeconds - a.startSeconds + (b.endSeconds - b.startSeconds) - intersection;
  return union > 0 ? intersection / union : 0;
}

/** A labeled interval with endSeconds > startSeconds is an interval event; anything else a point. */
function isPointEvent(labeled: Detection): boolean {
  return !(labeled.interval.endSeconds > labeled.interval.startSeconds);
}

interface Candidate {
  predicted: Detection;
  labeled: Detection;
  score: number;
  iou: number;
}

/** All matchable pairs, best first: score descending, then predicted id, then labeled id. */
function candidates(predicted: readonly Detection[], labeled: readonly Detection[], overlapThreshold: number, timingToleranceSeconds: number): Candidate[] {
  const out: Candidate[] = [];
  for (const p of predicted) {
    for (const l of labeled) {
      if (p.category !== l.category) continue;
      // Both sides carrying a trackId must agree; a one-sided trackId does not block a match.
      if (p.trackId !== undefined && l.trackId !== undefined && p.trackId !== l.trackId) continue;
      if (isPointEvent(l)) {
        const difference = Math.abs(p.interval.startSeconds - l.interval.startSeconds);
        if (difference > timingToleranceSeconds) continue;
        // A zero tolerance only admits exact starts, which score 1 (avoids 0/0).
        const score = timingToleranceSeconds > 0 ? 1 - difference / timingToleranceSeconds : 1;
        out.push({ predicted: p, labeled: l, score, iou: 0 });
      } else {
        const iou = intervalIou(p.interval, l.interval);
        if (iou < overlapThreshold) continue;
        out.push({ predicted: p, labeled: l, score: iou, iou });
      }
    }
  }
  return out.sort(
    (a, b) => b.score - a.score || compareIds(a.predicted.id, b.predicted.id) || compareIds(a.labeled.id, b.labeled.id),
  );
}

function timingError(errors: readonly number[]): TimingError {
  if (errors.length === 0) return { count: 0, mean: null, median: null, max: null };
  const sorted = [...errors].sort((a, b) => a - b);
  return {
    count: sorted.length,
    mean: sorted.reduce((sum, error) => sum + error, 0) / sorted.length,
    median: sorted[Math.floor(sorted.length / 2)]!,
    max: sorted[sorted.length - 1]!,
  };
}

function classScore(tp: number, fp: number, fn: number, startErrors: readonly number[]): ClassScore {
  const precision = tp + fp === 0 ? null : tp / (tp + fp);
  const recall = tp + fn === 0 ? null : tp / (tp + fn);
  const f1 = precision === null || recall === null || precision + recall === 0 ? null : (2 * precision * recall) / (precision + recall);
  return { tp, fp, fn, precision, recall, f1, timingErrorSeconds: timingError(startErrors) };
}

/**
 * Scores predicted detections against labeled ones. Matching is greedy best-first per category
 * (see the header); `matches` is in acceptance order, the unmatched id lists in input order.
 */
export function scoreDetections(predicted: readonly Detection[], labeled: readonly Detection[], options: ScoreOptions = {}): ScoreResult {
  const overlapThreshold = options.overlapThreshold ?? SCORING_OVERLAP_THRESHOLD;
  const timingToleranceSeconds = options.timingToleranceSeconds ?? SCORING_TIMING_TOLERANCE_SECONDS;

  const matches: DetectionMatch[] = [];
  const usedPredicted = new Set<string>();
  const usedLabeled = new Set<string>();
  for (const candidate of candidates(predicted, labeled, overlapThreshold, timingToleranceSeconds)) {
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

  const unmatchedPredicted = predicted.filter((p) => !usedPredicted.has(p.id));
  const unmatchedLabeled = labeled.filter((l) => !usedLabeled.has(l.id));

  const categories = new Set<string>();
  for (const p of predicted) categories.add(p.category);
  for (const l of labeled) categories.add(l.category);

  const classes: Record<string, ClassScore> = {};
  for (const category of categories) {
    const classMatches = matches.filter((m) => m.category === category);
    classes[category] = classScore(
      classMatches.length,
      unmatchedPredicted.filter((p) => p.category === category).length,
      unmatchedLabeled.filter((l) => l.category === category).length,
      classMatches.map((m) => m.startErrorSeconds),
    );
  }

  const cleanTrackIds = new Set(options.cleanTrackIds ?? []);
  const cleanFalsePositives = unmatchedPredicted.filter((p) => p.trackId !== undefined && cleanTrackIds.has(p.trackId)).length;

  return {
    overlapThreshold,
    timingToleranceSeconds,
    classes,
    overall: classScore(matches.length, unmatchedPredicted.length, unmatchedLabeled.length, matches.map((m) => m.startErrorSeconds)),
    matches,
    unmatchedPredictedIds: unmatchedPredicted.map((p) => p.id),
    unmatchedLabeledIds: unmatchedLabeled.map((l) => l.id),
    cleanTracks: {
      count: cleanTrackIds.size,
      falsePositives: cleanFalsePositives,
      perTrack: cleanTrackIds.size === 0 ? null : cleanFalsePositives / cleanTrackIds.size,
    },
  };
}
