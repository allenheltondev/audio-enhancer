import { describe, expect, it } from "vitest";
import {
  SCORING_OVERLAP_THRESHOLD,
  SCORING_TIMING_TOLERANCE_SECONDS,
  scoreDetections,
  type Detection,
} from "./scoring";

const det = (id: string, category: string, startSeconds: number, endSeconds: number, trackId?: string): Detection => ({
  id,
  category,
  interval: { startSeconds, endSeconds },
  ...(trackId === undefined ? {} : { trackId }),
});

describe("constants", () => {
  it("pins the documented fixed rule", () => {
    expect(SCORING_OVERLAP_THRESHOLD).toBe(0.5);
    expect(SCORING_TIMING_TOLERANCE_SECONDS).toBe(0.25);
  });
});

describe("interval matching", () => {
  it("matches at IoU >= threshold and reports the effective rule", () => {
    // IoU = 0.5/1.5 = 1/3 < 0.5: no match. IoU = 1/1.5 = 2/3 >= 0.5: match.
    const predicted = [det("p1", "noise", 0, 1), det("p2", "noise", 10, 11)];
    const labeled = [det("l1", "noise", 0.5, 1.5), det("l2", "noise", 10, 11.5)];
    const result = scoreDetections(predicted, labeled);
    expect(result.overlapThreshold).toBe(0.5);
    expect(result.timingToleranceSeconds).toBe(0.25);
    expect(result.matches.map((m) => [m.predictedId, m.labeledId])).toEqual([["p2", "l2"]]);
    expect(result.matches[0]!.iou).toBeCloseTo(2 / 3);
    expect(result.unmatchedPredictedIds).toEqual(["p1"]);
    expect(result.unmatchedLabeledIds).toEqual(["l1"]);
  });

  it("accepts an IoU exactly at the threshold", () => {
    // intersection 1, union 2 -> IoU 0.5.
    const result = scoreDetections([det("p", "noise", 0, 1.5)], [det("l", "noise", 0.5, 2)]);
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]!.iou).toBe(0.5);
  });

  it("never matches across categories", () => {
    const result = scoreDetections([det("p", "noise", 0, 1)], [det("l", "silence", 0, 1)]);
    expect(result.matches).toEqual([]);
    expect(Object.keys(result.classes).sort()).toEqual(["noise", "silence"]);
  });

  it("requires equal trackIds when both sides carry one, but allows a one-sided trackId", () => {
    const predicted = [det("p1", "noise", 0, 1, "a"), det("p2", "noise", 0, 1, "b"), det("p3", "noise", 0, 1)];
    const labeled = [det("l1", "noise", 0, 1, "a"), det("l2", "noise", 0, 1)];
    const result = scoreDetections(predicted, labeled);
    const pairs = result.matches.map((m) => [m.predictedId, m.labeledId]);
    expect(pairs).toContainEqual(["p1", "l1"]);
    // p2 (track b) cannot match l1 (track a) or l2 (no track is fine for p2? both carry: p2 has b, l2 none -> allowed).
    expect(pairs).toContainEqual(["p2", "l2"]);
    expect(result.unmatchedPredictedIds).toEqual(["p3"]);
  });

  it("honors an overridden threshold", () => {
    const predicted = [det("p", "noise", 0, 1)];
    const labeled = [det("l", "noise", 0.5, 1.5)]; // IoU 1/3
    expect(scoreDetections(predicted, labeled, { overlapThreshold: 0.3 }).matches).toHaveLength(1);
    const result = scoreDetections(predicted, labeled, { overlapThreshold: 0.3 });
    expect(result.overlapThreshold).toBe(0.3);
  });
});

describe("point events", () => {
  it("matches on start difference within tolerance, keyed on the labeled side", () => {
    const predicted = [det("p1", "click", 1.0, 1.0), det("p2", "click", 5.0, 5.4)];
    const labeled = [det("l1", "click", 1.2, 1.2), det("l2", "click", 5.1, 5.1)];
    const result = scoreDetections(predicted, labeled);
    expect(result.matches.map((m) => [m.predictedId, m.labeledId])).toEqual([
      ["p2", "l2"],
      ["p1", "l1"],
    ]);
    // Point matches report iou 0; the score ordered p2 (|0.1|) ahead of p1 (|0.2|).
    expect(result.matches[0]!.iou).toBe(0);
    expect(result.matches[0]!.startErrorSeconds).toBeCloseTo(0.1);
    expect(result.matches[1]!.startErrorSeconds).toBeCloseTo(0.2);
  });

  it("refuses a point pair beyond the tolerance", () => {
    const result = scoreDetections([det("p", "click", 1.0, 1.0)], [det("l", "click", 1.3, 1.3)]);
    expect(result.matches).toEqual([]);
    expect(result.unmatchedPredictedIds).toEqual(["p"]);
    expect(result.unmatchedLabeledIds).toEqual(["l"]);
  });

  it("accepts a difference exactly at the tolerance", () => {
    const result = scoreDetections([det("p", "click", 1.0, 1.0)], [det("l", "click", 1.25, 1.25)]);
    expect(result.matches).toHaveLength(1);
  });

  it("uses the interval rule when the labeled side is an interval, even for a point prediction", () => {
    // Labeled is an interval, so IoU rules: a zero-length prediction has IoU 0 and cannot match.
    const result = scoreDetections([det("p", "click", 1.0, 1.0)], [det("l", "click", 0.5, 1.5)]);
    expect(result.matches).toEqual([]);
  });

  it("treats a labeled interval with endSeconds <= startSeconds as a point event", () => {
    const result = scoreDetections([det("p", "click", 2.0, 2.0)], [det("l", "click", 2.1, 2.0)]);
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]!.iou).toBe(0);
  });

  it("honors an overridden tolerance", () => {
    const predicted = [det("p", "click", 1.0, 1.0)];
    const labeled = [det("l", "click", 1.4, 1.4)];
    expect(scoreDetections(predicted, labeled).matches).toEqual([]);
    const result = scoreDetections(predicted, labeled, { timingToleranceSeconds: 0.5 });
    expect(result.timingToleranceSeconds).toBe(0.5);
    expect(result.matches).toHaveLength(1);
  });

  it("with a zero tolerance only exact starts match, and no score is ever NaN", () => {
    const exact = scoreDetections([det("p", "click", 1, 1)], [det("l", "click", 1, 1)], { timingToleranceSeconds: 0 });
    expect(exact.matches).toHaveLength(1);
    expect(scoreDetections([det("p", "click", 1, 1)], [det("l", "click", 1.001, 1.001)], { timingToleranceSeconds: 0 }).matches).toEqual([]);
    const walk = (value: unknown): void => {
      if (typeof value === "number") expect(Number.isNaN(value)).toBe(false);
      else if (value !== null && typeof value === "object") Object.values(value).forEach(walk);
    };
    walk(exact);
  });
});

describe("greedy one-to-one matching", () => {
  it("leaves duplicate detections as false positives: one matches, the rest do not", () => {
    const predicted = [det("p1", "noise", 0, 1), det("p2", "noise", 0, 1), det("p3", "noise", 0, 1)];
    const labeled = [det("l1", "noise", 0, 1)];
    const result = scoreDetections(predicted, labeled);
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]).toMatchObject({ predictedId: "p1", labeledId: "l1" });
    expect(result.unmatchedPredictedIds).toEqual(["p2", "p3"]);
    expect(result.classes.noise).toMatchObject({ tp: 1, fp: 2, fn: 0 });
  });

  it("covers at most one label per prediction", () => {
    const predicted = [det("p1", "noise", 0, 1)];
    const labeled = [det("l1", "noise", 0, 1), det("l2", "noise", 0, 1)];
    const result = scoreDetections(predicted, labeled);
    expect(result.matches).toHaveLength(1);
    expect(result.unmatchedLabeledIds).toEqual(["l2"]);
    expect(result.classes.noise).toMatchObject({ tp: 1, fp: 0, fn: 1 });
  });

  it("orders candidates by score descending, then predicted id, then labeled id", () => {
    // All IoU 1: ties break by predicted id, then labeled id.
    const predicted = [det("b", "noise", 0, 1), det("a", "noise", 0, 1)];
    const labeled = [det("y", "noise", 0, 1), det("x", "noise", 0, 1)];
    const result = scoreDetections(predicted, labeled);
    expect(result.matches.map((m) => [m.predictedId, m.labeledId])).toEqual([
      ["a", "x"],
      ["b", "y"],
    ]);
  });

  it("prefers the best-scoring pair even when a worse pair was listed first", () => {
    const predicted = [det("p1", "noise", 0, 2), det("p2", "noise", 0, 1)];
    const labeled = [det("l1", "noise", 0, 1)];
    // p2 has IoU 1 with l1; p1 has IoU 0.5. p2 must win despite p1's lower id.
    const result = scoreDetections(predicted, labeled);
    expect(result.matches.map((m) => m.predictedId)).toEqual(["p2"]);
    expect(result.unmatchedPredictedIds).toEqual(["p1"]);
  });
});

describe("per-class and overall scores", () => {
  it("reports precision, recall and f1 per category and overall", () => {
    const predicted = [det("p1", "noise", 0, 1), det("p2", "noise", 5, 6), det("p3", "silence", 0, 1)];
    const labeled = [det("l1", "noise", 0, 1), det("l2", "noise", 5, 6), det("l3", "silence", 9, 10)];
    const result = scoreDetections(predicted, labeled);
    expect(result.classes.noise).toMatchObject({ tp: 2, fp: 0, fn: 0, precision: 1, recall: 1, f1: 1 });
    expect(result.classes.silence).toMatchObject({ tp: 0, fp: 1, fn: 1, precision: 0, recall: 0, f1: null });
    expect(result.overall).toMatchObject({ tp: 2, fp: 1, fn: 1, precision: 2 / 3, recall: 2 / 3 });
    expect(result.overall.f1).toBeCloseTo(2 / 3);
  });

  it("uses null, never NaN or 0 by fiat, when a denominator is empty", () => {
    const result = scoreDetections([], []);
    expect(result.classes).toEqual({});
    expect(result.overall).toEqual({
      tp: 0,
      fp: 0,
      fn: 0,
      precision: null,
      recall: null,
      f1: null,
      timingErrorSeconds: { count: 0, mean: null, median: null, max: null },
    });
    expect(result.matches).toEqual([]);
    expect(result.unmatchedPredictedIds).toEqual([]);
    expect(result.unmatchedLabeledIds).toEqual([]);

    // A category with only labels: recall 0, precision null (no predictions at all).
    const labelsOnly = scoreDetections([], [det("l", "noise", 0, 1)]);
    expect(labelsOnly.classes.noise).toMatchObject({ tp: 0, fp: 0, fn: 1, precision: null, recall: 0, f1: null });

    // A category with only predictions: precision 0, recall null.
    const predictionsOnly = scoreDetections([det("p", "noise", 0, 1)], []);
    expect(predictionsOnly.classes.noise).toMatchObject({ tp: 0, fp: 1, fn: 0, precision: 0, recall: null, f1: null });
  });

  it("has one class entry per category in the union, including empty classes", () => {
    const result = scoreDetections([det("p", "a", 0, 1)], [det("l", "b", 0, 1)]);
    expect(Object.keys(result.classes).sort()).toEqual(["a", "b"]);
    expect(result.classes.a).toMatchObject({ tp: 0, fp: 1, fn: 0 });
    expect(result.classes.b).toMatchObject({ tp: 0, fp: 0, fn: 1 });
  });
});

describe("timing error", () => {
  it("aggregates absolute start errors: count, mean, upper median, max", () => {
    // Three matches with start errors 0.1, 0.2, 0.3 (sorted: median index floor(3/2)=1 -> 0.2).
    const predicted = [det("p1", "click", 1.1, 1.1), det("p2", "click", 2.2, 2.2), det("p3", "click", 3.3, 3.3)];
    const labeled = [det("l1", "click", 1.0, 1.0), det("l2", "click", 2.0, 2.0), det("l3", "click", 3.0, 3.0)];
    const result = scoreDetections(predicted, labeled, { timingToleranceSeconds: 0.5 });
    expect(result.classes.click!.timingErrorSeconds.count).toBe(3);
    expect(result.classes.click!.timingErrorSeconds.mean).toBeCloseTo(0.2);
    expect(result.classes.click!.timingErrorSeconds.median).toBeCloseTo(0.2);
    expect(result.classes.click!.timingErrorSeconds.max).toBeCloseTo(0.3);
    expect(result.overall.timingErrorSeconds.count).toBe(3);
  });

  it("uses the upper median for an even count", () => {
    // Start errors 0.1 and 0.3: sorted [0.1, 0.3], index floor(2/2)=1 -> 0.3.
    const predicted = [det("p1", "click", 1.1, 1.1), det("p2", "click", 2.3, 2.3)];
    const labeled = [det("l1", "click", 1.0, 1.0), det("l2", "click", 2.0, 2.0)];
    const result = scoreDetections(predicted, labeled, { timingToleranceSeconds: 0.5 });
    expect(result.classes.click!.timingErrorSeconds.median).toBeCloseTo(0.3);
    expect(result.classes.click!.timingErrorSeconds.mean).toBeCloseTo(0.2);
    expect(result.classes.click!.timingErrorSeconds.max).toBeCloseTo(0.3);
  });

  it("reports absolute, never signed, start and end errors per match", () => {
    // Early and late predictions of the same magnitude have the same error.
    const early = scoreDetections([det("p", "noise", 0, 1)], [det("l", "noise", 0.25, 1.25)]);
    const late = scoreDetections([det("p", "noise", 0.5, 1.5)], [det("l", "noise", 0.25, 1.25)]);
    expect(early.matches[0]!.startErrorSeconds).toBeCloseTo(0.25);
    expect(late.matches[0]!.startErrorSeconds).toBeCloseTo(0.25);
    expect(early.matches[0]!.endErrorSeconds).toBeCloseTo(0.25);
    expect(late.matches[0]!.endErrorSeconds).toBeCloseTo(0.25);
  });

  it("aggregates start error only, not end error", () => {
    // Start error 0, end error 0.4: the aggregate must see 0.
    const result = scoreDetections([det("p", "noise", 0, 1.4)], [det("l", "noise", 0, 1)]);
    expect(result.matches[0]!.startErrorSeconds).toBe(0);
    expect(result.matches[0]!.endErrorSeconds).toBeCloseTo(0.4);
    expect(result.classes.noise!.timingErrorSeconds).toEqual({ count: 1, mean: 0, median: 0, max: 0 });
  });

  it("reports null mean/median/max when a class has no matches", () => {
    const result = scoreDetections([det("p", "noise", 0, 1)], [det("l", "noise", 5, 6)]);
    expect(result.classes.noise!.timingErrorSeconds).toEqual({ count: 0, mean: null, median: null, max: null });
  });
});

describe("clean tracks", () => {
  it("counts unmatched predictions on clean tracks, and only those", () => {
    const predicted = [
      det("p1", "noise", 0, 1, "clean-a"), // matches l1 -> not a false positive
      det("p2", "noise", 5, 6, "clean-a"), // unmatched, clean -> counts
      det("p3", "noise", 9, 10, "clean-b"), // unmatched, clean -> counts
      det("p4", "noise", 12, 13, "other"), // unmatched, not clean -> never counts
      det("p5", "noise", 15, 16), // unmatched, no trackId -> never counts
    ];
    const labeled = [det("l1", "noise", 0, 1, "clean-a")];
    const result = scoreDetections(predicted, labeled, { cleanTrackIds: ["clean-a", "clean-b"] });
    expect(result.cleanTracks).toEqual({ count: 2, falsePositives: 2, perTrack: 1 });
  });

  it("dedupes clean track ids and reports null perTrack with no clean tracks", () => {
    const predicted = [det("p", "noise", 0, 1, "t")];
    const withDupes = scoreDetections(predicted, [], { cleanTrackIds: ["t", "t"] });
    expect(withDupes.cleanTracks).toEqual({ count: 1, falsePositives: 1, perTrack: 1 });
    const none = scoreDetections(predicted, []);
    expect(none.cleanTracks).toEqual({ count: 0, falsePositives: 0, perTrack: null });
  });
});

describe("machine-readable output", () => {
  it("has exactly the contracted keys at every level", () => {
    const result = scoreDetections([det("p1", "noise", 0, 1)], [det("l1", "noise", 0, 1)], { cleanTrackIds: ["t"] });
    expect(Object.keys(result).sort()).toEqual(
      ["overlapThreshold", "timingToleranceSeconds", "classes", "overall", "matches", "unmatchedPredictedIds", "unmatchedLabeledIds", "cleanTracks"].sort(),
    );
    expect(Object.keys(result.cleanTracks).sort()).toEqual(["count", "falsePositives", "perTrack"].sort());
    expect(Object.keys(result.overall).sort()).toEqual(["tp", "fp", "fn", "precision", "recall", "f1", "timingErrorSeconds"].sort());
    expect(Object.keys(result.overall.timingErrorSeconds).sort()).toEqual(["count", "mean", "median", "max"].sort());
    expect(Object.keys(result.matches[0]!).sort()).toEqual(
      ["predictedId", "labeledId", "category", "iou", "startErrorSeconds", "endErrorSeconds"].sort(),
    );
  });

  it("round-trips through JSON with no undefined or NaN values", () => {
    const result = scoreDetections(
      [det("p1", "noise", 0, 1), det("p2", "click", 2, 2)],
      [det("l1", "noise", 0, 1)],
      { cleanTrackIds: ["t"] },
    );
    const roundTripped = JSON.parse(JSON.stringify(result));
    expect(roundTripped).toEqual(result);
    const walk = (value: unknown): void => {
      if (typeof value === "number") expect(Number.isNaN(value)).toBe(false);
      else if (value !== null && typeof value === "object") Object.values(value).forEach(walk);
    };
    walk(result);
  });
});
