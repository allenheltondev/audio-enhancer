import { describe, expect, it } from "vitest";
import { reviewFindings, stepFindingId, type Finding } from "./review";

const f = (id: string, s: number, e: number, extra: Partial<Finding> = {}): Finding => ({
  id, category: "clipping", severity: "low", interval: { startSeconds: s, endSeconds: e }, ...extra,
});

describe("reviewFindings", () => {
  it("sorts by time, severity and category", () => {
    const list = [f("a", 5, 6, { severity: "low" }), f("b", 1, 2, { severity: "high", category: "pause" }), f("c", 3, 4, { severity: "high" })];
    expect(reviewFindings(list).rows.map((r) => r.id)).toEqual(["b", "c", "a"]);
    expect(reviewFindings(list, { sort: "severity" }).rows.map((r) => r.id)).toEqual(["b", "c", "a"]);
    expect(reviewFindings(list, { sort: "category" }).rows.map((r) => r.id)).toEqual(["c", "a", "b"]);
  });
  it("filters and reports empty results", () => {
    const list = [f("a", 1, 2), f("b", 3, 4, { category: "pause", severity: "high" })];
    expect(reviewFindings(list, { categories: ["pause"] }).rows.map((r) => r.id)).toEqual(["b"]);
    expect(reviewFindings(list, { severities: ["medium"] })).toMatchObject({ rows: [], empty: true });
    expect(reviewFindings([]).empty).toBe(true);
  });
  it("lays markers out by zoom with lanes", () => {
    const r = reviewFindings([f("a", 1, 3), f("b", 2, 2.01), f("c", 3, 4)], { zoom: 100 }).rows;
    expect(r[0]?.marker).toMatchObject({ leftPx: 100, widthPx: 200, lane: 0 });
    expect(r[1]?.marker).toMatchObject({ widthPx: 2, lane: 1 });
    expect(r[2]?.marker.lane).toBe(0);
    expect(reviewFindings([f("a", 1, 2)]).rows[0]?.marker.widthPx).toBe(40);
  });
  it("maps through cuts and inserts without moving source times", () => {
    const r = reviewFindings([f("a", 10, 12)], { cuts: [{ startSeconds: 2, endSeconds: 5 }], inserts: [{ atSeconds: 8, durationSeconds: 1 }] }).rows[0];
    expect(r).toMatchObject({ startSeconds: 10, endSeconds: 12, editedStartSeconds: 8, editedEndSeconds: 10 });
  });
  it("auditions the selection with clamped context", () => {
    const res = reviewFindings([f("a", 1, 9)], { selectedId: "a", durationSeconds: 10 });
    expect(res.audition).toEqual({ startSeconds: 0, endSeconds: 10 });
    expect(res.rows[0]?.selected).toBe(true);
    const gone = reviewFindings([f("a", 1, 2, { category: "x" })], { selectedId: "a", categories: ["y"] });
    expect(gone).toMatchObject({ selectedId: null, audition: null });
    expect(reviewFindings([f("a", 1, 2)], { selectedId: "zz" }).audition).toBeNull();
  });
  it("drops invalid and duplicate findings without mutating input", () => {
    const list = [f("a", 1, 2), f("a", 5, 6), f("b", 3, 3), f("c", -1, 2), f("d", NaN, 2)];
    const copy = JSON.stringify(list);
    expect(reviewFindings(list).rows.map((r) => [r.id, r.startSeconds])).toEqual([["a", 1]]);
    expect(JSON.stringify(list)).toBe(copy);
  });
  it("summarizes evidence and explains", () => {
    const r = reviewFindings([f("a", 1, 2, { evidence: { peakDb: -0.5 } }), f("b", 3, 4, { explanation: "Why" })]).rows;
    expect(r[0]?.measurement).toContain("peakDb -0.5 dB");
    expect(r[0]?.explanation).not.toBe("");
    expect(r[1]?.explanation).toBe("Why");
  });
});

describe("stepFindingId", () => {
  const ids = ["a", "b", "c"];
  it("wraps both ways", () => {
    expect(stepFindingId(ids, "c", "next")).toBe("a");
    expect(stepFindingId(ids, "a", "previous")).toBe("c");
    expect(stepFindingId(ids, "a", "next")).toBe("b");
  });
  it("starts at the ends for unknown current", () => {
    expect(stepFindingId(ids, null, "next")).toBe("a");
    expect(stepFindingId(ids, "zz", "previous")).toBe("c");
    expect(stepFindingId([], "a", "next")).toBeNull();
  });
});
