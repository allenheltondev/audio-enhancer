import { describe, expect, it } from "vitest";
import { reviewFindings, stepFindingId, type Finding } from "./review";

const clip = (id: string, start: number, end: number, severity: Finding["severity"] = "medium", extra: Partial<Finding> = {}): Finding =>
  ({ id, category: "clipping", severity, interval: { startSeconds: start, endSeconds: end }, ...extra });

describe("filters and sorting", () => {
  const findings: Finding[] = [
    clip("a", 1, 1.5, "high", { evidence: { peak: 0.999 } }),
    { id: "b", category: "pause", severity: "low", interval: { startSeconds: 4, endSeconds: 9 }, evidence: { gap: 5 } },
    clip("c", 1.2, 2, "medium"),
    clip("d", 0.5, 0.8, "high"),
  ];

  it("lists by time by default, ties by id", () => {
    expect(reviewFindings(findings).rows.map((r) => r.id)).toEqual(["d", "a", "c", "b"]);
  });
  it("sorts by severity high, medium, low, then start, then id", () => {
    expect(reviewFindings(findings, { sort: "severity" }).rows.map((r) => r.id)).toEqual(["d", "a", "c", "b"]);
  });
  it("sorts by category, then start", () => {
    expect(reviewFindings(findings, { sort: "category" }).rows.map((r) => r.id)).toEqual(["d", "a", "c", "b"]);
  });
  it("filters by category and severity", () => {
    expect(reviewFindings(findings, { categories: ["pause"] }).rows.map((r) => r.id)).toEqual(["b"]);
    expect(reviewFindings(findings, { severities: ["high"] }).rows.map((r) => r.id)).toEqual(["d", "a"]);
    expect(reviewFindings(findings, { categories: ["clipping"], severities: ["low"] }).rows).toEqual([]);
  });
  it("an empty filter or empty input gives no rows and empty: true", () => {
    expect(reviewFindings(findings, { categories: [] })).toEqual({ rows: [], selectedId: null, empty: true, audition: null });
    expect(reviewFindings([])).toEqual({ rows: [], selectedId: null, empty: true, audition: null });
  });
});

describe("input validation", () => {
  it("drops invalid intervals and keeps the first of duplicate ids", () => {
    const input = [
      clip("ok", 1, 2),
      clip("neg", -1, 2),
      clip("empty", 3, 3),
      clip("backwards", 5, 4),
      clip("nan", Number.NaN, 6),
      clip("inf", 7, Number.POSITIVE_INFINITY),
      clip("dup", 8, 9, "low"),
      clip("dup", 10, 11, "high"),
    ];
    const result = reviewFindings(input);
    expect(result.rows.map((r) => r.id)).toEqual(["ok", "dup"]);
    expect(result.rows[1]!.severity).toBe("low");
  });
  it("does not mutate its inputs", () => {
    const findings = [clip("b", 3, 4), clip("a", 1, 2)];
    const cuts = [{ start: 5, end: 6 }, { start: 2, end: 3 }];
    const inserts = [{ at: 4, duration: 0.5 }, { at: 1, duration: 0.2 }];
    const before = JSON.stringify([findings, cuts, inserts]);
    reviewFindings(findings, { cuts, inserts, sort: "severity", selectedId: "a", durationSeconds: 10 });
    expect(JSON.stringify([findings, cuts, inserts])).toBe(before);
  });
});

describe("edited times", () => {
  // Cut 2-3 (removed 1 s), insert 0.5 s at 5 (after the cut).
  const cuts = [{ start: 2, end: 3 }];
  const inserts = [{ at: 5, duration: 0.5 }];
  it("maps through cuts and inserts while source times stay put", () => {
    const rows = new Map(reviewFindings([
      clip("before", 1, 2.5),
      clip("across", 3.5, 6),
      clip("late", 5.5, 5.8),
      clip("inside", 2.2, 2.8),
    ], { cuts, inserts }).rows.map((r) => [r.id, r]));
    const before = rows.get("before")!;
    const across = rows.get("across")!;
    const late = rows.get("late")!;
    const inside = rows.get("inside")!;
    expect([before.startSeconds, before.endSeconds]).toEqual([1, 2.5]);
    expect([before.editedStartSeconds, before.editedEndSeconds]).toEqual([1, 2]);
    expect([across.startSeconds, across.endSeconds]).toEqual([3.5, 6]);
    expect([across.editedStartSeconds, across.editedEndSeconds]).toEqual([2.5, 5.5]);
    expect(late.editedStartSeconds).toBeCloseTo(5);
    expect(inside.editedStartSeconds).toBeCloseTo(2);
    expect(inside.editedEndSeconds).toBeCloseTo(2);
    expect(inside.durationSeconds).toBeCloseTo(0.6);
  });
  it("sorts the cuts it is given", () => {
    const unsorted = [{ start: 5, end: 6 }, { start: 2, end: 3 }];
    const [row] = reviewFindings([clip("x", 1, 6)], { cuts: unsorted }).rows;
    expect(row!.editedEndSeconds).toBeCloseTo(4);
  });
});

describe("markers", () => {
  it("positions from the zoom, with a 2 px minimum width", () => {
    const [row] = reviewFindings([clip("tiny", 0, 0.01)], { zoom: 40 }).rows;
    expect(row!.marker.leftPx).toBe(0);
    expect(row!.marker.widthPx).toBe(2);
    const [wide] = reviewFindings([clip("w", 1, 1.5)], { zoom: 100 }).rows;
    expect(wide!.marker.leftPx).toBe(100);
    expect(wide!.marker.widthPx).toBeCloseTo(50);
  });
  it("defaults to 40 px per second", () => {
    expect(reviewFindings([clip("w", 2, 3)]).rows[0]!.marker.leftPx).toBe(80);
  });
  it("gives overlapping markers distinct lanes and disjoint markers lane 0", () => {
    const { rows } = reviewFindings([
      clip("a", 1, 1.5),   // px 40-60
      clip("c", 1.2, 2),   // px 48-80, overlaps a
      clip("b", 4, 9),     // px 160-360, clear of both
      clip("e", 1.6, 1.7), // px 64-68: lane 0 is free again (a ends at px 60), so it reuses lane 0
    ]);
    const lanes = Object.fromEntries(rows.map((r) => [r.id, r.marker.lane]));
    expect(lanes).toEqual({ a: 0, c: 1, e: 0, b: 0 });
  });
  it("labels markers with category, severity, range and measurement", () => {
    const [row] = reviewFindings([clip("a", 1, 1.5, "high", { evidence: { peak: 0.999 } })]).rows;
    expect(row!.marker.ariaLabel).toBe("clipping, high severity, 1.00 to 1.50 seconds, peak 0.999");
  });
});

describe("measurement and explanation", () => {
  it("summarizes numeric evidence and passes an explanation through", () => {
    const rows = reviewFindings([
      clip("a", 1, 2, "high", { evidence: { peak: 0.999, label: "x", gap: 1.23456 }, explanation: "Hard clip." }),
      clip("b", 3, 4, "low", { evidence: { note: "none" } }),
      clip("c", 5, 6),
    ]).rows;
    expect(rows[0]!.measurement).toBe("peak 0.999, gap 1.235");
    expect(rows[0]!.explanation).toBe("Hard clip.");
    expect(rows[1]!.measurement).toBeNull();
    expect(rows[2]!.measurement).toBeNull();
  });
  it("generates an explanation when there is none", () => {
    const [row] = reviewFindings([{ id: "p", category: "pause", severity: "medium", interval: { startSeconds: 4, endSeconds: 9 }, evidence: { gap: 5 } }]).rows;
    expect(row!.explanation).toBe("pause: 4.00 to 9.00 s, medium severity; gap 5.");
  });
});

describe("selection and audition", () => {
  const findings = [clip("a", 1, 2), clip("b", 4, 5), clip("c", 0.2, 0.4)];
  it("selects a finding and auditions it with context", () => {
    const result = reviewFindings(findings, { selectedId: "b", durationSeconds: 60 });
    expect(result.selectedId).toBe("b");
    expect(result.rows.map((r) => r.id)).toEqual(["c", "a", "b"]);
    expect(result.rows.map((r) => r.selected)).toEqual([false, false, true]);
    expect(result.audition).toEqual({ startSeconds: 2, endSeconds: 7 });
  });
  it("clamps the audition to the recording", () => {
    expect(reviewFindings(findings, { selectedId: "c", durationSeconds: 60 }).audition).toEqual({ startSeconds: 0, endSeconds: 2.4 });
    expect(reviewFindings(findings, { selectedId: "b", durationSeconds: 5.5 }).audition).toEqual({ startSeconds: 2, endSeconds: 5.5 });
  });
  it("uses the given context", () => {
    expect(reviewFindings(findings, { selectedId: "b", contextSeconds: 0.5 }).audition).toEqual({ startSeconds: 3.5, endSeconds: 5.5 });
    expect(reviewFindings(findings, { selectedId: "b", contextSeconds: 0 }).audition).toEqual({ startSeconds: 4, endSeconds: 5 });
  });
  it("an unknown or filtered-out selection is null, without throwing", () => {
    const unknown = reviewFindings(findings, { selectedId: "zzz" });
    expect(unknown).toMatchObject({ selectedId: null, audition: null });
    expect(unknown.rows.some((r) => r.selected)).toBe(false);
    const filtered = reviewFindings(findings, { selectedId: "a", categories: ["pause"] });
    expect(filtered).toMatchObject({ selectedId: null, audition: null, empty: true });
  });
});

describe("stepFindingId", () => {
  const ids = ["a", "b", "c"];
  it("steps next and previous, wrapping at both ends", () => {
    expect(stepFindingId(ids, "a", "next")).toBe("b");
    expect(stepFindingId(ids, "c", "next")).toBe("a");
    expect(stepFindingId(ids, "a", "previous")).toBe("c");
    expect(stepFindingId(ids, "b", "previous")).toBe("a");
  });
  it("starts at the first going next and the last going previous from an unknown or null current", () => {
    expect(stepFindingId(ids, null, "next")).toBe("a");
    expect(stepFindingId(ids, "zzz", "next")).toBe("a");
    expect(stepFindingId(ids, null, "previous")).toBe("c");
    expect(stepFindingId(ids, undefined, "previous")).toBe("c");
  });
  it("returns null with no ids", () => {
    expect(stepFindingId([], "a", "next")).toBeNull();
    expect(stepFindingId([], null, "previous")).toBeNull();
  });
});
