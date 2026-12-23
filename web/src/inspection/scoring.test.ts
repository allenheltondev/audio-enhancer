import { describe, expect, it } from "vitest";
import {
  SCORING_OVERLAP_THRESHOLD,
  SCORING_TIMING_TOLERANCE_SECONDS,
  scoreDetections,
  type ScoringEvent,
} from "./scoring";

const event = (id: string, category: string, startSeconds: number, endSeconds: number, trackId?: string): ScoringEvent => ({
  id, category, interval: { startSeconds, endSeconds }, ...(trackId !== undefined ? { trackId } : {}),
});

describe("constants", () => {
  it("pins the documented fixed rule", () => {
    expect(SCORING_OVERLAP_THRESHOLD).toBe(0.5);
    expect(SCORING_TIMING_TOLERANCE_SECONDS).toBe(0.25);
  });
});

describe("interval matching", () => {
  it("matches at IoU >= threshold and reports the IoU and absolute timing errors", () => {
    const result = scoreDetections(
      [event("p1", "noise", 1.0, 3.0)],
      [event("l1", "noise", 1.5, 3.5)],
    );
    // intersection [1.5, 3.0] = 1.5, union [1.0, 3.5] = 2.5, IoU = 0.6
    expect(result.matches).toEqual([{
      predictedId: "p1", labeledId: "l1", category: "noise", iou: 0.6,
      startErrorSeconds: 0.5, endErrorSeconds: 0.5,
    }]);
    expect(result.unmatchedPredictedIds).toEqual([]);
    expect(result.unmatchedLabeledIds).toEqual([]);
  });

  it("does not match below the threshold", () => {
    const result = scoreDetections(
      [event("p1", "noise", 0, 1)],
      [event("l1", "noise", 2, 3)],
    );
    expect(result.matches).toEqual([]);
    expect(result.unmatchedPredictedIds).toEqual(["p1"]);
    expect(result.unmatchedLabeledIds).toEqual(["l1"]);
  });

  it("matches exactly at the threshold", () => {
    // [0,3] and [1,4]: intersection 2, union 4 -> IoU exactly 0.5
    const result = scoreDetections(
      [event("p1", "noise", 0, 3)],
      [event("l1", "noise", 1, 4)],
    );
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]!.iou).toBe(0.5);
  });

  it("uses absolute differences: an early and a late prediction of the same magnitude have the same error", () => {
    const early = scoreDetections([event("p", "c", 0, 2)], [event("l", "c", 0.5, 2.5)]);
    const late = scoreDetections([event("p", "c", 0.5, 2.5)], [event("l", "c", 0, 2)]);
    expect(early.matches[0]!.startErrorSeconds).toBe(late.matches[0]!.startErrorSeconds);
    expect(early.matches[0]!.endErrorSeconds).toBe(late.matches[0]!.endErrorSeconds);
  });
});

describe("point matching", () => {
  it("matches a zero-length labeled interval within the timing tolerance, keyed on the labeled side", () => {
    const result = scoreDetections(
      [event("p1", "click", 1.1, 1.4)],
      [event("l1", "click", 1.0, 1.0)],
    );
    expect(result.matches).toHaveLength(1);
    const match = result.matches[0]!;
    expect(match.predictedId).toBe("p1");
    expect(match.labeledId).toBe("l1");
    expect(match.category).toBe("click");
    expect(match.iou).toBe(0);
    expect(match.startErrorSeconds).toBeCloseTo(0.1);
    expect(match.endErrorSeconds).toBeCloseTo(0.4);
  });

  it("refuses a point pair past the tolerance", () => {
    const result = scoreDetections(
      [event("p1", "click", 1.3, 1.3)],
      [event("l1", "click", 1.0, 1.0)],
    );
    expect(result.matches).toEqual([]);
  });

  it("matches at exactly the tolerance boundary", () => {
    const result = scoreDetections(
      [event("p1", "click", 1.25, 1.25)],
      [event("l1", "click", 1.0, 1.0)],
    );
    expect(result.matches).toHaveLength(1);
  });

  it("scores point pairs as 1 - difference / tolerance, so the closest start wins", () => {
    const result = scoreDetections(
      [event("p-far", "click", 1.2, 1.2), event("p-near", "click", 1.05, 1.05)],
      [event("l1", "click", 1.0, 1.0)],
    );
    expect(result.matches.map((m) => m.predictedId)).toEqual(["p-near"]);
    expect(result.unmatchedPredictedIds).toEqual(["p-far"]);
  });
});

describe("candidate rules", () => {
  it("only matches equal categories", () => {
    const result = scoreDetections(
      [event("p1", "noise", 0, 2)],
      [event("l1", "click", 0, 2)],
    );
    expect(result.matches).toEqual([]);
  });

  it("requires equal trackIds when both sides carry one, but allows a one-sided trackId", () => {
    const both = scoreDetections(
      [event("p1", "noise", 0, 2, "t-a")],
      [event("l1", "noise", 0, 2, "t-b")],
    );
    expect(both.matches).toEqual([]);

    const oneSided = scoreDetections(
      [event("p1", "noise", 0, 2, "t-a")],
      [event("l1", "noise", 0, 2)],
    );
    expect(oneSided.matches).toHaveLength(1);

    const sameTrack = scoreDetections(
      [event("p1", "noise", 0, 2, "t-a")],
      [event("l1", "noise", 0, 2, "t-a")],
    );
    expect(sameTrack.matches).toHaveLength(1);
  });
});

describe("greedy one-to-one matching", () => {
  it("leaves duplicate detections as false positives: one matches, the rest do not", () => {
    const result = scoreDetections(
      [event("p1", "noise", 0, 2), event("p2", "noise", 0, 2), event("p3", "noise", 0, 2)],
      [event("l1", "noise", 0, 2)],
    );
    // All three predictions tie at IoU 1, so p1 wins on predictedId ascending; p2 and p3 are false positives.
    expect(result.matches.map((m) => m.predictedId)).toEqual(["p1"]);
    expect(result.unmatchedPredictedIds).toEqual(["p2", "p3"]);
    expect(result.overall.tp).toBe(1);
    expect(result.overall.fp).toBe(2);
  });

  it("covers at most one label per prediction", () => {
    const result = scoreDetections(
      [event("p1", "noise", 0, 2)],
      [event("l1", "noise", 0, 2), event("l2", "noise", 0, 2)],
    );
    expect(result.matches).toHaveLength(1);
    expect(result.unmatchedLabeledIds).toHaveLength(1);
    expect(result.overall.fn).toBe(1);
  });

  it("accepts greedily by score descending, then predictedId, then labeledId, all ascending lexicographic", () => {
    // Two predictions and two labels, all identical intervals: every score ties at 1.
    // Order falls to predictedId ascending, then labeledId ascending.
    const result = scoreDetections(
      [event("b", "noise", 0, 2), event("a", "noise", 0, 2)],
      [event("y", "noise", 0, 2), event("x", "noise", 0, 2)],
    );
    expect(result.matches.map((m) => [m.predictedId, m.labeledId])).toEqual([["a", "x"], ["b", "y"]]);
  });

  it("keeps matches in greedy acceptance order and unmatched ids in input order", () => {
    const result = scoreDetections(
      [event("p-low", "noise", 0, 1), event("p-high", "noise", 0, 4), event("p-none", "noise", 10, 11)],
      [event("l1", "noise", 0, 4)],
    );
    // p-high has IoU 1 with l1; p-low has IoU 0.25 (below threshold); p-none none.
    expect(result.matches.map((m) => m.predictedId)).toEqual(["p-high"]);
    expect(result.unmatchedPredictedIds).toEqual(["p-low", "p-none"]);
  });
});

describe("class and overall metrics", () => {
  it("reports one class per category in the union, with precision, recall and f1", () => {
    const result = scoreDetections(
      [event("p1", "noise", 0, 2), event("p2", "noise", 5, 6), event("p3", "click", 1.0, 1.0)],
      [event("l1", "noise", 0, 2), event("l2", "click", 1.0, 1.0), event("l3", "music", 0, 1)],
    );
    expect(Object.keys(result.classes).sort()).toEqual(["click", "music", "noise"]);

    const noise = result.classes["noise"]!;
    expect(noise.tp).toBe(1);
    expect(noise.fp).toBe(1);
    expect(noise.fn).toBe(0);
    expect(noise.precision).toBe(0.5);
    expect(noise.recall).toBe(1);
    expect(noise.f1).toBeCloseTo(2 * 0.5 * 1 / 1.5);

    const click = result.classes["click"]!;
    expect(click.tp).toBe(1);
    expect(click.precision).toBe(1);
    expect(click.recall).toBe(1);
    expect(click.f1).toBe(1);

    // A category with labels only: precision is null (tp+fp = 0), recall is 0.
    const music = result.classes["music"]!;
    expect(music.tp).toBe(0);
    expect(music.fp).toBe(0);
    expect(music.fn).toBe(1);
    expect(music.precision).toBeNull();
    expect(music.recall).toBe(0);
    expect(music.f1).toBeNull();

    expect(result.overall.tp).toBe(2);
    expect(result.overall.fp).toBe(1);
    expect(result.overall.fn).toBe(1);
    expect(result.overall.precision).toBeCloseTo(2 / 3);
    expect(result.overall.recall).toBeCloseTo(2 / 3);
  });

  it("is empty classes and null metrics when both inputs are empty", () => {
    const result = scoreDetections([], []);
    expect(result.classes).toEqual({});
    expect(result.overall.tp).toBe(0);
    expect(result.overall.precision).toBeNull();
    expect(result.overall.recall).toBeNull();
    expect(result.overall.f1).toBeNull();
    expect(result.overall.timingErrorSeconds).toEqual({ count: 0, mean: null, median: null, max: null });
    expect(result.matches).toEqual([]);
  });

  it("never produces NaN", () => {
    const result = scoreDetections([event("p", "c", 0, 1)], []);
    const check = (value: unknown) => {
      if (typeof value === "number") expect(Number.isNaN(value)).toBe(false);
      else if (value && typeof value === "object") Object.values(value).forEach(check);
    };
    check(result);
  });
});

describe("timing error", () => {
  it("aggregates startErrorSeconds only: count, mean, upper median and max", () => {
    // Three point matches with start errors 0.1, 0.2, 0.24 (all within the 0.25 tolerance);
    // end errors are deliberately large and must not be aggregated.
    const result = scoreDetections(
      [
        event("p1", "click", 1.1, 5.0),
        event("p2", "click", 2.2, 6.0),
        event("p3", "click", 3.24, 7.0),
      ],
      [
        event("l1", "click", 1.0, 1.0),
        event("l2", "click", 2.0, 2.0),
        event("l3", "click", 3.0, 3.0),
      ],
    );
    expect(result.matches).toHaveLength(3);
    const timing = result.classes["click"]!.timingErrorSeconds;
    expect(timing.count).toBe(3);
    expect(timing.mean).toBeCloseTo((0.1 + 0.2 + 0.24) / 3);
    expect(timing.median).toBeCloseTo(0.2);
    expect(timing.max).toBeCloseTo(0.24);
  });

  it("uses the upper median for even counts: index floor(count/2) of the ascending errors", () => {
    const result = scoreDetections(
      [
        event("p1", "click", 1.05, 1.05),
        event("p2", "click", 2.1, 2.1),
        event("p3", "click", 3.2, 3.2),
        event("p4", "click", 4.24, 4.24),
      ],
      [
        event("l1", "click", 1.0, 1.0),
        event("l2", "click", 2.0, 2.0),
        event("l3", "click", 3.0, 3.0),
        event("l4", "click", 4.0, 4.0),
      ],
    );
    expect(result.matches).toHaveLength(4);
    // sorted errors: [0.05, 0.1, 0.2, 0.24]; index floor(4/2) = 2 -> 0.2 (upper median, not 0.1)
    const timing = result.classes["click"]!.timingErrorSeconds;
    expect(timing.count).toBe(4);
    expect(timing.median).toBeCloseTo(0.2);
  });

  it("reports null mean/median/max when a class has no matches", () => {
    const result = scoreDetections([event("p", "noise", 0, 1)], [event("l", "noise", 5, 6)]);
    expect(result.classes["noise"]!.timingErrorSeconds).toEqual({ count: 0, mean: null, median: null, max: null });
  });

  it("aggregates all matches for overall", () => {
    const result = scoreDetections(
      [event("p1", "a", 1.1, 1.1), event("p2", "b", 2.2, 2.2)],
      [event("l1", "a", 1.0, 1.0), event("l2", "b", 2.0, 2.0)],
    );
    expect(result.overall.timingErrorSeconds.count).toBe(2);
    expect(result.overall.timingErrorSeconds.mean).toBeCloseTo(0.15);
  });
});

describe("clean tracks", () => {
  it("counts unmatched predictions on clean tracks, and only those", () => {
    const result = scoreDetections(
      [
        event("p-match", "noise", 0, 2, "t-clean"),
        event("p-fp-clean", "noise", 5, 6, "t-clean"),
        event("p-fp-other", "noise", 7, 8, "t-dirty"),
        event("p-fp-notrack", "noise", 9, 10),
      ],
      [event("l1", "noise", 0, 2, "t-clean")],
      { cleanTrackIds: ["t-clean", "t-also-clean"] },
    );
    expect(result.cleanTracks.count).toBe(2);
    expect(result.cleanTracks.falsePositives).toBe(1);
    expect(result.cleanTracks.perTrack).toBe(0.5);
  });

  it("has exactly the keys count, falsePositives, perTrack, with perTrack null when count is 0", () => {
    const result = scoreDetections([event("p", "noise", 5, 6, "t-x")], []);
    expect(Object.keys(result.cleanTracks).sort()).toEqual(["count", "falsePositives", "perTrack"]);
    expect(result.cleanTracks.count).toBe(0);
    expect(result.cleanTracks.falsePositives).toBe(0);
    expect(result.cleanTracks.perTrack).toBeNull();
  });

  it("counts distinct cleanTrackIds", () => {
    const result = scoreDetections([], [], { cleanTrackIds: ["t-a", "t-a", "t-b"] });
    expect(result.cleanTracks.count).toBe(2);
  });
});

describe("options", () => {
  it("reports the effective threshold and tolerance back in the result", () => {
    const defaults = scoreDetections([], []);
    expect(defaults.overlapThreshold).toBe(0.5);
    expect(defaults.timingToleranceSeconds).toBe(0.25);

    const custom = scoreDetections([], [], { overlapThreshold: 0.3, timingToleranceSeconds: 0.5 });
    expect(custom.overlapThreshold).toBe(0.3);
    expect(custom.timingToleranceSeconds).toBe(0.5);
  });

  it("honours a custom overlap threshold and timing tolerance", () => {
    const strict = scoreDetections([event("p", "c", 0, 2)], [event("l", "c", 1, 3)], { overlapThreshold: 0.9 });
    expect(strict.matches).toEqual([]);

    const loose = scoreDetections([event("p", "c", 1.4, 1.4)], [event("l", "c", 1.0, 1.0)], { timingToleranceSeconds: 0.5 });
    expect(loose.matches).toHaveLength(1);
  });
});

describe("JSON-able output", () => {
  it("round-trips through JSON", () => {
    const result = scoreDetections(
      [event("p1", "noise", 0, 2, "t-a")],
      [event("l1", "noise", 0, 2, "t-a")],
      { cleanTrackIds: ["t-a"] },
    );
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });
});
