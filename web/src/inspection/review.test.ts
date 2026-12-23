import { describe, expect, it } from "vitest";
import { reviewFindings, stepFindingId, type Finding } from "./review";

const f = (id: string, category: string, severity: Finding["severity"], start: number, end: number, extra: Partial<Finding> = {}): Finding =>
  ({ id, category, severity, interval: { startSeconds: start, endSeconds: end }, ...extra });

// Source-time intervals: a [1.2, 1.8] high gap, d [1.5, 2.0] high clipping (overlaps a), b [4, 4.5] medium, c [9, 10] low.
const findings: Finding[] = [
  f("b", "clipping", "medium", 4, 4.5),
  f("a", "gap", "high", 1.2, 1.8, { evidence: { gapSeconds: 0.6 } }),
  f("c", "noise", "low", 9, 10),
  f("d", "clipping", "high", 1.5, 2.0, { evidence: { peakDb: -0.2 }, explanation: "Clipped peak" }),
];
const ids = (result: ReturnType<typeof reviewFindings>) => result.rows.map((row) => row.id);

describe("sorting", () => {
  it("sorts by time by default, then id", () => {
    expect(ids(reviewFindings(findings))).toEqual(["a", "d", "b", "c"]);
    expect(ids(reviewFindings(findings, { sort: "time" }))).toEqual(["a", "d", "b", "c"]);
  });
  it("sorts by severity high, medium, low, with ties by start then id", () => {
    expect(ids(reviewFindings(findings, { sort: "severity" }))).toEqual(["a", "d", "b", "c"]);
    const tied = [f("z", "x", "low", 2, 3), f("m", "x", "low", 2, 3), f("y", "x", "low", 1, 2)];
    expect(ids(reviewFindings(tied, { sort: "severity" }))).toEqual(["y", "m", "z"]);
  });
  it("sorts by category, then start, then id", () => {
    expect(ids(reviewFindings(findings, { sort: "category" }))).toEqual(["d", "b", "a", "c"]);
  });
});

describe("filters", () => {
  it("keeps the listed categories and severities", () => {
    expect(ids(reviewFindings(findings, { categories: ["clipping"] }))).toEqual(["d", "b"]);
    expect(ids(reviewFindings(findings, { severities: ["high"] }))).toEqual(["a", "d"]);
    expect(ids(reviewFindings(findings, { categories: ["clipping"], severities: ["medium"] }))).toEqual(["b"]);
  });
  it("an empty filter keeps nothing and reports empty", () => {
    const result = reviewFindings(findings, { categories: [] });
    expect(result).toEqual({ rows: [], selectedId: null, empty: true, audition: null });
  });
  it("a filter that matches nothing reports empty, and a selection in it is dropped", () => {
    const result = reviewFindings(findings, { categories: ["nothing"], selectedId: "a" });
    expect(result).toEqual({ rows: [], selectedId: null, empty: true, audition: null });
  });
  it("empty input is empty", () => {
    expect(reviewFindings([])).toEqual({ rows: [], selectedId: null, empty: true, audition: null });
    expect(reviewFindings([]).empty).toBe(true);
    expect(reviewFindings(findings).empty).toBe(false);
  });
});

describe("validation", () => {
  it("drops invalid intervals", () => {
    const bad = [
      f("neg", "x", "low", -1, 2),
      f("backwards", "x", "low", 3, 2),
      f("empty", "x", "low", 3, 3),
      f("nan", "x", "low", Number.NaN, 4),
      f("inf", "x", "low", 1, Number.POSITIVE_INFINITY),
      f("ok", "x", "low", 0, 1),
    ];
    expect(ids(reviewFindings(bad))).toEqual(["ok"]);
  });
  it("keeps the first of duplicate ids, ignoring malformed copies", () => {
    const dup = [
      f("same", "x", "low", 5, 6),
      f("same", "x", "high", 1, 2),
      f("other", "x", "low", 7, 8),
    ];
    const result = reviewFindings(dup, { sort: "time" });
    expect(result.rows.map((row) => [row.id, row.startSeconds])).toEqual([["same", 5], ["other", 7]]);
    const shadow = [f("id", "x", "low", -1, 0), f("id", "x", "low", 2, 3)];
    expect(reviewFindings(shadow).rows.map((row) => row.startSeconds)).toEqual([2]);
  });
  it("does not change its inputs", () => {
    const input = structuredClone(findings);
    const cuts = [{ start: 1, end: 2 }, { start: 0.5, end: 0.6 }]; // unsorted on purpose
    const inserts = [{ at: 4, duration: 0.5 }, { at: 1.5, duration: 0.2 }];
    const snapshot = { input: structuredClone(input), cuts: structuredClone(cuts), inserts: structuredClone(inserts) };
    reviewFindings(input, { sort: "severity", cuts, inserts, selectedId: "a", categories: ["gap", "clipping"], durationSeconds: 5 });
    expect(input).toEqual(snapshot.input);
    expect(cuts).toEqual(snapshot.cuts);
    expect(inserts).toEqual(snapshot.inserts);
  });
});

describe("rows", () => {
  it("passes through or generates an explanation and a measurement", () => {
    const rows = reviewFindings(findings).rows;
    expect(rows.find((row) => row.id === "d")!.explanation).toBe("Clipped peak");
    expect(rows.find((row) => row.id === "b")!.explanation).toBe("Medium clipping finding from 4.00 s to 4.50 s.");
    expect(rows.find((row) => row.id === "a")!.measurement).toBe("gapSeconds: 0.6");
    expect(rows.find((row) => row.id === "d")!.measurement).toBe("peakDb: -0.2");
    expect(rows.find((row) => row.id === "b")!.measurement).toBeNull();
  });
  it("ignores non-numeric evidence in the measurement", () => {
    const [row] = reviewFindings([f("e", "x", "low", 1, 2, { evidence: { label: "loud", peak: Number.NaN } })]).rows;
    expect(row!.measurement).toBeNull();
  });
  it("gives source times, duration and the row shape", () => {
    const [row] = reviewFindings([f("a", "gap", "high", 1.2, 1.8)]).rows;
    expect(row).toEqual({
      id: "a",
      category: "gap",
      severity: "high",
      startSeconds: 1.2,
      endSeconds: 1.8,
      durationSeconds: expect.closeTo(0.6, 10),
      editedStartSeconds: 1.2,
      editedEndSeconds: 1.8,
      measurement: null,
      explanation: "High gap finding from 1.20 s to 1.80 s.",
      selected: false,
      marker: { leftPx: 48, widthPx: expect.closeTo(24, 10), lane: 0, ariaLabel: "high severity gap finding from 1.20 s to 1.80 s" },
    });
  });
});

describe("edited times through cuts and inserts", () => {
  it("collapses a finding inside a cut to where the cut was", () => {
    const [row] = reviewFindings([f("a", "gap", "high", 1.2, 1.8)], { cuts: [{ start: 1, end: 2 }] }).rows;
    expect(row!.editedStartSeconds).toBeCloseTo(1.0);
    expect(row!.editedEndSeconds).toBeCloseTo(1.0);
    expect(row!.startSeconds).toBe(1.2); // source time never shifts
  });
  it("shifts a finding after a cut by the cut's length", () => {
    const [row] = reviewFindings([f("b", "clipping", "medium", 4, 4.5)], { cuts: [{ start: 1, end: 2 }] }).rows;
    expect(row!.editedStartSeconds).toBeCloseTo(3);
    expect(row!.editedEndSeconds).toBeCloseTo(3.5);
  });
  it("adds inserted pauses before a finding that starts at or after them", () => {
    const [row] = reviewFindings([f("b", "clipping", "medium", 4, 4.5)], {
      cuts: [{ start: 1, end: 2 }],
      inserts: [{ at: 4, duration: 0.5 }],
    }).rows;
    expect(row!.editedStartSeconds).toBeCloseTo(3.5);
    expect(row!.editedEndSeconds).toBeCloseTo(4.0);
  });
  it("ignores an insert strictly inside a cut, as the editor does", () => {
    const [row] = reviewFindings([f("a", "gap", "high", 1.2, 1.8)], {
      cuts: [{ start: 1, end: 2 }],
      inserts: [{ at: 1.5, duration: 0.5 }],
    }).rows;
    expect(row!.editedStartSeconds).toBeCloseTo(1.0);
  });
});

describe("marker geometry and lanes", () => {
  it("scales x and width by zoom, defaulting to 40 px per second", () => {
    const [row] = reviewFindings([f("a", "gap", "high", 2, 3)]).rows;
    expect(row!.marker.leftPx).toBe(80);
    expect(row!.marker.widthPx).toBe(40);
    const [zoomed] = reviewFindings([f("a", "gap", "high", 2, 3)], { zoom: 100 }).rows;
    expect(zoomed!.marker.leftPx).toBe(200);
    expect(zoomed!.marker.widthPx).toBe(100);
  });
  it("gives a very short finding at least 2 px", () => {
    const [row] = reviewFindings([f("tick", "click", "low", 5, 5.01)]).rows;
    expect(row!.marker.widthPx).toBe(2);
  });
  it("gives overlapping markers distinct lanes, and disjoint markers lane 0", () => {
    const result = reviewFindings(findings);
    const lane = Object.fromEntries(result.rows.map((row) => [row.id, row.marker.lane]));
    expect(lane).toEqual({ a: 0, d: 1, b: 0, c: 0 });
  });
  it("reuses the lowest free lane as markers end", () => {
    const three = [f("x", "k", "low", 0, 3), f("y", "k", "low", 1, 2), f("z", "k", "low", 2.5, 4), f("w", "k", "low", 4.5, 5)];
    const lane = Object.fromEntries(reviewFindings(three).rows.map((row) => [row.id, row.marker.lane]));
    expect(lane).toEqual({ x: 0, y: 1, z: 1, w: 0 });
  });
  it("labels the marker for assistive technology", () => {
    const [row] = reviewFindings([f("d", "clipping", "high", 1.5, 2.0, { evidence: { peakDb: -0.2 } })]).rows;
    expect(row!.marker.ariaLabel).toBe("high severity clipping finding from 1.50 s to 2.00 s. peakDb: -0.2");
  });
});

describe("selection and audition", () => {
  it("selects a row and auditions its interval with context", () => {
    const result = reviewFindings(findings, { selectedId: "b", durationSeconds: 20 });
    expect(result.selectedId).toBe("b");
    expect(result.rows.find((row) => row.id === "b")!.selected).toBe(true);
    expect(result.rows.filter((row) => row.selected)).toHaveLength(1);
    expect(result.audition).toEqual({ startSeconds: 2, endSeconds: 6.5 });
  });
  it("clamps the audition to the recording", () => {
    const near = reviewFindings(findings, { selectedId: "d", durationSeconds: 3 });
    expect(near.audition).toEqual({ startSeconds: 0, endSeconds: 3 });
    const end = reviewFindings([f("c", "noise", "low", 9, 10)], { selectedId: "c", durationSeconds: 10.5 });
    expect(end.audition).toEqual({ startSeconds: 7, endSeconds: 10.5 });
  });
  it("uses the given context, and clamps at 0 with no duration given", () => {
    expect(reviewFindings(findings, { selectedId: "c", contextSeconds: 0.5 }).audition).toEqual({ startSeconds: 8.5, endSeconds: 10.5 });
    expect(reviewFindings(findings, { selectedId: "a" }).audition).toEqual({ startSeconds: 0, endSeconds: 3.8 });
  });
  it("an unknown selectedId selects nothing and does not throw", () => {
    const result = reviewFindings(findings, { selectedId: "nope" });
    expect(result.selectedId).toBeNull();
    expect(result.audition).toBeNull();
    expect(result.rows.some((row) => row.selected)).toBe(false);
  });
  it("a selection filtered out selects nothing", () => {
    const result = reviewFindings(findings, { selectedId: "d", categories: ["gap"] });
    expect(result.selectedId).toBeNull();
    expect(result.audition).toBeNull();
    expect(result.rows.map((row) => row.id)).toEqual(["a"]);
  });
});

describe("zoom and options", () => {
  it("ignores a non-positive or non-finite zoom and uses the default", () => {
    expect(reviewFindings([f("a", "gap", "high", 2, 3)], { zoom: 0 }).rows[0]!.marker.leftPx).toBe(80);
    expect(reviewFindings([f("a", "gap", "high", 2, 3)], { zoom: Number.NaN }).rows[0]!.marker.leftPx).toBe(80);
  });
});

describe("stepFindingId", () => {
  const order = ["a", "d", "b", "c"];
  it("steps forward and back through the ids", () => {
    expect(stepFindingId(order, "a", "next")).toBe("d");
    expect(stepFindingId(order, "d", "previous")).toBe("a");
  });
  it("wraps at both ends", () => {
    expect(stepFindingId(order, "c", "next")).toBe("a");
    expect(stepFindingId(order, "a", "previous")).toBe("c");
  });
  it("starts at the first id going next, and the last going previous, from an unknown or null current", () => {
    expect(stepFindingId(order, null, "next")).toBe("a");
    expect(stepFindingId(order, "missing", "next")).toBe("a");
    expect(stepFindingId(order, null, "previous")).toBe("c");
    expect(stepFindingId(order, undefined, "previous")).toBe("c");
  });
  it("is null with no ids", () => {
    expect(stepFindingId([], "a", "next")).toBeNull();
    expect(stepFindingId([], null, "previous")).toBeNull();
  });
  it("stays on the only id", () => {
    expect(stepFindingId(["only"], "only", "next")).toBe("only");
    expect(stepFindingId(["only"], "only", "previous")).toBe("only");
  });
});
