import { describe, expect, it } from "vitest";
import { SCORING_OVERLAP_THRESHOLD, SCORING_TIMING_TOLERANCE_SECONDS, scoreDetections, type DetectionReport, type ScoredEvent } from "./scoring";

const gap = (id: string, start: number, end: number, more: Partial<ScoredEvent> = {}): ScoredEvent =>
  ({ id, category: "gap", interval: { startSeconds: start, endSeconds: end }, ...more });
/** A point in time. */
const click = (id: string, time: number, more: Partial<ScoredEvent> = {}) => gap(id, time, time, { category: "click", ...more });
const pairs = (report: DetectionReport) => report.matches.map((m) => [m.predictedId, m.labeledId]);
/** Whether one prediction matches one label. */
const matches = (predicted: ScoredEvent, labeled: ScoredEvent) => scoreDetections([predicted], [labeled]).matches.length === 1;

describe("the matching rule", () => {
  it("matches a label with a length from half overlap on", () => {
    const label = gap("l", 10, 12);
    expect(scoreDetections([gap("p", 10, 11)], [label]).matches[0]!.iou).toBe(SCORING_OVERLAP_THRESHOLD);
    expect(matches(gap("p", 9, 13), label)).toBe(true);
    expect(matches(gap("p", 10, 10.99), label)).toBe(false);
    expect(matches(gap("p", 9, 13.01), label)).toBe(false);
    expect(matches(gap("p", 12, 14), label)).toBe(false);
  });
  it("matches a point label by the start alone, early or late, up to the tolerance", () => {
    const label = click("l", 10);
    expect(SCORING_TIMING_TOLERANCE_SECONDS).toBe(0.25);
    expect(matches(click("p", 10.25), label)).toBe(true);
    expect(matches(click("p", 9.75), label)).toBe(true);
    expect(matches(click("p", 10.26), label)).toBe(false);
    expect(matches(click("p", 9.74), label)).toBe(false);
    // An event with a length matches it too, and an end before the start makes a point as well.
    const long = gap("p", 10.125, 40, { category: "click" });
    expect(scoreDetections([long], [label]).matches).toEqual([
      { predictedId: "p", labeledId: "l", category: "click", iou: 0, startErrorSeconds: 0.125, endErrorSeconds: 30 },
    ]);
    expect(matches(long, gap("l", 10, 9, { category: "click" }))).toBe(true);
  });
  it("goes by the label's length, not the prediction's", () => {
    expect(matches(gap("p", 10, 10), gap("l", 10, 12))).toBe(false);
  });
  it("needs the same category, and the same recording when both name one", () => {
    const label = gap("l", 0, 1, { trackId: "a" });
    expect(matches(gap("p", 0, 1, { trackId: "a", category: "noise" }), label)).toBe(false);
    expect(matches(gap("p", 0, 1, { trackId: "b" }), label)).toBe(false);
    expect(matches(gap("p", 0, 1, { trackId: "a" }), label)).toBe(true);
    expect(matches(gap("p", 0, 1), label)).toBe(true);
    expect(matches(gap("p", 0, 1, { trackId: "b" }), gap("l", 0, 1))).toBe(true);
  });
  it("can be changed, and the report says which rule it used", () => {
    const predicted = [gap("p1", 0, 9), click("p2", 21)];
    const labeled = [gap("l1", 0, 10), click("l2", 20)];
    expect(pairs(scoreDetections(predicted, labeled))).toEqual([["p1", "l1"]]);
    const changed = scoreDetections(predicted, labeled, { overlapThreshold: 0.95, timingToleranceSeconds: 2 });
    expect(pairs(changed)).toEqual([["p2", "l2"]]);
    expect(changed).toMatchObject({ overlapThreshold: 0.95, timingToleranceSeconds: 2 });
  });
  it("takes exact hits only at a tolerance of 0, and counts them as perfect", () => {
    const predicted = [gap("p0", 0, 9), click("p3", 5.001), click("p2", 5), click("p1", 5)];
    const report = scoreDetections(predicted, [gap("l0", 0, 10), click("l1", 5)], { timingToleranceSeconds: 0 });
    expect(pairs(report)).toEqual([["p1", "l1"], ["p0", "l0"]]); // best first: 1, 0.9
    expect(report.timingToleranceSeconds).toBe(0);
  });
});

describe("one-to-one matching", () => {
  it("counts the best of several detections of one label, and the others as false positives", () => {
    const report = scoreDetections([gap("p1", 0, 6), gap("p2", 0, 9), gap("p3", 1, 9)], [gap("l", 0, 10)]);
    expect(pairs(report)).toEqual([["p2", "l"]]);
    expect(report.classes.gap).toMatchObject({ tp: 1, fp: 2, fn: 0, precision: 1 / 3, recall: 1 });
    expect(report.unmatchedPredictedIds).toEqual(["p1", "p3"]);
  });
  it("lets one detection cover one label only", () => {
    const report = scoreDetections([gap("p", 0, 10)], [gap("l1", 0, 5), gap("l2", 4, 10)]);
    expect(pairs(report)).toEqual([["p", "l2"]]);
    expect(report.classes.gap).toMatchObject({ tp: 1, fp: 0, fn: 1 });
    expect(report.unmatchedLabeledIds).toEqual(["l1"]);
  });
  it("takes the best pair first, even where another pairing would match more", () => {
    // p1 fits both labels and l1 best; p2 fits only l1, and less well.
    const report = scoreDetections([gap("p2", 0, 7), gap("p1", 1, 10)], [gap("l1", 0, 10), gap("l2", 2, 12)]);
    expect(pairs(report)).toEqual([["p1", "l1"]]);
    expect(report.overall).toMatchObject({ tp: 1, fp: 1, fn: 1 });
  });
  it("breaks ties by id as plain text, whatever the order of the input", () => {
    const predicted = ["p2", "p10", "P3"].map((id) => gap(id, 0, 1));
    const labeled = ["l2", "l10"].map((id) => gap(id, 0, 1));
    const expected = [["P3", "l10"], ["p10", "l2"]];
    expect(pairs(scoreDetections(predicted, labeled))).toEqual(expected);
    expect(pairs(scoreDetections([...predicted].reverse(), [...labeled].reverse()))).toEqual(expected);
  });
  it("lists matches best first across categories, and what is left in the order of the input", () => {
    const report = scoreDetections(
      [gap("p5", 90, 91), gap("p1", 0, 6), click("p2", 20.125), gap("p3", 40, 49), click("p4", 70)],
      [click("l9", 60), gap("l1", 0, 10), click("l2", 20), gap("l3", 40, 50), gap("l0", 80, 81)],
    );
    expect(pairs(report)).toEqual([["p3", "l3"], ["p1", "l1"], ["p2", "l2"]]); // 0.9, 0.6, 0.5
    expect(report.unmatchedPredictedIds).toEqual(["p5", "p4"]);
    expect(report.unmatchedLabeledIds).toEqual(["l9", "l0"]);
  });
});

describe("the report", () => {
  it("is plain JSON with the scores of every category and of all of them", () => {
    const report = scoreDetections(
      [gap("p1", 10, 12, { trackId: "a" }), gap("p2", 10.5, 12, { trackId: "a" }), click("p3", 5.125, { trackId: "a" }), gap("p4", 1, 2, { trackId: "clean-1" })],
      [gap("l1", 10, 12, { trackId: "a" }), click("l2", 5, { trackId: "a" }), click("l3", 30, { trackId: "a" })],
      { cleanTrackIds: ["clean-1", "clean-2"] },
    );
    expect(report).toEqual({
      overlapThreshold: 0.5,
      timingToleranceSeconds: 0.25,
      classes: {
        gap: { tp: 1, fp: 2, fn: 0, precision: 1 / 3, recall: 1, f1: expect.closeTo(0.5), timingErrorSeconds: { count: 1, mean: 0, median: 0, max: 0 } },
        click: { tp: 1, fp: 0, fn: 1, precision: 1, recall: 0.5, f1: expect.closeTo(2 / 3), timingErrorSeconds: { count: 1, mean: 0.125, median: 0.125, max: 0.125 } },
      },
      overall: { tp: 2, fp: 2, fn: 1, precision: 0.5, recall: 2 / 3, f1: expect.closeTo(4 / 7), timingErrorSeconds: { count: 2, mean: 0.0625, median: 0.125, max: 0.125 } },
      matches: [
        { predictedId: "p1", labeledId: "l1", category: "gap", iou: 1, startErrorSeconds: 0, endErrorSeconds: 0 },
        { predictedId: "p3", labeledId: "l2", category: "click", iou: 0, startErrorSeconds: 0.125, endErrorSeconds: 0.125 },
      ],
      unmatchedPredictedIds: ["p2", "p4"],
      unmatchedLabeledIds: ["l3"],
      cleanTracks: { count: 2, falsePositives: 1, perTrack: 0.5 },
    });
    expect(JSON.parse(JSON.stringify(report))).toStrictEqual(report);
  });
  it("has null, not 0, where a category has nothing to measure", () => {
    const report = scoreDetections([gap("p1", 0, 1), gap("p2", 5, 6, { category: "noise" })], [gap("l1", 8, 9), click("l2", 3)]);
    const none = { count: 0, mean: null, median: null, max: null };
    expect(report.classes).toEqual({
      gap: { tp: 0, fp: 1, fn: 1, precision: 0, recall: 0, f1: null, timingErrorSeconds: none },
      noise: { tp: 0, fp: 1, fn: 0, precision: 0, recall: null, f1: null, timingErrorSeconds: none }, // no labels
      click: { tp: 0, fp: 0, fn: 1, precision: null, recall: 0, f1: null, timingErrorSeconds: none }, // no detections
    });
  });
  it("has no categories when there is nothing on either side", () => {
    expect(scoreDetections([], [])).toEqual({
      overlapThreshold: 0.5, timingToleranceSeconds: 0.25, classes: {},
      overall: { tp: 0, fp: 0, fn: 0, precision: null, recall: null, f1: null, timingErrorSeconds: { count: 0, mean: null, median: null, max: null } },
      matches: [], unmatchedPredictedIds: [], unmatchedLabeledIds: [], cleanTracks: { count: 0, falsePositives: 0, perTrack: null },
    });
  });
  it("measures timing on the starts of matched events, early and late alike", () => {
    const labeled = [0, 20, 40, 60].map((start, i) => gap(`l${i}`, start, start + 10));
    // 2 late, 0.5 early, 1 late and 0.25 early; the ends are off by other amounts.
    const predicted = [gap("p0", 2, 10), gap("p1", 19.5, 27), gap("p2", 41, 50), gap("p3", 59.75, 70), gap("p4", 90, 99)];
    const report = scoreDetections(predicted, [...labeled, click("l4", 80)]);
    expect(report.classes.gap!.timingErrorSeconds).toEqual({ count: 4, mean: 0.9375, median: 1, max: 2 }); // the upper middle value
    expect(report.overall.timingErrorSeconds).toEqual(report.classes.gap!.timingErrorSeconds);
    expect(report.matches.find((m) => m.predictedId === "p1")).toMatchObject({ startErrorSeconds: 0.5, endErrorSeconds: 3 });
    // The middle of an odd number, sorted as numbers: as text, 10 comes before 9.
    const wide = scoreDetections([10, 109, 211].map((start, i) => gap(`p${i}`, start, 100 * i + 50)), [0, 1, 2].map((i) => gap(`l${i}`, 100 * i, 100 * i + 50)));
    expect(wide.overall.timingErrorSeconds).toEqual({ count: 3, mean: 10, median: 10, max: 11 });
  });
  it("counts unmatched detections on clean recordings only, per recording", () => {
    const predicted = [
      gap("p1", 0, 1, { trackId: "clean" }), click("p2", 5, { trackId: "clean" }),
      gap("p3", 20, 21, { trackId: "clean" }), // matches a label that names no recording
      gap("p4", 40, 41, { trackId: "other" }), gap("p5", 40, 41),
    ];
    const report = scoreDetections(predicted, [gap("l1", 20, 21)], { cleanTrackIds: ["clean", "quiet", "clean", "empty", "still"] });
    expect(report.cleanTracks).toEqual({ count: 4, falsePositives: 2, perTrack: 0.5 });
    expect(scoreDetections(predicted, []).cleanTracks).toEqual({ count: 0, falsePositives: 0, perTrack: null });
  });
  it("takes any category name, and leaves the input alone", () => {
    const names = ["constructor", "__proto__", "toString"];
    const freeze = (events: ScoredEvent[]) => Object.freeze(events.map((event) => Object.freeze(event)));
    const report = scoreDetections(freeze(names.map((category) => gap(`p-${category}`, 3, 4, { category }))), freeze(names.map((category) => gap(`l-${category}`, 3, 4, { category }))));
    expect(Object.keys(report.classes)).toEqual(names);
    expect(Object.values(report.classes).map((score) => score.tp)).toEqual([1, 1, 1]);
  });
});
