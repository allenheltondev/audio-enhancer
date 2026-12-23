import { describe, expect, it } from "vitest";
import {
  SCORING_OVERLAP_THRESHOLD,
  SCORING_TIMING_TOLERANCE_SECONDS,
  scoreDetections,
  type ScoredEvent,
} from "./scoring";

const event = (id: string, category: string, startSeconds: number, endSeconds: number, trackId?: string): ScoredEvent => ({
  id,
  category,
  interval: { startSeconds, endSeconds },
  ...(trackId !== undefined ? { trackId } : {}),
});

describe("constants", () => {
  it("pins the documented fixed rule", () => {
    expect(SCORING_OVERLAP_THRESHOLD).toBe(0.5);
    expect(SCORING_TIMING_TOLERANCE_SECONDS).toBe(0.25);
  });
});

describe("empty inputs", () => {
  it("returns empty classes and null rates, never NaN", () => {
    const result = scoreDetections([], []);
    expect(result.classes).toEqual({});
    expect(result.matches).toEqual([]);
    expect(result.unmatchedPredictedIds).toEqual([]);
    expect(result.unmatchedLabeledIds).toEqual([]);
    expect(result.overall.tp).toBe(0);
    expect(result.overall.fp).toBe(0);
    expect(result.overall.fn).toBe(0);
    expect(result.overall.precision).toBeNull();
    expect(result.overall.recall).toBeNull();
    expect(result.overall.f1).toBeNull();
    expect(result.overall.timingErrorSeconds).toEqual({ count: 0, mean: null, median: null, max: null });
    expect(result.cleanTracks).toEqual({ count: 0, falsePositives: 0, perTrack: null });
  });

  it("reports the effective threshold and tolerance back", () => {
    const defaults = scoreDetections([], []);
    expect(defaults.overlapThreshold).toBe(0.5);
    expect(defaults.timingToleranceSeconds).toBe(0.25);
    const custom = scoreDetections([], [], { overlapThreshold: 0.3, timingToleranceSeconds: 0.1 });
    expect(custom.overlapThreshold).toBe(0.3);
    expect(custom.timingToleranceSeconds).toBe(0.1);
  });
});

describe("interval matching", () => {
  it("matches at IoU >= threshold and reports the IoU", () => {
    const predicted = [event("p1", "gap", 0, 10)];
    const labeled = [event("l1", "gap", 0, 10)];
    const result = scoreDetections(predicted, labeled);
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]).toEqual({
      predictedId: "p1",
      labeledId: "l1",
      category: "gap",
      iou: 1,
      startErrorSeconds: 0,
      endErrorSeconds: 0,
    });
    expect(result.classes.gap).toMatchObject({ tp: 1, fp: 0, fn: 0, precision: 1, recall: 1, f1: 1 });
  });

  it("refuses a pair below the IoU threshold", () => {
    // IoU = 4 / 16 = 0.25 < 0.5
    const result = scoreDetections([event("p1", "gap", 0, 4)], [event("l1", "gap", 0, 16)]);
    expect(result.matches).toEqual([]);
    expect(result.unmatchedPredictedIds).toEqual(["p1"]);
    expect(result.unmatchedLabeledIds).toEqual(["l1"]);
    expect(result.classes.gap).toMatchObject({ tp: 0, fp: 1, fn: 1, precision: 0, recall: 0 });
  });

  it("accepts a pair exactly at the threshold", () => {
    // IoU = 5 / 10 = 0.5
    const result = scoreDetections([event("p1", "gap", 0, 5)], [event("l1", "gap", 0, 10)]);
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]!.iou).toBe(0.5);
  });

  it("honours a custom overlap threshold", () => {
    const predicted = [event("p1", "gap", 0, 4)];
    const labeled = [event("l1", "gap", 0, 16)];
    expect(scoreDetections(predicted, labeled, { overlapThreshold: 0.2 }).matches).toHaveLength(1);
    expect(scoreDetections(predicted, labeled, { overlapThreshold: 0.3 }).matches).toHaveLength(0);
  });

  it("never matches across categories", () => {
    const result = scoreDetections([event("p1", "gap", 0, 10)], [event("l1", "noise", 0, 10)]);
    expect(result.matches).toEqual([]);
    expect(Object.keys(result.classes).sort()).toEqual(["gap", "noise"]);
    expect(result.classes.gap).toMatchObject({ tp: 0, fp: 1, fn: 0 });
    expect(result.classes.noise).toMatchObject({ tp: 0, fp: 0, fn: 1 });
  });

  it("requires equal trackIds when both sides carry one, but allows a one-sided trackId", () => {
    const labeled = [event("l1", "gap", 0, 10, "track-a")];
    expect(scoreDetections([event("p1", "gap", 0, 10, "track-b")], labeled).matches).toEqual([]);
    expect(scoreDetections([event("p1", "gap", 0, 10, "track-a")], labeled).matches).toHaveLength(1);
    expect(scoreDetections([event("p1", "gap", 0, 10)], labeled).matches).toHaveLength(1);
    expect(scoreDetections([event("p1", "gap", 0, 10, "track-a")], [event("l1", "gap", 0, 10)]).matches).toHaveLength(1);
  });
});

describe("point events", () => {
  it("matches within the timing tolerance, keyed on the labeled side", () => {
    // Labeled is zero-length: a point event. Predicted may be an interval.
    const result = scoreDetections([event("p1", "click", 1.1, 1.5)], [event("l1", "click", 1.0, 1.0)]);
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]!.iou).toBe(0);
    expect(result.matches[0]!.startErrorSeconds).toBeCloseTo(0.1);
  });

  it("refuses a point pair beyond the tolerance", () => {
    const result = scoreDetections([event("p1", "click", 1.3, 1.5)], [event("l1", "click", 1.0, 1.0)]);
    expect(result.matches).toEqual([]);
  });

  it("accepts a point pair exactly at the tolerance", () => {
    const result = scoreDetections([event("p1", "click", 1.25, 1.5)], [event("l1", "click", 1.0, 1.0)]);
    expect(result.matches).toHaveLength(1);
  });

  it("treats a labeled interval with endSeconds < startSeconds as a point event too", () => {
    const result = scoreDetections([event("p1", "click", 1.1, 1.2)], [event("l1", "click", 1.0, 0.9)]);
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]!.iou).toBe(0);
  });

  it("honours a custom timing tolerance", () => {
    const predicted = [event("p1", "click", 1.2, 1.3)];
    const labeled = [event("l1", "click", 1.0, 1.0)];
    expect(scoreDetections(predicted, labeled, { timingToleranceSeconds: 0.1 }).matches).toEqual([]);
    expect(scoreDetections(predicted, labeled, { timingToleranceSeconds: 0.3 }).matches).toHaveLength(1);
  });

  it("handles a zero tolerance without NaN: only exact matches qualify", () => {
    const exact = scoreDetections([event("p1", "click", 1.0, 1.2)], [event("l1", "click", 1.0, 1.0)], { timingToleranceSeconds: 0 });
    expect(exact.matches).toHaveLength(1);
    expect(exact.matches[0]!.startErrorSeconds).toBe(0);
    const off = scoreDetections([event("p1", "click", 1.1, 1.2)], [event("l1", "click", 1.0, 1.0)], { timingToleranceSeconds: 0 });
    expect(off.matches).toEqual([]);
    // No NaN anywhere in the output.
    expect(JSON.stringify(exact)).not.toContain("null,null");
    expect(Number.isNaN(exact.overall.precision)).toBe(false);
  });
});

describe("greedy one-to-one matching", () => {
  it("marks duplicate detections as false positives: one matches, the rest do not", () => {
    const predicted = [event("p1", "gap", 0, 10), event("p2", "gap", 0, 10), event("p3", "gap", 0, 10)];
    const labeled = [event("l1", "gap", 0, 10)];
    const result = scoreDetections(predicted, labeled);
    expect(result.matches).toHaveLength(1);
    expect(result.unmatchedPredictedIds).toEqual(["p2", "p3"]);
    expect(result.classes.gap).toMatchObject({ tp: 1, fp: 2, fn: 0 });
  });

  it("lets one prediction cover at most one label", () => {
    const predicted = [event("p1", "gap", 0, 10)];
    const labeled = [event("l1", "gap", 0, 10), event("l2", "gap", 0, 10)];
    const result = scoreDetections(predicted, labeled);
    expect(result.matches).toHaveLength(1);
    expect(result.unmatchedLabeledIds).toEqual(["l2"]);
    expect(result.classes.gap).toMatchObject({ tp: 1, fp: 0, fn: 1 });
  });

  it("prefers the best-scoring pair first", () => {
    // p1 overlaps l1 perfectly (IoU 1) and l2 partly; the perfect pair must win.
    const predicted = [event("p1", "gap", 0, 10)];
    const labeled = [event("l1", "gap", 0, 10), event("l2", "gap", 20, 30)];
    const result = scoreDetections(predicted, labeled);
    expect(result.matches[0]!.labeledId).toBe("l1");
  });

  it("breaks score ties by predictedId then labeledId, ascending", () => {
    const predicted = [event("b", "gap", 0, 10), event("a", "gap", 0, 10)];
    const labeled = [event("y", "gap", 0, 10), event("x", "gap", 0, 10)];
    const result = scoreDetections(predicted, labeled);
    // All scores are 1, so acceptance order is a/x, a/y, b/x, b/y -> a-x and b-y match.
    expect(result.matches.map((m) => [m.predictedId, m.labeledId])).toEqual([["a", "x"], ["b", "y"]]);
  });

  it("keeps matches in greedy acceptance order and unmatched ids in input order", () => {
    const predicted = [event("p2", "gap", 50, 60), event("p1", "gap", 0, 10), event("p3", "gap", 100, 110)];
    const labeled = [event("l1", "gap", 0, 10), event("l2", "gap", 50, 60)];
    const result = scoreDetections(predicted, labeled);
    expect(result.matches.map((m) => m.predictedId)).toEqual(["p1", "p2"]);
    expect(result.unmatchedPredictedIds).toEqual(["p3"]);
    expect(result.unmatchedLabeledIds).toEqual([]);
  });
});

describe("timing error", () => {
  it("aggregates the matches' absolute start errors: count, mean, upper median, max", () => {
    const predicted = [
      event("p1", "gap", 0.1, 10),
      event("p2", "gap", 20.2, 30),
      event("p3", "gap", 40.3, 50),
      event("p4", "gap", 60.4, 70),
    ];
    const labeled = [
      event("l1", "gap", 0, 10),
      event("l2", "gap", 20, 30),
      event("l3", "gap", 40, 50),
      event("l4", "gap", 60, 70),
    ];
    const result = scoreDetections(predicted, labeled);
    const timing = result.classes.gap!.timingErrorSeconds;
    expect(timing.count).toBe(4);
    expect(timing.mean).toBeCloseTo((0.1 + 0.2 + 0.3 + 0.4) / 4);
    // Ascending: 0.1, 0.2, 0.3, 0.4; upper median is index floor(4/2) = 2 -> 0.3
    expect(timing.median).toBeCloseTo(0.3);
    expect(timing.max).toBeCloseTo(0.4);
  });

  it("uses absolute differences: an early and a late prediction of the same magnitude score the same", () => {
    const early = scoreDetections([event("p1", "gap", 0, 9.9)], [event("l1", "gap", 0.1, 10)]);
    const late = scoreDetections([event("p1", "gap", 0.2, 10.1)], [event("l1", "gap", 0.1, 10)]);
    expect(early.matches[0]!.startErrorSeconds).toBeCloseTo(0.1);
    expect(late.matches[0]!.startErrorSeconds).toBeCloseTo(0.1);
    expect(early.matches[0]!.endErrorSeconds).toBeCloseTo(0.1);
    expect(late.matches[0]!.endErrorSeconds).toBeCloseTo(0.1);
  });

  it("reports null mean/median/max when a class has no matches", () => {
    const result = scoreDetections([event("p1", "gap", 0, 1)], [event("l1", "gap", 50, 60)]);
    expect(result.classes.gap!.timingErrorSeconds).toEqual({ count: 0, mean: null, median: null, max: null });
  });

  it("aggregates all matches for overall", () => {
    const predicted = [event("p1", "gap", 0.1, 10), event("p2", "noise", 20.5, 30)];
    const labeled = [event("l1", "gap", 0, 10), event("l2", "noise", 20, 30)];
    const result = scoreDetections(predicted, labeled);
    expect(result.overall.timingErrorSeconds.count).toBe(2);
    expect(result.overall.timingErrorSeconds.mean).toBeCloseTo(0.3);
    expect(result.overall.timingErrorSeconds.max).toBeCloseTo(0.5);
  });
});

describe("rates", () => {
  it("are null, never NaN or 0-by-fiat, when undefined", () => {
    // Only predictions: recall is undefined (tp+fn = 0).
    const onlyPredicted = scoreDetections([event("p1", "gap", 0, 1)], []);
    expect(onlyPredicted.classes.gap!.precision).toBe(0);
    expect(onlyPredicted.classes.gap!.recall).toBeNull();
    expect(onlyPredicted.classes.gap!.f1).toBeNull();
    // Only labels: precision is undefined (tp+fp = 0).
    const onlyLabeled = scoreDetections([], [event("l1", "gap", 0, 1)]);
    expect(onlyLabeled.classes.gap!.precision).toBeNull();
    expect(onlyLabeled.classes.gap!.recall).toBe(0);
    expect(onlyLabeled.classes.gap!.f1).toBeNull();
  });

  it("computes f1 from precision and recall", () => {
    const predicted = [event("p1", "gap", 0, 10), event("p2", "gap", 50, 60)];
    const labeled = [event("l1", "gap", 0, 10), event("l2", "gap", 20, 30)];
    const result = scoreDetections(predicted, labeled);
    // tp=1, fp=1, fn=1 -> precision 0.5, recall 0.5, f1 0.5
    expect(result.classes.gap!.precision).toBe(0.5);
    expect(result.classes.gap!.recall).toBe(0.5);
    expect(result.classes.gap!.f1).toBe(0.5);
  });
});

describe("clean tracks", () => {
  it("counts unmatched predictions on clean tracks as false positives", () => {
    const predicted = [
      event("p1", "gap", 0, 10, "clean-a"),
      event("p2", "gap", 50, 60, "clean-a"),
      event("p3", "gap", 100, 110, "clean-b"),
      event("p4", "gap", 200, 210, "noisy"),
      event("p5", "gap", 300, 310),
    ];
    const labeled = [event("l1", "gap", 0, 10, "clean-a")];
    const result = scoreDetections(predicted, labeled, { cleanTrackIds: ["clean-a", "clean-b"] });
    // p1 matches; p2 and p3 are unmatched on clean tracks; p4 is on a noisy track; p5 has no trackId.
    expect(result.cleanTracks).toEqual({ count: 2, falsePositives: 2, perTrack: 1 });
  });

  it("never counts matched predictions or predictions without a trackId", () => {
    const predicted = [event("p1", "gap", 0, 10, "clean-a"), event("p2", "gap", 50, 60)];
    const labeled = [event("l1", "gap", 0, 10, "clean-a")];
    const result = scoreDetections(predicted, labeled, { cleanTrackIds: ["clean-a"] });
    expect(result.cleanTracks.falsePositives).toBe(0);
    expect(result.cleanTracks.perTrack).toBe(0);
  });

  it("counts distinct cleanTrackIds and reports perTrack null when there are none", () => {
    const result = scoreDetections([], [], { cleanTrackIds: ["a", "a", "b"] });
    expect(result.cleanTracks.count).toBe(2);
    expect(result.cleanTracks.perTrack).toBe(0);
    expect(scoreDetections([], []).cleanTracks.perTrack).toBeNull();
  });
});

describe("classes", () => {
  it("has one entry per category in the union of both sides", () => {
    const result = scoreDetections(
      [event("p1", "gap", 0, 10), event("p2", "noise", 0, 10)],
      [event("l1", "gap", 0, 10), event("l2", "click", 5, 5)],
    );
    expect(Object.keys(result.classes).sort()).toEqual(["click", "gap", "noise"]);
    expect(result.classes.click).toMatchObject({ tp: 0, fp: 0, fn: 1 });
    expect(result.classes.noise).toMatchObject({ tp: 0, fp: 1, fn: 0 });
  });

  it("aggregates overall across categories", () => {
    const result = scoreDetections(
      [event("p1", "gap", 0, 10), event("p2", "noise", 50, 60)],
      [event("l1", "gap", 0, 10), event("l2", "noise", 20, 30)],
    );
    expect(result.overall.tp).toBe(1);
    expect(result.overall.fp).toBe(1);
    expect(result.overall.fn).toBe(1);
  });
});

describe("machine-readable output", () => {
  it("round-trips through JSON", () => {
    const result = scoreDetections(
      [event("p1", "gap", 0, 10, "t1")],
      [event("l1", "gap", 0, 10, "t1")],
      { cleanTrackIds: ["t1"] },
    );
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });
});
