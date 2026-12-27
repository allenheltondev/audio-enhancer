import { describe, expect, it } from "vitest";
import {
  SCORING_OVERLAP_THRESHOLD, SCORING_TIMING_TOLERANCE_SECONDS, scoreDetections, type ScoredInterval, type ScoringReport,
} from "./scoring";

const at = (id: string, startSeconds: number, endSeconds: number, extra: { category?: string; trackId?: string } = {}): ScoredInterval =>
  ({ id, category: "silence", interval: { startSeconds, endSeconds }, ...extra });
/** Who matched whom, in the order they were accepted. */
const pairs = (report: ScoringReport) => report.matches.map((match) => `${match.predictedId}-${match.labeledId}`);
const NOTHING_TIMED = { count: 0, mean: null, median: null, max: null };

describe("matching intervals", () => {
  it("takes half an overlap, by the fixed rule it reports back", () => {
    const label = at("l", 10, 20);
    const half = scoreDetections([at("p", 10, 15)], [label]);
    expect(half).toMatchObject({ overlapThreshold: 0.5, timingToleranceSeconds: 0.25, matches: [{ iou: 0.5 }] });
    expect([SCORING_OVERLAP_THRESHOLD, SCORING_TIMING_TOLERANCE_SECONDS]).toEqual([0.5, 0.25]);
    expect(scoreDetections([at("p", 10, 14.9)], [label]).matches).toEqual([]);
    expect(scoreDetections([at("p", 30, 40)], [label]).matches).toEqual([]);
    // The overlap is of what the two cover together: a prediction three times too long is not a find.
    expect(scoreDetections([at("p", 0, 30)], [label]).matches).toEqual([]);
  });

  it("can be asked for another rule", () => {
    const report = scoreDetections([at("p", 10, 14), at("click", 31, 31)], [at("l", 10, 20), at("m", 30, 30)],
      { overlapThreshold: 0.4, timingToleranceSeconds: 1 });
    expect(report).toMatchObject({ overlapThreshold: 0.4, timingToleranceSeconds: 1 });
    expect(pairs(report)).toEqual(["p-l", "click-m"]);
    expect(scoreDetections([at("p", 10, 15)], [at("l", 10, 20)], { overlapThreshold: 0.51 }).matches).toEqual([]);
  });

  it("matches a duplicated detection once; the rest are false positives", () => {
    const report = scoreDetections([at("late", 11, 20), at("best", 10, 19.5), at("early", 8, 20)], [at("l", 10, 20)]);
    expect(pairs(report)).toEqual(["best-l"]);
    expect(report.unmatchedPredictedIds).toEqual(["late", "early"]);
    expect(report.overall).toMatchObject({ tp: 1, fp: 2, fn: 0, precision: 1 / 3, recall: 1, f1: 0.5 });
  });

  it("lets one prediction find only one defect", () => {
    const report = scoreDetections([at("both", 10, 20)], [at("l2", 15, 20), at("l1", 10, 15)]);
    expect(pairs(report)).toEqual(["both-l1"]);
    expect(report.unmatchedLabeledIds).toEqual(["l2"]);
    expect(report.overall).toMatchObject({ tp: 1, fp: 0, fn: 1 });
  });

  it("takes the best pairs first, whatever order they come in", () => {
    // "shifted" fits l1 better than l2, but "exact" fits l1 best, which leaves l2 for "shifted".
    const predicted = [at("shifted", 2, 12), at("exact", 0, 10)];
    const labeled = [at("l1", 0, 10), at("l2", 5, 15)];
    for (const [p, l] of [[predicted, labeled], [[...predicted].reverse(), [...labeled].reverse()]] as const) {
      expect(pairs(scoreDetections(p, l))).toEqual(["exact-l1", "shifted-l2"]);
    }
  });

  it("breaks ties by the prediction's id, then the label's, as text", () => {
    const report = scoreDetections([at("p2", 0, 1), at("p10", 0, 1), at("p1", 0, 1)], [at("l9", 0, 1), at("l10", 0, 1)]);
    expect(pairs(report)).toEqual(["p1-l10", "p10-l9"]);
    expect(report.unmatchedPredictedIds).toEqual(["p2"]);
    expect(pairs(scoreDetections([at("b", 0, 1), at("a", 5, 6)], [at("l1", 0, 1), at("l2", 5, 6)]))).toEqual(["a-l2", "b-l1"]);
  });

  it("does not let floating-point noise decide", () => {
    // Exactly half of 0.6-0.8, but 0.7 - 0.6 comes out under 0.1.
    expect(pairs(scoreDetections([at("p", 0.6, 0.7)], [at("l", 0.6, 0.8)]))).toEqual(["p-l"]);
    // Exactly 0.25 s away, but 0.55 - 0.3 comes out over it.
    expect(pairs(scoreDetections([at("p", 0.55, 0.6)], [at("click", 0.3, 0.3)]))).toEqual(["p-click"]);
    // Both cover 8/10 of the label, wherever it is, so the ids decide.
    for (let s = 0; s < 100; s++) {
      const [start, end] = [s / 10, (s + 10) / 10];
      const report = scoreDetections([at("b", start, (s + 8) / 10), at("a", (s + 2) / 10, end)], [at("l", start, end)]);
      expect(pairs(report), `at ${start} s`).toEqual(["a-l"]);
    }
  });

  it("keeps categories apart, and tracks when both sides name one", () => {
    expect(scoreDetections([at("p", 0, 1, { category: "noise" })], [at("l", 0, 1)]).matches).toEqual([]);
    const a = { trackId: "a" };
    expect(scoreDetections([at("p", 0, 1, a)], [at("l", 0, 1, { trackId: "b" })]).matches).toEqual([]);
    expect(pairs(scoreDetections([at("p", 0, 1, a)], [at("l", 0, 1, a)]))).toEqual(["p-l"]);
    expect(pairs(scoreDetections([at("p", 0, 1, a)], [at("l", 0, 1)]))).toEqual(["p-l"]);
    expect(pairs(scoreDetections([at("p", 0, 1)], [at("l", 0, 1, a)]))).toEqual(["p-l"]);
    const none = { trackId: null as unknown as undefined }; // how a JSON file may say it has none
    expect(pairs(scoreDetections([at("p", 0, 1, none)], [at("l", 0, 1, a)]))).toEqual(["p-l"]);
  });

  it("scores labels against themselves as perfect", () => {
    const labels = [at("a", 0, 1), at("b", 0.5, 1.5), at("click", 3, 3, { category: "click" })];
    expect(scoreDetections(labels, labels).overall).toMatchObject({ tp: 3, fp: 0, fn: 0, precision: 1, recall: 1, f1: 1 });
  });
});

describe("matching point events", () => {
  it("goes by the start alone, up to the tolerance", () => {
    const click = at("click", 5, 5);
    expect(scoreDetections([at("p", 5.25, 9)], [click]).matches).toEqual(
      [{ predictedId: "p", labeledId: "click", category: "silence", iou: 0, startErrorSeconds: 0.25, endErrorSeconds: 4 }]);
    expect(pairs(scoreDetections([at("p", 4.75, 4.75)], [click]))).toEqual(["p-click"]);
    expect(scoreDetections([at("p", 5.26, 5.3)], [click]).matches).toEqual([]);
    expect(scoreDetections([at("p", 4, 6)], [click]).matches).toEqual([]); // around it, but it starts too early
  });

  it("takes the closest start first", () => {
    const report = scoreDetections([at("a", 5.2, 5.2), at("b", 4.9, 4.9), at("c", 5, 5)], [at("click", 5, 5), at("clack", 5.1, 5.1)]);
    expect(pairs(report)).toEqual(["c-click", "a-clack"]);
    expect(report.unmatchedPredictedIds).toEqual(["b"]);
  });

  it("is up to the label: a point predicted inside a labeled interval does not overlap it", () => {
    expect(scoreDetections([at("p", 5, 5)], [at("l", 5, 6)]).matches).toEqual([]);
  });

  it("can ask for the exact time", () => {
    const report = scoreDetections([at("b", 5, 5), at("a", 5.01, 5.01)], [at("click", 5, 5)], { timingToleranceSeconds: 0 });
    expect(pairs(report)).toEqual(["b-click"]);
  });
});

describe("the report", () => {
  it("has a score per category and one over them all", () => {
    const report = scoreDetections(
      [at("s1", 0, 10), at("s2", 20, 30), at("s3", 40, 50), at("n1", 0, 10, { category: "noise" })],
      [at("s1", 0, 10), at("s2", 20, 30), at("n1", 0, 10, { category: "noise" }), at("n2", 60, 70, { category: "noise" })]);
    expect(report.classes).toMatchObject({
      noise: { tp: 1, fp: 0, fn: 1, precision: 1, recall: 0.5, f1: 2 / 3 },
      silence: { tp: 2, fp: 1, fn: 0, precision: 2 / 3, recall: 1, f1: 0.8 },
    });
    expect(report.overall).toMatchObject({ tp: 3, fp: 1, fn: 1, precision: 0.75, recall: 0.75, f1: 0.75 });
    expect(report.unmatchedPredictedIds).toEqual(["s3"]);
    expect(report.unmatchedLabeledIds).toEqual(["n2"]);
  });

  it("says null, not 0, for what an empty class cannot tell", () => {
    const { classes, overall } = scoreDetections([at("p", 0, 1, { category: "noise" })], [at("l", 0, 1)]);
    expect(classes).toEqual({
      noise: { tp: 0, fp: 1, fn: 0, precision: 0, recall: null, f1: null, timingErrorSeconds: NOTHING_TIMED }, // never labeled
      silence: { tp: 0, fp: 0, fn: 1, precision: null, recall: 0, f1: null, timingErrorSeconds: NOTHING_TIMED }, // never predicted
    });
    // Both sides have something here, all of it wrong: 0 is measured, and F1 would divide by it.
    expect(overall).toEqual({ tp: 0, fp: 1, fn: 1, precision: 0, recall: 0, f1: null, timingErrorSeconds: NOTHING_TIMED });
  });

  it("is empty for no input", () => {
    expect(scoreDetections([], [])).toEqual({
      overlapThreshold: 0.5, timingToleranceSeconds: 0.25, classes: {},
      overall: { tp: 0, fp: 0, fn: 0, precision: null, recall: null, f1: null, timingErrorSeconds: NOTHING_TIMED },
      matches: [], unmatchedPredictedIds: [], unmatchedLabeledIds: [], cleanTracks: { count: 0, falsePositives: 0, perTrack: null },
    });
  });

  it("measures how far off the starts are, early or late, and not the ends", () => {
    const report = scoreDetections(
      [at("late", 110, 200), at("early", 291, 390), at("near", 502, 600), at("n", 1, 11, { category: "noise" })],
      [at("l1", 100, 200), at("l2", 300, 400), at("l3", 500, 600), at("n", 0, 10, { category: "noise" })]);
    expect(report.matches.find((match) => match.predictedId === "early")).toMatchObject({ startErrorSeconds: 9, endErrorSeconds: 10 });
    expect(report.classes.silence!.timingErrorSeconds).toEqual({ count: 3, mean: 7, median: 9, max: 10 });
    expect(report.classes.noise!.timingErrorSeconds).toEqual({ count: 1, mean: 1, median: 1, max: 1 });
    // 1, 2, 9, 10: an even count has two in the middle, and the upper one is the median.
    expect(report.overall.timingErrorSeconds).toEqual({ count: 4, mean: 5.5, median: 9, max: 10 });
  });

  it("counts the false positives on clean tracks", () => {
    const predicted = [
      at("fp1", 0, 1, { trackId: "clean" }), at("fp2", 5, 6, { trackId: "clean" }),
      at("found", 10, 11, { trackId: "clean" }), // matches the label that names no track
      at("elsewhere", 0, 1, { trackId: "noisy" }), at("nowhere", 20, 21),
    ];
    const count = (cleanTrackIds?: string[]) => scoreDetections(predicted, [at("l", 10, 11)], { cleanTrackIds }).cleanTracks;
    expect(count(["clean", "quiet", "clean", "still", "hushed"])).toEqual({ count: 4, falsePositives: 2, perTrack: 0.5 });
    expect(count(["quiet"])).toEqual({ count: 1, falsePositives: 0, perTrack: 0 });
    expect(count()).toEqual({ count: 0, falsePositives: 0, perTrack: null });
  });

  it("is plain JSON: what was not computed is null in the file too", () => {
    const report = scoreDetections(
      [at("p", 0, 1), at("q", 5.1, 5.2, { category: "click" }), at("r", 0, 1, { category: "noise", trackId: "clean" })],
      [at("l", 0, 1), at("click", 5, 5, { category: "click" }), at("m", 0, 1, { category: "repetition" })], { cleanTrackIds: ["clean"] });
    expect(Object.keys(report.classes)).toEqual(["click", "noise", "repetition", "silence"]);
    expect(JSON.parse(JSON.stringify(report))).toStrictEqual(report);
  });
});
