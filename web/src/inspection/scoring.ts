// Detector scoring: match predicted intervals against labeled ones, one-to-one per category,
// and report precision, recall, false positives on clean tracks and timing error per class.
// Pure logic, no React, no DOM. Unit tested in scoring.test.ts.
//
// Verify: cd web && npx vitest run src/inspection/scoring.test.ts
// (or the whole web gate: cd web && npm run verify)
//
// The matching rule is fixed and documented here so a score is reproducible:
// - A pair is a candidate only when the categories are equal and, when both sides carry a
//   trackId, the trackIds are equal (a pair where only one side carries a trackId may match).
// - Interval events (the labeled interval has endSeconds > startSeconds) match at
//   IoU >= SCORING_OVERLAP_THRESHOLD, IoU = intersection / union of the two intervals in seconds.
// - Point events (the labeled interval is zero-length, endSeconds <= startSeconds) match at
//   |predicted start - labeled start| <= SCORING_TIMING_TOLERANCE_SECONDS. The point rule is
//   keyed on the labeled side only.
// - Candidates are ordered by score descending (IoU for interval pairs, 1 - |start difference|
//   / tolerance for point pairs), then predictedId ascending, then labeledId ascending, and
//   accepted greedily in that order; each prediction and each label is used at most once.
//   Duplicate detections: one matches, the rest are false positives.

/** The fixed IoU threshold for an interval pair to match. */
export const SCORING_OVERLAP_THRESHOLD = 0.5;

/** The fixed tolerance in seconds for a point event to match. */
export const SCORING_TIMING_TOLERANCE_SECONDS = 0.25;

/** One predicted or labeled detection. Ids are assumed unique within each side. */
export interface ScoredEvent {
  id: string;
  category: string;
  interval: { startSeconds: number; endSeconds: number };
  trackId?: string;
}

export interface ScoringOptions {
  overlapThreshold?: number;
  timingToleranceSeconds?: number;
  /** Tracks expected to be clean: unmatched predictions on them count as false positives. */
  cleanTrackIds?: string[];
}

export interface TimingError {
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
  timingErrorSeconds: TimingError;
}

export interface Match {
  predictedId: string;
  labeledId: string;
  category: string;
  iou: number;
  startErrorSeconds: number;
  endErrorSeconds: number;
}

export interface ScoreResult {
  overlapThreshold: number;
  timingToleranceSeconds: number;
  classes: Record<string, ClassScore>;
  overall: ClassScore;
  matches: Match[];
  unmatchedPredictedIds: string[];
  unmatchedLabeledIds: string[];
  cleanTracks: { count: number; falsePositives: number; perTrack: number | null };
}

interface Candidate {
  predicted: ScoredEvent;
  labeled: ScoredEvent;
  score: number;
  iou: number;
}

function iou(a: { startSeconds: number; endSeconds: number }, b: { startSeconds: number; endSeconds: number }): number {
  const intersection = Math.max(0, Math.min(a.endSeconds, b.endSeconds) - Math.max(a.startSeconds, b.startSeconds));
  const union = Math.max(a.endSeconds, b.endSeconds) - Math.min(a.startSeconds, b.startSeconds);
  return union > 0 ? intersection / union : 0;
}

/** precision, recall and f1, each null rather than NaN or 0-by-fiat when undefined. */
function rates(tp: number, fp: number, fn: number): { precision: number | null; recall: number | null; f1: number | null } {
  const precision = tp + fp === 0 ? null : tp / (tp + fp);
  const recall = tp + fn === 0 ? null : tp / (tp + fn);
  const f1 = precision === null || recall === null || precision + recall === 0
    ? null
    : (2 * precision * recall) / (precision + recall);
  return { precision, recall, f1 };
}

/** count, mean, median (upper median for even counts) and max of the matches' start errors. */
function timingError(errors: number[]): TimingError {
  if (errors.length === 0) return { count: 0, mean: null, median: null, max: null };
  const sorted = [...errors].sort((a, b) => a - b);
  const mean = errors.reduce((sum, e) => sum + e, 0) / errors.length;
  return {
    count: errors.length,
    mean,
    median: sorted[Math.floor(errors.length / 2)]!,
    max: sorted[sorted.length - 1]!,
  };
}

function classScore(tp: number, fp: number, fn: number, errors: number[]): ClassScore {
  return { tp, fp, fn, ...rates(tp, fp, fn), timingErrorSeconds: timingError(errors) };
}

/**
 * Scores predicted detections against labeled ones. Matching is one-to-one per category,
 * greedy best-first, under the fixed rule documented at the top of this file; the effective
 * threshold and tolerance are reported back in the result.
 */
export function scoreDetections(
  predicted: readonly ScoredEvent[],
  labeled: readonly ScoredEvent[],
  options: ScoringOptions = {},
): ScoreResult {
  const overlapThreshold = options.overlapThreshold ?? SCORING_OVERLAP_THRESHOLD;
  const timingToleranceSeconds = options.timingToleranceSeconds ?? SCORING_TIMING_TOLERANCE_SECONDS;

  // All candidate pairs, then greedy acceptance in the pinned order.
  const candidates: Candidate[] = [];
  for (const p of predicted) {
    for (const l of labeled) {
      if (p.category !== l.category) continue;
      if (p.trackId !== undefined && l.trackId !== undefined && p.trackId !== l.trackId) continue;
      const pointEvent = l.interval.endSeconds <= l.interval.startSeconds;
      if (pointEvent) {
        const difference = Math.abs(p.interval.startSeconds - l.interval.startSeconds);
        if (difference > timingToleranceSeconds) continue;
        // A zero tolerance only admits exact matches; guard the score against 0/0.
        const score = timingToleranceSeconds === 0 ? 1 : 1 - difference / timingToleranceSeconds;
        candidates.push({ predicted: p, labeled: l, score, iou: 0 });
      } else {
        const overlap = iou(p.interval, l.interval);
        if (overlap < overlapThreshold) continue;
        candidates.push({ predicted: p, labeled: l, score: overlap, iou: overlap });
      }
    }
  }
  candidates.sort((a, b) =>
    b.score - a.score
    || (a.predicted.id < b.predicted.id ? -1 : a.predicted.id > b.predicted.id ? 1 : 0)
    || (a.labeled.id < b.labeled.id ? -1 : a.labeled.id > b.labeled.id ? 1 : 0));

  const usedPredicted = new Set<string>();
  const usedLabeled = new Set<string>();
  const matches: Match[] = [];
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

  // Per-class and overall counts. A class exists for every category on either side.
  const categories = new Set([...predicted.map((p) => p.category), ...labeled.map((l) => l.category)]);
  const classes: Record<string, ClassScore> = {};
  const overallErrors: number[] = [];
  let overallTp = 0;
  let overallFp = 0;
  let overallFn = 0;
  for (const category of categories) {
    const tp = matches.filter((m) => m.category === category).length;
    const fp = predicted.filter((p) => p.category === category && !usedPredicted.has(p.id)).length;
    const fn = labeled.filter((l) => l.category === category && !usedLabeled.has(l.id)).length;
    const errors = matches.filter((m) => m.category === category).map((m) => m.startErrorSeconds);
    classes[category] = classScore(tp, fp, fn, errors);
    overallTp += tp;
    overallFp += fp;
    overallFn += fn;
    overallErrors.push(...errors);
  }

  const cleanTrackIds = new Set(options.cleanTrackIds ?? []);
  const falsePositives = predicted.filter((p) => !usedPredicted.has(p.id) && p.trackId !== undefined && cleanTrackIds.has(p.trackId)).length;

  return {
    overlapThreshold,
    timingToleranceSeconds,
    classes,
    overall: classScore(overallTp, overallFp, overallFn, overallErrors),
    matches,
    unmatchedPredictedIds,
    unmatchedLabeledIds,
    cleanTracks: {
      count: cleanTrackIds.size,
      falsePositives,
      perTrack: cleanTrackIds.size === 0 ? null : falsePositives / cleanTrackIds.size,
    },
  };
}
