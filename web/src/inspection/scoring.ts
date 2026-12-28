// Scores detector output against labeled intervals. The rule is fixed and documented in the README
// ("Scoring detectors"): one-to-one greedy matching per category.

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

export interface ScoredMatch {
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
  matches: ScoredMatch[];
  unmatchedPredictedIds: string[];
  unmatchedLabeledIds: string[];
  cleanTracks: { count: number; falsePositives: number; perTrack: number | null };
}

interface Candidate {
  p: ScoredInterval;
  l: ScoredInterval;
  score: number;
  iou: number;
}

function iouOf(a: ScoredInterval["interval"], b: ScoredInterval["interval"]): number {
  const inter = Math.max(0, Math.min(a.endSeconds, b.endSeconds) - Math.max(a.startSeconds, b.startSeconds));
  const union = (a.endSeconds - a.startSeconds) + (b.endSeconds - b.startSeconds) - inter;
  return union > 0 ? inter / union : 0;
}

function timing(errors: number[]): TimingError {
  if (errors.length === 0) return { count: 0, mean: null, median: null, max: null };
  const sorted = [...errors].sort((a, b) => a - b);
  return {
    count: sorted.length,
    mean: sorted.reduce((s, v) => s + v, 0) / sorted.length,
    median: sorted[Math.floor(sorted.length / 2)] ?? null,
    max: sorted[sorted.length - 1] ?? null,
  };
}

function classScore(tp: number, fp: number, fn: number, errors: number[]): ClassScore {
  const precision = tp + fp === 0 ? null : tp / (tp + fp);
  const recall = tp + fn === 0 ? null : tp / (tp + fn);
  const f1 = precision === null || recall === null || precision + recall === 0
    ? null
    : (2 * precision * recall) / (precision + recall);
  return { tp, fp, fn, precision, recall, f1, timingErrorSeconds: timing(errors) };
}

export function scoreDetections(
  predicted: ScoredInterval[],
  labeled: ScoredInterval[],
  options: ScoringOptions = {},
): ScoringResult {
  const overlapThreshold = options.overlapThreshold ?? SCORING_OVERLAP_THRESHOLD;
  const tolerance = options.timingToleranceSeconds ?? SCORING_TIMING_TOLERANCE_SECONDS;

  const candidates: Candidate[] = [];
  for (const p of predicted) {
    for (const l of labeled) {
      if (p.category !== l.category) continue;
      if (p.trackId !== undefined && l.trackId !== undefined && p.trackId !== l.trackId) continue;
      if (l.interval.endSeconds > l.interval.startSeconds) {
        const iou = iouOf(p.interval, l.interval);
        if (iou >= overlapThreshold) candidates.push({ p, l, score: iou, iou });
      } else {
        const diff = Math.abs(p.interval.startSeconds - l.interval.startSeconds);
        if (diff <= tolerance) {
          candidates.push({ p, l, score: tolerance > 0 ? 1 - diff / tolerance : 1, iou: 0 });
        }
      }
    }
  }
  candidates.sort((a, b) =>
    b.score - a.score
    || (a.p.id < b.p.id ? -1 : a.p.id > b.p.id ? 1 : 0)
    || (a.l.id < b.l.id ? -1 : a.l.id > b.l.id ? 1 : 0));

  const usedP = new Set<string>();
  const usedL = new Set<string>();
  const matches: ScoredMatch[] = [];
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

  const unmatchedP = predicted.filter((p) => !usedP.has(p.id));
  const unmatchedL = labeled.filter((l) => !usedL.has(l.id));

  const categories = new Set<string>([...predicted, ...labeled].map((x) => x.category));
  const classes: Record<string, ClassScore> = {};
  for (const category of categories) {
    const errs = matches.filter((m) => m.category === category).map((m) => m.startErrorSeconds);
    classes[category] = classScore(
      errs.length,
      unmatchedP.filter((p) => p.category === category).length,
      unmatchedL.filter((l) => l.category === category).length,
      errs,
    );
  }
  const overall = classScore(
    matches.length,
    unmatchedP.length,
    unmatchedL.length,
    matches.map((m) => m.startErrorSeconds),
  );

  const clean = new Set(options.cleanTrackIds ?? []);
  const cleanFp = unmatchedP.filter((p) => p.trackId !== undefined && clean.has(p.trackId)).length;

  return {
    overlapThreshold,
    timingToleranceSeconds: tolerance,
    classes,
    overall,
    matches,
    unmatchedPredictedIds: unmatchedP.map((p) => p.id),
    unmatchedLabeledIds: unmatchedL.map((l) => l.id),
    cleanTracks: { count: clean.size, falsePositives: cleanFp, perTrack: clean.size === 0 ? null : cleanFp / clean.size },
  };
}
