import { describe, expect, it } from "vitest";
import type { Finding } from "./review";
import { reviewFindings, stepFindingId } from "./review";

const f = (
  id: string,
  startSeconds: number,
  endSeconds: number,
  extra: Partial<Finding> = {},
): Finding => ({
  id,
  category: "noise",
  severity: "medium",
  interval: { startSeconds, endSeconds },
  ...extra,
});

describe("reviewFindings: validation", () => {
  it("drops invalid intervals and duplicate ids, keeping the first", () => {
    const findings = [
      f("a", 1, 2),
      f("a", 3, 4), // duplicate id
      f("b", Number.NaN, 2),
      f("c", 1, Number.POSITIVE_INFINITY),
      f("d", -1, 2),
      f("e", 2, 2),
      f("g", 3, 2),
      f("h", 5, 6),
    ];
    const result = reviewFindings(findings);
    expect(result.rows.map((row) => row.id)).toEqual(["a", "h"]);
  });

  it("does not mutate the input", () => {
    const findings = [f("b", 3, 4), f("a", 1, 2)];
    const snapshot = JSON.parse(JSON.stringify(findings));
    reviewFindings(findings, { sort: "time" });
    expect(findings).toEqual(snapshot);
  });

  it("reports empty input and fully filtered results", () => {
    expect(reviewFindings([])).toEqual({ rows: [], selectedId: null, empty: true, audition: null });
    const result = reviewFindings([f("a", 1, 2)], { categories: ["click"] });
    expect(result.rows).toEqual([]);
    expect(result.empty).toBe(true);
  });
});

describe("reviewFindings: filtering", () => {
  const findings = [
    f("a", 1, 2, { category: "noise", severity: "low" }),
    f("b", 3, 4, { category: "click", severity: "high" }),
    f("c", 5, 6, { category: "noise", severity: "high" }),
  ];

  it("filters by category", () => {
    const result = reviewFindings(findings, { categories: ["noise"] });
    expect(result.rows.map((row) => row.id)).toEqual(["a", "c"]);
  });

  it("filters by severity", () => {
    const result = reviewFindings(findings, { severities: ["high"] });
    expect(result.rows.map((row) => row.id)).toEqual(["b", "c"]);
  });

  it("combines category and severity filters", () => {
    const result = reviewFindings(findings, { categories: ["noise"], severities: ["high"] });
    expect(result.rows.map((row) => row.id)).toEqual(["c"]);
  });
});

describe("reviewFindings: sorting", () => {
  const findings = [
    f("c", 5, 6, { severity: "low", category: "pause" }),
    f("a", 1, 2, { severity: "high", category: "noise" }),
    f("b", 3, 4, { severity: "medium", category: "click" }),
  ];

  it("sorts by time by default, ties by id", () => {
    expect(reviewFindings(findings).rows.map((row) => row.id)).toEqual(["a", "b", "c"]);
    const tied = [f("b", 1, 2), f("a", 1, 3)];
    expect(reviewFindings(tied).rows.map((row) => row.id)).toEqual(["a", "b"]);
  });

  it("sorts by severity: high, medium, low, ties by start then id", () => {
    expect(reviewFindings(findings, { sort: "severity" }).rows.map((row) => row.id)).toEqual(["a", "b", "c"]);
    const tied = [
      f("b", 3, 4, { severity: "high" }),
      f("a", 1, 2, { severity: "high" }),
      f("c", 1, 5, { severity: "high" }),
    ];
    expect(reviewFindings(tied, { sort: "severity" }).rows.map((row) => row.id)).toEqual(["a", "c", "b"]);
  });

  it("sorts by category, then time, then id", () => {
    expect(reviewFindings(findings, { sort: "category" }).rows.map((row) => row.id)).toEqual(["b", "a", "c"]);
  });
});

describe("reviewFindings: rows", () => {
  it("computes durations and edited times through cuts and inserts", () => {
    const result = reviewFindings([f("a", 3, 5)], {
      cuts: [{ start: 1, end: 2 }],
      inserts: [{ at: 4, duration: 0.5 }],
    });
    const row = result.rows[0]!;
    expect(row.durationSeconds).toBe(2);
    expect(row.startSeconds).toBe(3);
    expect(row.endSeconds).toBe(5);
    // 3 -> 2 (one second cut before it), 5 -> 4.5 (cut minus one second, insert at 4 adds 0.5)
    expect(row.editedStartSeconds).toBe(2);
    expect(row.editedEndSeconds).toBeCloseTo(4.5);
  });

  it("summarizes numeric evidence as the measurement", () => {
    const peak = reviewFindings([f("a", 1, 2, { evidence: 0.75 })]);
    expect(peak.rows[0]!.measurement).toBe("0.75");
    const gap = reviewFindings([f("a", 1, 2, { evidence: { peak: -12.5, gap: 1.25 } })]);
    expect(gap.rows[0]!.measurement).toBe("peak -12.5, gap 1.25");
    const none = reviewFindings([f("a", 1, 3.5)]);
    expect(none.rows[0]!.measurement).toBe("2.50s");
  });

  it("passes through a supplied explanation and generates one otherwise", () => {
    const explained = reviewFindings([f("a", 1, 2, { explanation: "A click at 1s." })]);
    expect(explained.rows[0]!.explanation).toBe("A click at 1s.");
    const generated = reviewFindings([f("a", 1, 3, { severity: "high", category: "noise" })]);
    expect(generated.rows[0]!.explanation).toBe("high noise lasting 2.00s");
  });
});

describe("reviewFindings: markers", () => {
  it("places markers at source time and zoom, with a 2px minimum width", () => {
    const result = reviewFindings([f("a", 1, 1.01), f("b", 10, 12)], { zoom: 40 });
    expect(result.rows[0]!.marker.leftPx).toBe(40);
    expect(result.rows[0]!.marker.widthPx).toBe(2);
    expect(result.rows[1]!.marker.leftPx).toBe(400);
    expect(result.rows[1]!.marker.widthPx).toBe(80);
  });

  it("puts overlapping markers in distinct lanes and disjoint ones in lane 0", () => {
    const result = reviewFindings([
      f("a", 0, 10),
      f("b", 5, 15), // overlaps a
      f("c", 12, 20), // overlaps b, disjoint from a
      f("d", 30, 40), // disjoint from all
    ]);
    const lanes = Object.fromEntries(result.rows.map((row) => [row.id, row.marker.lane]));
    expect(lanes).toEqual({ a: 0, b: 1, c: 0, d: 0 });
  });

  it("builds an aria label from severity, category and times", () => {
    const result = reviewFindings([f("a", 1.5, 2.25, { severity: "high", category: "click" })]);
    expect(result.rows[0]!.marker.ariaLabel).toBe("high click from 1.50s to 2.25s");
  });
});

describe("reviewFindings: selection and audition", () => {
  const findings = [f("a", 1, 2), f("b", 10, 12)];

  it("marks the selected row and auditions the interval plus context", () => {
    const result = reviewFindings(findings, { selectedId: "b", contextSeconds: 2, durationSeconds: 20 });
    expect(result.selectedId).toBe("b");
    expect(result.rows.map((row) => row.selected)).toEqual([false, true]);
    expect(result.audition).toEqual({ startSeconds: 8, endSeconds: 14 });
  });

  it("clamps the audition to the recording", () => {
    const result = reviewFindings([f("a", 1, 2)], { selectedId: "a", contextSeconds: 5, durationSeconds: 10 });
    expect(result.audition).toEqual({ startSeconds: 0, endSeconds: 7 });
    const end = reviewFindings([f("a", 8, 9)], { selectedId: "a", contextSeconds: 5, durationSeconds: 10 });
    expect(end.audition).toEqual({ startSeconds: 3, endSeconds: 10 });
  });

  it("selects nothing for an unknown or filtered-out id, without throwing", () => {
    const unknown = reviewFindings(findings, { selectedId: "zzz" });
    expect(unknown.selectedId).toBeNull();
    expect(unknown.audition).toBeNull();
    expect(unknown.rows.every((row) => !row.selected)).toBe(true);
    const filtered = reviewFindings(findings, { selectedId: "b", severities: ["low"] });
    expect(filtered.selectedId).toBeNull();
    expect(filtered.audition).toBeNull();
  });

  it("auditions without an upper clamp when no duration is given", () => {
    const result = reviewFindings([f("a", 1, 2)], { selectedId: "a", contextSeconds: 5 });
    expect(result.audition).toEqual({ startSeconds: 0, endSeconds: 7 });
  });
});

describe("stepFindingId", () => {
  const ids = ["a", "b", "c"];

  it("steps forward and backward, wrapping both ways", () => {
    expect(stepFindingId(ids, "a", "next")).toBe("b");
    expect(stepFindingId(ids, "b", "next")).toBe("c");
    expect(stepFindingId(ids, "c", "next")).toBe("a");
    expect(stepFindingId(ids, "a", "previous")).toBe("c");
    expect(stepFindingId(ids, "c", "previous")).toBe("b");
  });

  it("starts at the first id for next and the last for previous when current is unknown or missing", () => {
    expect(stepFindingId(ids, null, "next")).toBe("a");
    expect(stepFindingId(ids, undefined, "next")).toBe("a");
    expect(stepFindingId(ids, "zzz", "next")).toBe("a");
    expect(stepFindingId(ids, null, "previous")).toBe("c");
    expect(stepFindingId(ids, "zzz", "previous")).toBe("c");
  });

  it("returns null for an empty list", () => {
    expect(stepFindingId([], null, "next")).toBeNull();
    expect(stepFindingId([], "a", "previous")).toBeNull();
  });
});
