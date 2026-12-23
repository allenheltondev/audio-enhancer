import { describe, expect, it } from "vitest";
import { scoreDetections, SCORING_OVERLAP_THRESHOLD, SCORING_TIMING_TOLERANCE_SECONDS, type ScoredInterval } from "./scoring";

const iv = (id: string, category: string, s: number, e: number, trackId?: string): ScoredInterval => ({
  id, category, interval: { startSeconds: s, endSeconds: e }, ...(trackId ? { trackId } : {}),
});

describe("scoreDetections", () => {
  it("reports defaults and handles empty input", () => {
    const r = scoreDetections([], []);
    expect(r.overlapThreshold).toBe(SCORING_OVERLAP_THRESHOLD);
    expect(r.timingToleranceSeconds).toBe(SCORING_TIMING_TOLERANCE_SECONDS);
    expect(r.classes).toEqual({});
    expect(r.overall.precision).toBeNull();
    expect(r.overall.recall).toBeNull();
    expect(r.overall.f1).toBeNull();
    expect(r.cleanTracks).toEqual({ count: 0, falsePositives: 0, perTrack: null });
  });

  it("matches intervals at IoU threshold and not below", () => {
    const hit = scoreDetections([iv("p", "gap", 0, 1)], [iv("l", "gap", 0.5, 1.5)]);
    expect(hit.matches).toEqual([]);
    expect(hit.overall.tp).toBe(0);
    const ok = scoreDetections([iv("p", "gap", 0, 1)], [iv("l", "gap", 0, 2)]);
    expect(ok.overall.tp).toBe(1);
    expect(ok.matches[0]).toMatchObject({ iou: 0.5, startErrorSeconds: 0, endErrorSeconds: 1 });
  });

  it("matches point events within tolerance and reports iou 0", () => {
    const r = scoreDetections([iv("p", "click", 1.25, 1.3)], [iv("l", "click", 1, 1)]);
    expect(r.matches).toEqual([{ predictedId: "p", labeledId: "l", category: "click", iou: 0, startErrorSeconds: 0.25, endErrorSeconds: 1.3 - 1 }]);
    expect(scoreDetections([iv("p", "click", 1.26, 1.3)], [iv("l", "click", 1, 1)]).overall.tp).toBe(0);
  });

  it("counts duplicate detections as false positives", () => {
    const r = scoreDetections([iv("a", "gap", 0, 1), iv("b", "gap", 0, 1)], [iv("l", "gap", 0, 1)]);
    expect(r.matches.map((m) => m.predictedId)).toEqual(["a"]);
    expect(r.unmatchedPredictedIds).toEqual(["b"]);
    expect(r.classes.gap).toMatchObject({ tp: 1, fp: 1, fn: 0, precision: 0.5, recall: 1 });
  });

  it("does not let one prediction cover two labels", () => {
    const r = scoreDetections([iv("p", "gap", 0, 1)], [iv("l1", "gap", 0, 1), iv("l2", "gap", 0, 1)]);
    expect(r.matches).toHaveLength(1);
    expect(r.unmatchedLabeledIds).toEqual(["l2"]);
  });

  it("prefers the better score, then ids", () => {
    const r = scoreDetections([iv("a", "gap", 0, 1), iv("b", "gap", 0, 0.8)], [iv("l", "gap", 0, 0.8)]);
    expect(r.matches[0]!.predictedId).toBe("b");
  });

  it("keeps categories apart and handles empty classes", () => {
    const r = scoreDetections([iv("p", "gap", 0, 1)], [iv("l", "click", 0, 0)]);
    expect(Object.keys(r.classes).sort()).toEqual(["click", "gap"]);
    expect(r.classes.gap).toMatchObject({ tp: 0, fp: 1, precision: 0, recall: null, f1: null });
    expect(r.classes.click).toMatchObject({ tp: 0, fn: 1, precision: null, recall: 0, f1: null });
  });

  it("requires equal trackIds when both are present", () => {
    expect(scoreDetections([iv("p", "gap", 0, 1, "a")], [iv("l", "gap", 0, 1, "b")]).overall.tp).toBe(0);
    expect(scoreDetections([iv("p", "gap", 0, 1, "a")], [iv("l", "gap", 0, 1)]).overall.tp).toBe(1);
  });

  it("aggregates absolute start error with upper median", () => {
    const r = scoreDetections(
      [iv("a", "click", 1.1, 1.1), iv("b", "click", 4, 4), iv("c", "click", 6.2, 6.2)],
      [iv("x", "click", 1, 1), iv("y", "click", 4.1, 4.1), iv("z", "click", 6, 6)],
    );
    const t = r.classes.click!.timingErrorSeconds;
    expect(t.count).toBe(3);
    expect(t.max).toBeCloseTo(0.2);
    expect(t.median).toBeCloseTo(0.1);
    expect(t.mean).toBeCloseTo(0.4 / 3);
    const two = scoreDetections([iv("a", "click", 1.05, 1), iv("b", "click", 2.2, 2.2)], [iv("x", "click", 1, 1), iv("y", "click", 2, 2)]);
    expect(two.overall.timingErrorSeconds.median).toBeCloseTo(0.2);
  });

  it("counts false positives on clean tracks", () => {
    const r = scoreDetections(
      [iv("a", "gap", 0, 1, "t1"), iv("b", "gap", 0, 1, "t2"), iv("c", "gap", 5, 6)],
      [],
      { cleanTrackIds: ["t1", "t1", "t3"] },
    );
    expect(r.cleanTracks).toEqual({ count: 2, falsePositives: 1, perTrack: 0.5 });
  });
});
