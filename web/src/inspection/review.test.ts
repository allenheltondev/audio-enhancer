// Review findings: rows, sorting, filters, selection and audition, marker geometry and lanes, edited
// times through cuts and inserts, measurements and explanations, and stepping between findings.
import { describe, expect, it } from "vitest";
import { reviewFindings, stepFindingId, type ReviewFinding } from "./review";

const finding = (id: string, start: number, end: number, extra: Partial<ReviewFinding> = {}): ReviewFinding => ({
  id, category: "click", severity: "low", interval: { startSeconds: start, endSeconds: end }, ...extra,
});

const a = finding("a", 1.0, 1.25);
const b = finding("b", 3.0, 3.5, { category: "clip", severity: "high" });
const c = finding("c", 0.5, 0.6, { severity: "medium" });

describe("rows", () => {
  it("are sorted by time by default, with source times and durations", () => {
    const { rows, empty, selectedId, audition } = reviewFindings([a, b, c]);
    expect(rows.map((row) => row.id)).toEqual(["c", "a", "b"]);
    expect(rows[1]).toMatchObject({
      id: "a", category: "click", severity: "low", startSeconds: 1, endSeconds: 1.25, durationSeconds: 0.25,
      editedStartSeconds: 1, editedEndSeconds: 1.25, selected: false, channel: null,
    });
    expect(empty).toBe(false);
    expect(selectedId).toBeNull();
    expect(audition).toBeNull();
  });
  it("sort by severity, high first, ties by start then id", () => {
    const d = finding("d", 0.2, 0.3, { severity: "high" });
    const e = finding("e", 3.0, 3.1, { severity: "high" });
    const rows = reviewFindings([a, b, c, d, e], { sort: "severity" }).rows;
    expect(rows.map((row) => row.id)).toEqual(["d", "b", "e", "c", "a"]);
  });
  it("sort by category, then start", () => {
    const rows = reviewFindings([a, b, c], { sort: "category" }).rows;
    expect(rows.map((row) => row.id)).toEqual(["c", "a", "b"]);
  });
  it("drop invalid intervals and keep the first of duplicate ids", () => {
    const rows = reviewFindings([
      finding("nan", Number.NaN, 2),
      finding("inf", 1, Number.POSITIVE_INFINITY),
      finding("backwards", 2, 1),
      finding("empty", 2, 2),
      finding("negative", -1, 1),
      finding("zero", 0, 0.5),
      finding("a", 1, 2, { explanation: "first" }),
      finding("a", 5, 6, { explanation: "second" }),
    ], { sort: "time" }).rows;
    expect(rows.map((row) => row.id)).toEqual(["zero", "a"]);
    expect(rows[1]).toMatchObject({ startSeconds: 1, explanation: "first" });
  });
  it("do not mutate the input", () => {
    const input = [a, b, c, finding("nan", Number.NaN, 1)];
    const before = structuredClone(input);
    reviewFindings(input, { sort: "severity", selectedId: "b", cuts: [{ start: 1, end: 2 }], inserts: [{ at: 4, duration: 1 }] });
    expect(input).toEqual(before);
    expect(input.map((f) => f.id)).toEqual(["a", "b", "c", "nan"]);
  });
});

describe("filters", () => {
  it("keep only the given categories and severities", () => {
    expect(reviewFindings([a, b, c], { categories: ["clip"] }).rows.map((row) => row.id)).toEqual(["b"]);
    expect(reviewFindings([a, b, c], { severities: ["low", "medium"] }).rows.map((row) => row.id)).toEqual(["c", "a"]);
  });
  it("an empty filter keeps nothing, which is reported as empty", () => {
    const result = reviewFindings([a, b, c], { categories: [] });
    expect(result).toEqual({ rows: [], selectedId: null, empty: true, audition: null });
  });
  it("a selection that is filtered out is not selected", () => {
    const result = reviewFindings([a, b, c], { categories: ["click"], selectedId: "b", durationSeconds: 10 });
    expect(result.selectedId).toBeNull();
    expect(result.audition).toBeNull();
    expect(result.rows.some((row) => row.selected)).toBe(false);
  });
});

describe("selection and audition", () => {
  const far = finding("far", 5, 6);
  it("auditions the interval with 2 s of context on each side by default", () => {
    const result = reviewFindings([far, a], { selectedId: "far", durationSeconds: 60 });
    expect(result.selectedId).toBe("far");
    expect(result.audition).toEqual({ startSeconds: 3, endSeconds: 8 });
    expect(result.rows.find((row) => row.id === "far")!.selected).toBe(true);
    expect(result.rows.filter((row) => row.selected)).toHaveLength(1);
  });
  it("clamps the audition to the recording", () => {
    expect(reviewFindings([a], { selectedId: "a", durationSeconds: 60 }).audition).toEqual({ startSeconds: 0, endSeconds: 3.25 });
    expect(reviewFindings([far], { selectedId: "far", durationSeconds: 7 }).audition).toEqual({ startSeconds: 3, endSeconds: 7 });
    expect(reviewFindings([far], { selectedId: "far", durationSeconds: 5.5 }).audition).toEqual({ startSeconds: 3, endSeconds: 5.5 });
  });
  it("does not clamp the end when the duration is unknown", () => {
    expect(reviewFindings([far], { selectedId: "far" }).audition).toEqual({ startSeconds: 3, endSeconds: 8 });
  });
  it("uses the given context", () => {
    expect(reviewFindings([far], { selectedId: "far", contextSeconds: 0.5 }).audition).toEqual({ startSeconds: 4.5, endSeconds: 6.5 });
    expect(reviewFindings([far], { selectedId: "far", contextSeconds: 0 }).audition).toEqual({ startSeconds: 5, endSeconds: 6 });
    expect(reviewFindings([far], { selectedId: "far", contextSeconds: -1 }).audition).toEqual({ startSeconds: 3, endSeconds: 8 });
  });
  it("an unknown selection gives no selection and no audition, without throwing", () => {
    expect(() => reviewFindings([a, b], { selectedId: "nope", durationSeconds: 10 })).not.toThrow();
    const result = reviewFindings([a, b], { selectedId: "nope", durationSeconds: 10 });
    expect(result).toMatchObject({ selectedId: null, audition: null });
    expect(result.rows.every((row) => !row.selected)).toBe(true);
  });
  it("a selection that is an invalid finding is unknown", () => {
    expect(reviewFindings([finding("x", 2, 1)], { selectedId: "x" })).toMatchObject({ selectedId: null, audition: null });
  });
});

describe("markers", () => {
  it("place the marker by zoom, default 40 px per second", () => {
    const row = reviewFindings([finding("m", 2.5, 3.0)]).rows[0]!;
    expect(row.marker).toMatchObject({ leftPx: 100, widthPx: 20, lane: 0 });
  });
  it("use the given zoom", () => {
    const row = reviewFindings([finding("m", 2.5, 3.0)], { zoom: 100 }).rows[0]!;
    expect(row.marker).toMatchObject({ leftPx: 250, widthPx: 50 });
  });
  it("fall back to the default for an unusable zoom", () => {
    expect(reviewFindings([finding("m", 2.5, 3.0)], { zoom: 0 }).rows[0]!.marker.leftPx).toBe(100);
    expect(reviewFindings([finding("m", 2.5, 3.0)], { zoom: Number.NaN }).rows[0]!.marker.widthPx).toBe(20);
  });
  it("are at least 2 px wide", () => {
    expect(reviewFindings([finding("tiny", 1, 1.01)]).rows[0]!.marker.widthPx).toBe(2);
  });
  it("give overlapping findings distinct lanes, assigned greedily by time", () => {
    const rows = reviewFindings([
      finding("x", 0, 5),
      finding("y", 1, 2),
      finding("z", 1.5, 3),
      finding("w", 6, 7),
    ], { sort: "time" }).rows;
    const lanes = Object.fromEntries(rows.map((row) => [row.id, row.marker.lane]));
    expect(lanes).toEqual({ x: 0, y: 1, z: 2, w: 0 });
  });
  it("let disjoint findings reuse lane 0, and touching ones do not overlap", () => {
    const rows = reviewFindings([finding("p", 0, 1), finding("q", 1, 2), finding("r", 2, 3)]).rows;
    expect(rows.map((row) => row.marker.lane)).toEqual([0, 0, 0]);
  });
  it("lanes do not depend on the sort order", () => {
    const input = [finding("x", 0, 5), finding("y", 1, 2)];
    const byTime = reviewFindings(input, { sort: "time" }).rows.map((row) => row.marker.lane);
    const byCategory = reviewFindings(input, { sort: "category" }).rows.map((row) => row.marker.lane);
    expect(byTime).toEqual([0, 1]);
    expect(byCategory).toEqual([0, 1]);
  });
  it("carry an aria label with the category, severity and times", () => {
    const row = reviewFindings([finding("m", 2.5, 3.0, { category: "clipping", severity: "high", channel: 2 })]).rows[0]!;
    expect(row.marker.ariaLabel).toBe("High severity clipping from 2.5 to 3 seconds, channel 2");
  });
});

describe("edited times", () => {
  it("map through cuts while the source times stay put", () => {
    const row = reviewFindings([finding("m", 4, 5)], { cuts: [{ start: 1, end: 3 }] }).rows[0]!;
    expect(row.startSeconds).toBe(4);
    expect(row.endSeconds).toBe(5);
    expect(row.editedStartSeconds).toBe(2);
    expect(row.editedEndSeconds).toBe(3);
  });
  it("map a finding inside a cut to where the cut was", () => {
    const row = reviewFindings([finding("m", 1.5, 2.5)], { cuts: [{ start: 1, end: 3 }] }).rows[0]!;
    expect(row.editedStartSeconds).toBe(1);
    expect(row.editedEndSeconds).toBe(1);
  });
  it("move a finding that starts where an added pause is by the pause", () => {
    const row = reviewFindings([finding("m", 4, 5)], { inserts: [{ at: 4, duration: 0.5 }] }).rows[0]!;
    expect(row.editedStartSeconds).toBe(4.5);
    expect(row.editedEndSeconds).toBe(5.5);
  });
  it("combine cuts and added pauses", () => {
    const row = reviewFindings([finding("m", 6, 7)], {
      cuts: [{ start: 1, end: 3 }],
      inserts: [{ at: 5, duration: 0.25 }],
    }).rows[0]!;
    expect(row.editedStartSeconds).toBe(6 - 2 + 0.25);
  });
  it("ignore an added pause that sits inside a cut", () => {
    const row = reviewFindings([finding("m", 4, 5)], {
      cuts: [{ start: 1, end: 3 }],
      inserts: [{ at: 2, duration: 0.5 }],
    }).rows[0]!;
    expect(row.editedStartSeconds).toBe(2);
  });
  it("accept cuts in any order, and count overlapping cuts once", () => {
    const row = reviewFindings([finding("m", 6, 7)], {
      cuts: [{ start: 4, end: 5 }, { start: 1, end: 2 }],
    }).rows[0]!;
    expect(row.editedStartSeconds).toBe(4);
    const overlapping = reviewFindings([finding("m", 5, 6)], {
      cuts: [{ start: 1, end: 3 }, { start: 2, end: 4 }],
    }).rows[0]!;
    expect(overlapping.editedStartSeconds).toBe(2);
  });
});

describe("measurement and explanation", () => {
  it("summarizes the numeric evidence and leaves out the rest", () => {
    const row = reviewFindings([finding("m", 1, 2, { evidence: { peakDb: -3.2, gapSeconds: 1.8, label: "x", bad: Number.NaN } })]).rows[0]!;
    expect(row.measurement).toBe("peak db -3.2, gap seconds 1.8");
  });
  it("falls back to the duration when there is no numeric evidence", () => {
    expect(reviewFindings([a]).rows[0]!.measurement).toBe("0.25 s");
  });
  it("passes an explanation through", () => {
    expect(reviewFindings([finding("m", 1, 2, { explanation: "Clipped at the peak." })]).rows[0]!.explanation).toBe("Clipped at the peak.");
  });
  it("generates an explanation when there is none", () => {
    expect(reviewFindings([a]).rows[0]!.explanation).toBe("Click, low severity, from 1 to 1.25 s.");
    expect(reviewFindings([finding("m", 1, 2, { explanation: "   " })]).rows[0]!.explanation).toBe("Click, low severity, from 1 to 2 s.");
    expect(reviewFindings([finding("m", 1, 2, { evidence: { peakDb: -3.2 } })]).rows[0]!.explanation)
      .toBe("Click, low severity, from 1 to 2 s. Measured peak db -3.2.");
  });
});

describe("empty results", () => {
  it("are reported for empty input, with or without a selection", () => {
    expect(reviewFindings([])).toEqual({ rows: [], selectedId: null, empty: true, audition: null });
    expect(reviewFindings([], { selectedId: "a", durationSeconds: 10 })).toEqual({ rows: [], selectedId: null, empty: true, audition: null });
  });
  it("are reported when every finding is invalid", () => {
    expect(reviewFindings([finding("x", 2, 1)])).toMatchObject({ rows: [], empty: true });
  });
});

describe("stepFindingId", () => {
  const ids = ["a", "b", "c"];
  it("moves to the next and previous id", () => {
    expect(stepFindingId(ids, "a", "next")).toBe("b");
    expect(stepFindingId(ids, "b", "previous")).toBe("a");
  });
  it("wraps at both ends", () => {
    expect(stepFindingId(ids, "c", "next")).toBe("a");
    expect(stepFindingId(ids, "a", "previous")).toBe("c");
  });
  it("starts at the first id going next, or the last going previous, from an unknown or null current", () => {
    expect(stepFindingId(ids, null, "next")).toBe("a");
    expect(stepFindingId(ids, undefined, "previous")).toBe("c");
    expect(stepFindingId(ids, "zz", "next")).toBe("a");
    expect(stepFindingId(ids, "zz", "previous")).toBe("c");
  });
  it("gives null for no ids", () => {
    expect(stepFindingId([], "a", "next")).toBeNull();
    expect(stepFindingId([], null, "previous")).toBeNull();
  });
  it("stays on the only id", () => {
    expect(stepFindingId(["a"], "a", "next")).toBe("a");
    expect(stepFindingId(["a"], "a", "previous")).toBe("a");
  });
  it("steps through the rows of reviewFindings", () => {
    const { rows } = reviewFindings([a, b, c]);
    const order = rows.map((row) => row.id);
    expect(stepFindingId(order, order[0]!, "next")).toBe("a");
    expect(stepFindingId(order, order[2]!, "next")).toBe("c");
  });
});
