import { describe, expect, it } from "vitest";
import { scoreDetections, SCORING_OVERLAP_THRESHOLD, SCORING_TIMING_TOLERANCE_SECONDS, type ScoredInterval } from "./scoring";

const iv = (id: string, category: string, s: number, e: number, trackId?: string): ScoredInterval =>
  ({ id, category, interval: { startSeconds: s, endSeconds: e }, ...(trackId ? { trackId } : {}) });

describe("scoreDetections", () => {
  it("uses the documented constants", () => {
    const r = scoreDetections([], []);
    expect(SCORING_OVERLAP_THRESHOLD).toBe(0.5);
    expect(SCORING_TIMING_TOLERANCE_SECONDS).toBe(0.25);
    expect(r.overlapThreshold).toBe(0.5);
    expect(r.timingToleranceSeconds).toBe(0.25);
    expect(r.classes).toEqual({});
    expect(r.overall.precision).toBeNull();
    expect(r.overall.f1).toBeNull();
    expect(r.cleanTracks).toEqual({ count: 0, falsePositives: 0, perTrack: null });
  });

  it("matches intervals at the IoU threshold and reports absolute timing error", () => {
    const r = scoreDetections([iv("p1", "gap", 1, 3), iv("p2", "gap", 10, 11)], [iv("l1", "gap", 2, 4), iv("l2", "gap", 20, 21)]);
    // IoU = 1/3 < 0.5: no match
    expect(r.matches).toEqual([]);
    const r2 = scoreDetections([iv("p", "gap", 0.5, 2)], [iv("l", "gap", 1, 2.5)]);
    expect(r2.matches[0]).toMatchObject({ iou: 0.5, startErrorSeconds: 0.5, endErrorSeconds: 0.5 });
    expect(r2.classes.gap?.timingErrorSeconds).toEqual({ count: 1, mean: 0.5, median: 0.5, max: 0.5 });
  });

  it("matches point events within tolerance and reports iou 0", () => {
    const r = scoreDetections([iv("p", "click", 5.25, 5.3)], [iv("l", "click", 5, 5)]);
    expect(r.matches[0]).toMatchObject({ predictedId: "p", labeledId: "l", iou: 0, startErrorSeconds: 0.25 });
    expect(r.matches[0]?.endErrorSeconds).toBeCloseTo(0.3);
    expect(scoreDetections([iv("p", "click", 5.3, 5.3)], [iv("l", "click", 5, 5)]).matches).toEqual([]);
  });

  it("counts duplicate detections as false positives", () => {
    const r = scoreDetections([iv("a", "gap", 0, 1), iv("b", "gap", 0, 1)], [iv("l", "gap", 0, 1)]);
    expect(r.matches.map((m) => m.predictedId)).toEqual(["a"]);
    expect(r.unmatchedPredictedIds).toEqual(["b"]);
    expect(r.classes.gap).toMatchObject({ tp: 1, fp: 1, fn: 0, precision: 0.5, recall: 1 });
  });

  it("handles empty classes without NaN", () => {
    const r = scoreDetections([iv("p", "gap", 0, 1)], [iv("l", "click", 0, 0)]);
    expect(r.classes.gap).toMatchObject({ tp: 0, fp: 1, fn: 0, precision: 0, recall: null, f1: null });
    expect(r.classes.click).toMatchObject({ tp: 0, fp: 0, fn: 1, precision: null, recall: 0, f1: null });
    expect(r.classes.click?.timingErrorSeconds.mean).toBeNull();
  });

  it("respects trackIds and counts clean-track false positives", () => {
    const r = scoreDetections(
      [iv("a", "gap", 0, 1, "t1"), iv("b", "gap", 5, 6, "clean"), iv("c", "gap", 7, 8), iv("d", "gap", 0, 1, "t2")],
      [iv("l", "gap", 0, 1, "t1")],
      { cleanTrackIds: ["clean", "clean2"] },
    );
    expect(r.matches.map((m) => m.predictedId)).toEqual(["a"]);
    expect(r.cleanTracks).toEqual({ count: 2, falsePositives: 1, perTrack: 0.5 });
  });

  it("orders ties by predicted then labeled id and uses upper median", () => {
    const r = scoreDetections(
      [iv("b", "gap", 0, 1), iv("a", "gap", 0, 1)],
      [iv("y", "gap", 0, 1), iv("x", "gap", 0, 1)],
    );
    expect(r.matches.map((m) => [m.predictedId, m.labeledId])).toEqual([["a", "x"], ["b", "y"]]);
    const t = scoreDetections(
      [iv("a", "p", 0, 10), iv("b", "p", 20.5, 30), iv("c", "p", 40, 50)],
      [iv("x", "p", 0, 10), iv("y", "p", 20, 30), iv("z", "p", 40.2, 50)],
    );
    expect(t.overall.timingErrorSeconds.median).toBeCloseTo(0.2);
    expect(t.overall.timingErrorSeconds.max).toBeCloseTo(0.5);
  });
});
