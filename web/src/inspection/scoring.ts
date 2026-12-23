// Scores detector output against labeled intervals. Rule (fixed, see README "Scoring detectors"):
// one-to-one matching per category; interval events match at IoU >= 0.5, point events
// (zero-length labels) match when start times are within 0.25 s.

export const SCORING_OVERLAP_THRESHOLD = 0.5;
export const SCORING_TIMING_TOLERANCE_SECONDS = 0.25;

export interface ScoredInterval {
  id: string;
  category: string;
  interval: { startSeconds: number; endSeconds: number };
  trackId?: string;
}

export interface ScoringOptions {
  overlapThreshold?: number;
  timingToleranceSeconds?: number;
  cleanTrackIds?: string[];
}

export interface TimingErrorStats {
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
  timingErrorSeconds: TimingErrorStats;
}

export interface ScoreMatch {
  predictedId: string;
  labeledId: string;
  category: string;
  iou: number;
  startErrorSeconds: number;
  endErrorSeconds: number;
}

export interface ScoringResult {
  overlapThreshold: number;
  timingToleranceSeconds: number;
  classes: Record<string, ClassScore>;
  overall: ClassScore;
  matches: ScoreMatch[];
  unmatchedPredictedIds: string[];
  unmatchedLabeledIds: string[];
  cleanTracks: { count: number; falsePositives: number; perTrack: number | null };
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function iouOf(a: ScoredInterval["interval"], b: ScoredInterval["interval"]): number {
  const inter = Math.max(0, Math.min(a.endSeconds, b.endSeconds) - Math.max(a.startSeconds, b.startSeconds));
  const union = (a.endSeconds - a.startSeconds) + (b.endSeconds - b.startSeconds) - inter;
  return union > 0 ? inter / union : 0;
}

function timingStats(errors: number[]): TimingErrorStats {
  const count = errors.length;
  if (count === 0) return { count, mean: null, median: null, max: null };
  const sorted = [...errors].sort((x, y) => x - y);
  return {
    count,
    mean: errors.reduce((s, v) => s + v, 0) / count,
    median: sorted[Math.floor(count / 2)] ?? null,
    max: sorted[count - 1] ?? null,
  };
}

function classScore(tp: number, fp: number, fn: number, errors: number[]): ClassScore {
  const precision = tp + fp === 0 ? null : tp / (tp + fp);
  const recall = tp + fn === 0 ? null : tp / (tp + fn);
  const f1 =
    precision === null || recall === null || precision + recall === 0
      ? null
      : (2 * precision * recall) / (precision + recall);
  return { tp, fp, fn, precision, recall, f1, timingErrorSeconds: timingStats(errors) };
}

export function scoreDetections(
  predicted: ScoredInterval[],
  labeled: ScoredInterval[],
  options: ScoringOptions = {},
): ScoringResult {
  const overlapThreshold = options.overlapThreshold ?? SCORING_OVERLAP_THRESHOLD;
  const tolerance = options.timingToleranceSeconds ?? SCORING_TIMING_TOLERANCE_SECONDS;
  const cleanSet = new Set(options.cleanTrackIds ?? []);

  interface Candidate { p: ScoredInterval; l: ScoredInterval; score: number; iou: number }
  const candidates: Candidate[] = [];
  for (const p of predicted) {
    for (const l of labeled) {
      if (p.category !== l.category) continue;
      if (p.trackId !== undefined && l.trackId !== undefined && p.trackId !== l.trackId) continue;
      const isPoint = l.interval.endSeconds <= l.interval.startSeconds;
      if (isPoint) {
        const diff = Math.abs(p.interval.startSeconds - l.interval.startSeconds);
        if (diff > tolerance) continue;
        const score = tolerance > 0 ? 1 - diff / tolerance : 1;
        candidates.push({ p, l, score, iou: 0 });
      } else {
        const iou = iouOf(p.interval, l.interval);
        if (iou < overlapThreshold) continue;
        candidates.push({ p, l, score: iou, iou });
      }
    }
  }
  candidates.sort((a, b) => b.score - a.score || cmp(a.p.id, b.p.id) || cmp(a.l.id, b.l.id));

  const usedP = new Set<string>();
  const usedL = new Set<string>();
  const matches: ScoreMatch[] = [];
  for (const c of candidates) {
    if (usedP.has(c.p.id) || usedL.has(c.l.id)) continue;
    usedP.add(c.p.id);
    usedL.add(c.l.id);
    matches.push({
      predictedId: c.p.id,
      labeledId: c.l.id,
      category: c.l.category,
      iou: c.iou,
      startErrorSeconds: Math.abs(c.p.interval.startSeconds - c.l.interval.startSeconds),
      endErrorSeconds: Math.abs(c.p.interval.endSeconds - c.l.interval.endSeconds),
    });
  }

  const unmatchedPredicted = predicted.filter((p) => !usedP.has(p.id));
  const unmatchedLabeled = labeled.filter((l) => !usedL.has(l.id));

  const categories: string[] = [];
  for (const x of [...predicted, ...labeled]) if (!categories.includes(x.category)) categories.push(x.category);

  const classes: Record<string, ClassScore> = {};
  for (const cat of categories) {
    const errs = matches.filter((m) => m.category === cat).map((m) => m.startErrorSeconds);
    classes[cat] = classScore(
      errs.length,
      unmatchedPredicted.filter((p) => p.category === cat).length,
      unmatchedLabeled.filter((l) => l.category === cat).length,
      errs,
    );
  }
  const overall = classScore(
    matches.length,
    unmatchedPredicted.length,
    unmatchedLabeled.length,
    matches.map((m) => m.startErrorSeconds),
  );

  const cleanFp = unmatchedPredicted.filter((p) => p.trackId !== undefined && cleanSet.has(p.trackId)).length;
  return {
    overlapThreshold,
    timingToleranceSeconds: tolerance,
    classes,
    overall,
    matches,
    unmatchedPredictedIds: unmatchedPredicted.map((p) => p.id),
    unmatchedLabeledIds: unmatchedLabeled.map((l) => l.id),
    cleanTracks: {
      count: cleanSet.size,
      falsePositives: cleanFp,
      perTrack: cleanSet.size === 0 ? null : cleanFp / cleanSet.size,
    },
  };
}
