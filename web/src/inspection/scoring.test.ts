import { describe, expect, it } from "vitest";
import { SCORING_OVERLAP_THRESHOLD, SCORING_TIMING_TOLERANCE_SECONDS, scoreDetections, type DetectionScores, type InspectionEvent } from "./scoring";

/** An event; without an end it is a point event. */
const e = (id: string, category: string, startSeconds: number, endSeconds = startSeconds, trackId?: string): InspectionEvent =>
  ({ id, category, interval: { startSeconds, endSeconds }, ...(trackId === undefined ? {} : { trackId }) });
const pairs = ({ matches }: DetectionScores) => matches.map((m) => [m.predictedId, m.labeledId]);
const NO_ERRORS = { count: 0, mean: null, median: null, max: null };

describe("the rule", () => {
  it("is fixed, and reported with the scores", () => {
    expect([SCORING_OVERLAP_THRESHOLD, SCORING_TIMING_TOLERANCE_SECONDS]).toEqual([0.5, 0.25]);
    expect(scoreDetections([], [])).toMatchObject({ overlapThreshold: 0.5, timingToleranceSeconds: 0.25 });
  });
  it("can be changed for a run, which reports what it used", () => {
    const predicted = [e("p1", "gap", 0, 3), e("p2", "click", 21)];
    const labeled = [e("l1", "gap", 0, 10), e("l2", "click", 20)];
    expect(scoreDetections(predicted, labeled).matches).toEqual([]);
    const loose = scoreDetections(predicted, labeled, { overlapThreshold: 0.3, timingToleranceSeconds: 1 });
    expect(loose).toMatchObject({ overlapThreshold: 0.3, timingToleranceSeconds: 1, overall: { tp: 2, fp: 0, fn: 0 } });
    expect(scoreDetections(predicted, labeled, { overlapThreshold: undefined }).overlapThreshold).toBe(0.5);
  });
});

describe("labels with a length", () => {
  it("are found from half overlap up", () => {
    const labeled = [e("l1", "gap", 0, 10)];
    expect(scoreDetections([e("p1", "gap", 0, 5)], labeled).matches).toEqual([
      { predictedId: "p1", labeledId: "l1", category: "gap", iou: 0.5, startErrorSeconds: 0, endErrorSeconds: 5 },
    ]);
    expect(scoreDetections([e("p1", "gap", 0, 4.99)], labeled).matches).toEqual([]);
    expect(scoreDetections([e("p1", "gap", 0, 20.01)], labeled).matches).toEqual([]); // too long is as bad as too short
    expect(scoreDetections([e("p1", "gap", 10, 20)], labeled).matches).toEqual([]);
    // Shifted: what only one of them covers counts against both.
    expect(scoreDetections([e("p1", "gap", 2, 12)], labeled).matches).toMatchObject([{ iou: 8 / 12, startErrorSeconds: 2, endErrorSeconds: 2 }]);
    expect(scoreDetections([e("p1", "gap", 4, 14)], labeled).matches).toEqual([]);
  });
  it("are found only by their own category", () => {
    expect(scoreDetections([e("p1", "gap", 0, 10)], [e("l1", "Gap", 0, 10)]).overall).toMatchObject({ tp: 0, fp: 1, fn: 1 });
  });
  it("are not found by a prediction without a length, however close it starts", () => {
    expect(scoreDetections([e("p1", "click", 5)], [e("l1", "click", 5, 5.1)]).matches).toEqual([]);
  });
});

describe("point events", () => {
  const labeled = [e("l1", "click", 10)];
  it("are found by a start within the tolerance on either side, however long the prediction", () => {
    for (const start of [9.75, 10, 10.25]) expect(pairs(scoreDetections([e("p1", "click", start)], labeled))).toEqual([["p1", "l1"]]);
    for (const start of [9.74, 10.26]) expect(pairs(scoreDetections([e("p1", "click", start)], labeled))).toEqual([]);
    expect(scoreDetections([e("p1", "click", 9.875, 14)], labeled).matches).toEqual([
      { predictedId: "p1", labeledId: "l1", category: "click", iou: 0, startErrorSeconds: 0.125, endErrorSeconds: 4 },
    ]);
    expect(scoreDetections([e("p1", "click", 9, 11)], labeled).matches).toEqual([]); // lying across it is not enough
  });
  it("include a label that ends before it starts", () => {
    expect(pairs(scoreDetections([e("p1", "click", 10.1)], [e("l1", "click", 10, 9)]))).toEqual([["p1", "l1"]]);
  });
  it("need the exact start when there is no tolerance", () => {
    const exact = scoreDetections([e("p1", "click", 10.001), e("p2", "click", 10)], labeled, { timingToleranceSeconds: 0 });
    expect(pairs(exact)).toEqual([["p2", "l1"]]);
  });
});

describe("one to one", () => {
  it("counts duplicate detections as false positives, all but the best one", () => {
    const predicted = [e("p1", "gap", 1, 10), e("p2", "gap", 0, 10), e("p3", "gap", 0, 9), e("c1", "click", 30.2), e("c2", "click", 30.1)];
    const scores = scoreDetections(predicted, [e("l1", "gap", 0, 10), e("k1", "click", 30)]);
    expect(pairs(scores)).toEqual([["p2", "l1"], ["c2", "k1"]]);
    expect(scores.unmatchedPredictedIds).toEqual(["p1", "p3", "c1"]);
    expect(scores.classes).toMatchObject({ gap: { tp: 1, fp: 2, fn: 0, recall: 1 }, click: { tp: 1, fp: 1, fn: 0, precision: 0.5 } });
    expect(scores.classes.gap!.precision).toBeCloseTo(1 / 3);
  });
  it("lets a prediction across two events find one of them", () => {
    const scores = scoreDetections([e("p1", "click", 5.1, 9)], [e("l1", "click", 5), e("l2", "click", 5.3)]);
    expect(pairs(scores)).toEqual([["p1", "l1"]]);
    expect(scores.unmatchedLabeledIds).toEqual(["l2"]);
  });
  it("takes the best pair first, even when another choice would find more", () => {
    // p1 fits l1 (0.6) and, better, l2 (0.8). p2 fits only l2.
    const p1 = e("p1", "gap", 0, 10);
    const labeled = [e("l1", "gap", 0, 6), e("l2", "gap", 2, 10)];
    expect(pairs(scoreDetections([p1, e("p2", "gap", 2.8, 10)], labeled))).toEqual([["p2", "l2"], ["p1", "l1"]]); // p2 at 0.9
    const scores = scoreDetections([p1, e("p2", "gap", 4.4, 10)], labeled); // p2 at 0.7
    expect(pairs(scores)).toEqual([["p1", "l2"]]);
    expect(scores).toMatchObject({ unmatchedPredictedIds: ["p2"], unmatchedLabeledIds: ["l1"] });
  });
  it("breaks ties by predicted id, then by labeled id, as text", () => {
    const same = (...ids: string[]) => ids.map((id) => e(id, "gap", 0, 10));
    expect(pairs(scoreDetections(same("p2", "p10", "P3"), same("l1")))).toEqual([["P3", "l1"]]);
    expect(pairs(scoreDetections(same("p2", "p10"), same("l1")))).toEqual([["p10", "l1"]]);
    expect(pairs(scoreDetections(same("p2", "p1"), same("l9", "l10", "l2")))).toEqual([["p1", "l10"], ["p2", "l2"]]);
    const apart = scoreDetections([e("p2", "gap", 0, 1), e("p1", "gap", 5, 6)], [e("l1", "gap", 0, 1), e("l2", "gap", 5, 6)]);
    expect(pairs(apart)).toEqual([["p1", "l2"], ["p2", "l1"]]);
  });
  it("lists matches best first across categories, and what is left in input order", () => {
    const predicted = [e("z", "gap", 50, 51), e("p1", "gap", 0, 8), e("p2", "click", 20), e("p3", "hum", 30, 39), e("a", "hum", 60, 61)];
    const labeled = [e("y", "click", 70), e("l1", "gap", 0, 10), e("l2", "click", 20), e("l3", "hum", 30, 40), e("b", "gap", 80, 81)];
    const scores = scoreDetections(predicted, labeled);
    expect(pairs(scores)).toEqual([["p2", "l2"], ["p3", "l3"], ["p1", "l1"]]);
    expect(scores).toMatchObject({ unmatchedPredictedIds: ["z", "a"], unmatchedLabeledIds: ["y", "b"] });
  });
  it("keeps the two sides apart, whatever ids or events they share", () => {
    const events = [e("1", "gap", 0, 10), e("2", "gap", 0, 10), e("3", "gap", 20, 30)];
    expect(pairs(scoreDetections(events, events))).toEqual([["1", "1"], ["2", "2"], ["3", "3"]]);
    expect(pairs(scoreDetections(events.slice(1), events.slice(0, 2)))).toEqual([["2", "1"]]);
    expect(pairs(scoreDetections([events[1]!, e("4", "gap", 0, 10)], events))).toEqual([["2", "1"], ["4", "2"]]);
  });
  it("holds for random events in any order, and leaves no pair that could still match", () => {
    let seed = 7;
    const random = (n: number) => Math.floor(((seed = (seed * 16807) % 2147483647) / 2147483647) * n);
    const events = (side: string) => Array.from({ length: random(12) }, (_, i) => {
      const start = random(20);
      return e(`${side}${i}`, ["gap", "click"][random(2)]!, start, start + random(6), [undefined, "t1", "t2"][random(3)]);
    });
    for (let n = 0; n < 400; n++) {
      const [predicted, labeled] = [events("p"), events("l")];
      const scores = scoreDetections(predicted, labeled, { timingToleranceSeconds: 2 });
      expect(new Set(scores.matches.map((m) => m.predictedId)).size).toBe(scores.matches.length);
      expect(new Set(scores.matches.map((m) => m.labeledId)).size).toBe(scores.matches.length);
      for (const [category, { tp, fp, fn }] of Object.entries(scores.classes)) {
        expect(tp + fp).toBe(predicted.filter((p) => p.category === category).length);
        expect(tp + fn).toBe(labeled.filter((l) => l.category === category).length);
      }
      expect(scores.overall.tp + scores.overall.fp).toBe(predicted.length);
      expect(scores.overall.tp + scores.overall.fn).toBe(labeled.length);
      const left = [predicted.filter((p) => scores.unmatchedPredictedIds.includes(p.id)), labeled.filter((l) => scores.unmatchedLabeledIds.includes(l.id))] as const;
      expect(scoreDetections(...left, { timingToleranceSeconds: 2 }).matches).toEqual([]);
      expect(scoreDetections([...predicted].reverse(), [...labeled].reverse(), { timingToleranceSeconds: 2 }).matches).toEqual(scores.matches);
    }
  });
});

describe("tracks", () => {
  it("have to be the same when both sides name one", () => {
    const at = (id: string, trackId?: string) => [e(id, "gap", 0, 10, trackId)];
    expect(scoreDetections(at("p1", "t1"), at("l1", "t2")).matches).toEqual([]);
    expect(scoreDetections(at("p1", "t1"), at("l1", "t1")).matches).toHaveLength(1);
    expect(scoreDetections(at("p1", "t1"), at("l1")).matches).toHaveLength(1);
    expect(scoreDetections(at("p1"), at("l1", "t1")).matches).toHaveLength(1);
  });
  it("known to be clean count the false positives on them", () => {
    const predicted = [e("p1", "gap", 0, 1, "clean-1"), e("p2", "click", 5, 5, "clean-1"), e("p3", "gap", 0, 1, "other"), e("p4", "gap", 50, 60),
      e("p5", "gap", 20, 30, "clean-2")];
    const { cleanTracks } = scoreDetections(predicted, [e("l1", "gap", 20, 30, "clean-2")], { cleanTrackIds: ["clean-1", "clean-2", "clean-3", "clean-1"] });
    expect(cleanTracks).toEqual({ count: 3, falsePositives: 2, perTrack: 2 / 3 }); // p5 found a label, p4 names no track
  });
  it("have no false positives per track when none is clean", () => {
    expect(scoreDetections([e("p1", "gap", 0, 1, "t1")], []).cleanTracks).toEqual({ count: 0, falsePositives: 0, perTrack: null });
    expect(scoreDetections([], [], { cleanTrackIds: ["clean-1"] }).cleanTracks).toEqual({ count: 1, falsePositives: 0, perTrack: 0 });
  });
});

describe("precision, recall and F1", () => {
  it("are worked out per category and over all of them", () => {
    const predicted = [e("p1", "gap", 0, 10), e("p2", "gap", 20, 30), e("p3", "gap", 40, 50), e("p4", "click", 5)];
    const labeled = [e("l1", "gap", 0, 10), e("l2", "click", 5), e("l3", "click", 15), e("l4", "click", 25), e("l5", "click", 35)];
    const { classes, overall } = scoreDetections(predicted, labeled);
    expect(Object.keys(classes).sort()).toEqual(["click", "gap"]);
    expect(classes.gap).toMatchObject({ tp: 1, fp: 2, fn: 0, precision: 1 / 3, recall: 1, f1: 0.5 });
    expect(classes.click).toMatchObject({ tp: 1, fp: 0, fn: 3, precision: 1, recall: 0.25, f1: 0.4 });
    expect(overall).toMatchObject({ tp: 2, fp: 2, fn: 3, precision: 0.5, recall: 0.4 });
    expect(overall.f1).toBeCloseTo(4 / 9);
  });
  it("are null, not 0, for a class with no predictions or no labels to divide by", () => {
    const predicted = [e("p1", "only-predicted", 0, 10), e("p2", "both", 0, 10)];
    const labeled = [e("l1", "only-labeled", 0, 10), e("l2", "both", 20, 30)];
    expect(scoreDetections(predicted, labeled).classes).toEqual({
      "only-predicted": { tp: 0, fp: 1, fn: 0, precision: 0, recall: null, f1: null, timingErrorSeconds: NO_ERRORS },
      "only-labeled": { tp: 0, fp: 0, fn: 1, precision: null, recall: 0, f1: null, timingErrorSeconds: NO_ERRORS },
      both: { tp: 0, fp: 1, fn: 1, precision: 0, recall: 0, f1: null, timingErrorSeconds: NO_ERRORS },
    });
  });
  it("have no categories when there is nothing to score", () => {
    expect(scoreDetections([], [])).toEqual({
      overlapThreshold: 0.5, timingToleranceSeconds: 0.25, classes: {},
      overall: { tp: 0, fp: 0, fn: 0, precision: null, recall: null, f1: null, timingErrorSeconds: NO_ERRORS },
      matches: [], unmatchedPredictedIds: [], unmatchedLabeledIds: [], cleanTracks: { count: 0, falsePositives: 0, perTrack: null },
    });
  });
  it("cope with a category named like a part of every object", () => {
    const { classes } = scoreDetections([e("p1", "constructor", 0, 1), e("p2", "__proto__", 0, 1)], [e("l1", "__proto__", 0, 1)]);
    expect(Object.keys(classes)).toEqual(["constructor", "__proto__"]);
    expect(Object.values(classes).map(({ tp, fp }) => [tp, fp])).toEqual([[0, 1], [1, 0]]);
  });
});

describe("timing error", () => {
  /** Labels of 100 s, 1000 s apart, each predicted with its start off by that much. */
  const offBy = (...errors: number[]) => scoreDetections(
    errors.map((error, i) => e(`p${i}`, "gap", 1000 * (i + 1) + error, 1000 * (i + 1) + 100)),
    errors.map((_, i) => e(`l${i}`, "gap", 1000 * (i + 1), 1000 * (i + 1) + 100)));
  it("is how far off the starts are, early or late alike", () => {
    expect(offBy(-4, 4).classes.gap!.timingErrorSeconds).toEqual({ count: 2, mean: 4, median: 4, max: 4 });
    expect(offBy(-4, 4).matches.map((m) => m.startErrorSeconds)).toEqual([4, 4]);
  });
  it("takes the middle one as the median, the upper of two", () => {
    expect(offBy(10, 2, 9).overall.timingErrorSeconds).toEqual({ count: 3, mean: 7, median: 9, max: 10 });
    expect(offBy(10, 2, 9, 31).overall.timingErrorSeconds).toEqual({ count: 4, mean: 13, median: 10, max: 31 });
    expect(offBy(3).overall.timingErrorSeconds).toEqual({ count: 1, mean: 3, median: 3, max: 3 });
  });
  it("is kept by category and leaves out the ends, which the matches have", () => {
    const scores = scoreDetections([e("p1", "gap", 1, 14), e("p2", "click", 20.25, 22)], [e("l1", "gap", 0, 10), e("l2", "click", 20)]);
    expect(scores.classes.gap!.timingErrorSeconds).toEqual({ count: 1, mean: 1, median: 1, max: 1 });
    expect(scores.classes.click!.timingErrorSeconds).toEqual({ count: 1, mean: 0.25, median: 0.25, max: 0.25 });
    expect(scores.overall.timingErrorSeconds).toEqual({ count: 2, mean: 0.625, median: 1, max: 1 });
    expect(scores.matches.map((m) => m.endErrorSeconds)).toEqual([4, 2]);
  });
});

describe("decimal seconds", () => {
  it("sit exactly on a limit even where binary puts them a hair past it", () => {
    expect(0.55 - 0.3).toBeGreaterThan(0.25);
    expect(pairs(scoreDetections([e("p1", "click", 0.55)], [e("l1", "click", 0.3)]))).toEqual([["p1", "l1"]]);
    expect(pairs(scoreDetections([e("p1", "gap", 10.1, 10.2)], [e("l1", "gap", 10.1, 10.3)]))).toEqual([["p1", "l1"]]);
    expect(pairs(scoreDetections([e("p1", "gap", 0, 2)], [e("l1", "gap", 1, 3)], { overlapThreshold: 1 / 3 }))).toEqual([["p1", "l1"]]);
  });
  it("tie when they are equally far off, so the id decides", () => {
    const labeled = [e("l1", "click", 1)];
    expect(1.1 - 1).toBeGreaterThan(1 - 0.9);
    expect(pairs(scoreDetections([e("b", "click", 0.9), e("a", "click", 1.1)], labeled))).toEqual([["a", "l1"]]);
    expect(pairs(scoreDetections([e("a", "click", 0.9), e("b", "click", 1.1)], labeled))).toEqual([["a", "l1"]]);
  });
});

it("gives plain JSON and leaves its input alone", () => {
  const predicted = [e("p2", "gap", 2, 11, "t1"), e("p1", "gap", 0, 10, "t1"), e("p3", "click", 5, 6)];
  const labeled = [e("l1", "gap", 0, 10, "t1"), e("l2", "hum", 3, 9), e("l3", "click", 5.1)];
  const before = structuredClone([predicted, labeled]);
  const scores = scoreDetections(predicted, labeled, { cleanTrackIds: ["t1"] });
  expect(JSON.parse(JSON.stringify(scores))).toStrictEqual(scores);
  expect([predicted, labeled]).toEqual(before);
});
