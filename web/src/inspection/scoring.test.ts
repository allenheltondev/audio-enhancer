import { describe, expect, it } from "vitest";
import { scoreDetections, SCORING_OVERLAP_THRESHOLD, SCORING_TIMING_TOLERANCE_SECONDS, type ScoredInterval } from "./scoring";

const iv = (id: string, category: string, s: number, e: number, trackId?: string): ScoredInterval => ({
  id, category, interval: { startSeconds: s, endSeconds: e }, ...(trackId ? { trackId } : {}),
});

describe("scoreDetections", () => {
  it("exposes the fixed rule and reports it", () => {
    expect(SCORING_OVERLAP_THRESHOLD).toBe(0.5);
    expect(SCORING_TIMING_TOLERANCE_SECONDS).toBe(0.25);
    const r = scoreDetections([], []);
    expect(r.overlapThreshold).toBe(0.5);
    expect(r.timingToleranceSeconds).toBe(0.25);
    expect(r.classes).toEqual({});
    expect(r.overall.precision).toBeNull();
    expect(r.overall.f1).toBeNull();
    expect(r.cleanTracks).toEqual({ count: 0, falsePositives: 0, perTrack: null });
  });

  it("matches intervals at IoU threshold and reports absolute timing error", () => {
    const r = scoreDetections([iv("p", "gap", 1, 3)], [iv("l", "gap", 2, 4)]);
    // intersection 1, union 3 -> 0.33 < 0.5
    expect(r.matches).toEqual([]);
    const ok = scoreDetections([iv("p", "gap", 0.5, 2.5)], [iv("l", "gap", 1, 3)]);
    expect(ok.matches[0]).toMatchObject({ predictedId: "p", labeledId: "l", startErrorSeconds: 0.5, endErrorSeconds: 0.5 });
    expect(ok.matches[0]!.iou).toBeCloseTo(1.5 / 2.5);
    expect(ok.classes.gap!.timingErrorSeconds).toEqual({ count: 1, mean: 0.5, median: 0.5, max: 0.5 });
  });

  it("matches point events within tolerance only, with iou 0", () => {
    const r = scoreDetections([iv("p", "click", 1.25, 1.25), iv("q", "click", 5.3, 5.3)], [iv("l", "click", 1, 1), iv("m", "click", 5, 5)]);
    expect(r.matches).toHaveLength(1);
    expect(r.matches[0]).toMatchObject({ predictedId: "p", labeledId: "l", iou: 0, startErrorSeconds: 0.25 });
    expect(r.unmatchedPredictedIds).toEqual(["q"]);
    expect(r.unmatchedLabeledIds).toEqual(["m"]);
  });

  it("counts duplicate detections as false positives", () => {
    const r = scoreDetections([iv("a", "gap", 1, 2), iv("b", "gap", 1, 2)], [iv("l", "gap", 1, 2)]);
    expect(r.matches).toHaveLength(1);
    expect(r.matches[0]!.predictedId).toBe("a");
    expect(r.classes.gap).toMatchObject({ tp: 1, fp: 1, fn: 0, precision: 0.5, recall: 1 });
  });

  it("one prediction covers at most one label", () => {
    const r = scoreDetections([iv("p", "gap", 1, 2)], [iv("l1", "gap", 1, 2), iv("l2", "gap", 1, 2)]);
    expect(r.matches).toHaveLength(1);
    expect(r.unmatchedLabeledIds).toEqual(["l2"]);
  });

  it("is greedy best-first", () => {
    const r = scoreDetections([iv("p1", "gap", 0, 2), iv("p2", "gap", 0, 1.2)], [iv("l", "gap", 0, 1)]);
    expect(r.matches[0]!.predictedId).toBe("p2");
  });

  it("handles empty classes with null metrics", () => {
    const r = scoreDetections([iv("p", "gap", 0, 1)], [iv("l", "click", 0, 0)]);
    expect(r.classes.gap).toMatchObject({ tp: 0, fp: 1, fn: 0, precision: 0, recall: null, f1: null });
    expect(r.classes.click).toMatchObject({ tp: 0, fp: 0, fn: 1, precision: null, recall: 0, f1: null });
    expect(r.classes.click!.timingErrorSeconds).toEqual({ count: 0, mean: null, median: null, max: null });
  });

  it("does not match across categories or differing track ids", () => {
    expect(scoreDetections([iv("p", "a", 0, 1)], [iv("l", "b", 0, 1)]).matches).toEqual([]);
    expect(scoreDetections([iv("p", "a", 0, 1, "t1")], [iv("l", "a", 0, 1, "t2")]).matches).toEqual([]);
    expect(scoreDetections([iv("p", "a", 0, 1)], [iv("l", "a", 0, 1, "t2")]).matches).toHaveLength(1);
  });

  it("uses upper median and start errors only", () => {
    const labeled = [iv("l1", "g", 0, 10), iv("l2", "g", 20, 30), iv("l3", "g", 40, 50), iv("l4", "g", 60, 70)];
    const predicted = [iv("p1", "g", 0.1, 10), iv("p2", "g", 20.2, 30), iv("p3", "g", 40.3, 50), iv("p4", "g", 60.4, 70)];
    const t = scoreDetections(predicted, labeled).overall.timingErrorSeconds;
    expect(t.count).toBe(4);
    expect(t.median).toBeCloseTo(0.3);
    expect(t.max).toBeCloseTo(0.4);
    expect(t.mean).toBeCloseTo(0.25);
  });

  it("counts false positives on clean tracks", () => {
    const r = scoreDetections(
      [iv("p1", "g", 0, 1, "clean1"), iv("p2", "g", 5, 6, "clean1"), iv("p3", "g", 0, 1), iv("p4", "g", 0, 1, "dirty")],
      [iv("l", "g", 0, 1, "clean1")],
      { cleanTrackIds: ["clean1", "clean2", "clean1"] },
    );
    expect(r.cleanTracks).toEqual({ count: 2, falsePositives: 1, perTrack: 0.5 });
  });

  it("honors option overrides", () => {
    const r = scoreDetections([iv("p", "g", 0, 1)], [iv("l", "g", 0, 2)], { overlapThreshold: 0.5 });
    expect(r.matches).toHaveLength(1);
    expect(scoreDetections([iv("p", "g", 0, 1)], [iv("l", "g", 0, 2)], { overlapThreshold: 0.6 }).matches).toHaveLength(0);
  });
});
