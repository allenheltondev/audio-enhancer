import { describe, expect, it } from "vitest";
import { reviewFindings, stepFindingId, type Finding } from "./review";

const f = (id: string, s: number, e: number, extra: Partial<Finding> = {}): Finding =>
  ({ id, category: "pause", severity: "low", interval: { startSeconds: s, endSeconds: e }, ...extra });

describe("reviewFindings", () => {
  it("sorts by time, severity (ties by start then id) and category", () => {
    const list = [f("b", 5, 6, { severity: "high" }), f("a", 5, 6, { severity: "high" }), f("c", 1, 2, { severity: "medium", category: "clip" }), f("d", 0, 1)];
    expect(reviewFindings(list).rows.map((r) => r.id)).toEqual(["d", "c", "a", "b"]);
    expect(reviewFindings(list, { sort: "severity" }).rows.map((r) => r.id)).toEqual(["a", "b", "c", "d"]);
    expect(reviewFindings(list, { sort: "category" }).rows.map((r) => r.id)).toEqual(["c", "d", "a", "b"]);
  });
  it("filters and reports empty", () => {
    const list = [f("a", 0, 1), f("b", 2, 3, { category: "clip", severity: "high" })];
    expect(reviewFindings(list, { categories: ["clip"] }).rows.map((r) => r.id)).toEqual(["b"]);
    expect(reviewFindings(list, { severities: ["medium"] })).toMatchObject({ rows: [], empty: true });
    expect(reviewFindings([])).toMatchObject({ rows: [], empty: true, selectedId: null, audition: null });
  });
  it("drops invalid intervals and duplicate ids without mutating input", () => {
    const list = [f("a", 0, 1), f("a", 3, 4), f("n", -1, 1), f("z", 2, 2), f("x", 0, NaN)];
    const copy = JSON.stringify(list);
    expect(reviewFindings(list).rows.map((r) => [r.id, r.startSeconds])).toEqual([["a", 0]]);
    expect(JSON.stringify(list)).toBe(copy);
  });
  it("lays markers out by zoom with lanes for overlaps", () => {
    const { rows } = reviewFindings([f("a", 0, 2), f("b", 1, 3), f("c", 2, 4), f("d", 10, 10.01)], { zoom: 100 });
    const m = Object.fromEntries(rows.map((r) => [r.id, r.marker]));
    expect(m.a).toMatchObject({ leftPx: 0, widthPx: 200, lane: 0 });
    expect(m.b!.lane).toBe(1);
    expect(m.c!.lane).toBe(0);
    expect(m.d).toMatchObject({ leftPx: 1000, widthPx: 2, lane: 0 });
    expect(reviewFindings([f("a", 1, 2)]).rows[0]!.marker.leftPx).toBe(40);
  });
  it("maps edited times through cuts and inserts, leaving source times", () => {
    const [r] = reviewFindings([f("a", 10, 12)], { cuts: [{ startSeconds: 2, endSeconds: 5 }], inserts: [{ atSeconds: 8, durationSeconds: 1 }] }).rows as [ReturnType<typeof reviewFindings>["rows"][number]];
    expect([r.startSeconds, r.endSeconds]).toEqual([10, 12]);
    expect([r.editedStartSeconds, r.editedEndSeconds]).toEqual([8, 10]);
    const [inside] = reviewFindings([f("a", 3, 7)], { cuts: [{ startSeconds: 2, endSeconds: 5 }] }).rows as [ReturnType<typeof reviewFindings>["rows"][number]];
    expect([inside.editedStartSeconds, inside.editedEndSeconds]).toEqual([2, 4]);
  });
  it("summarizes evidence and explains", () => {
    const [a, b] = reviewFindings([f("a", 0, 1, { evidence: { peak: -0.5, gap: 1.25 }, explanation: "Clipped." }), f("b", 2, 4)]).rows as [ReturnType<typeof reviewFindings>["rows"][number], ReturnType<typeof reviewFindings>["rows"][number]];
    expect(a.measurement).toBe("peak -0.5, gap 1.25");
    expect(a.explanation).toBe("Clipped.");
    expect(b.measurement).toBe("2 s");
    expect(b.explanation).toContain("pause");
  });
  it("selects with context clamped, and ignores unknown or filtered ids", () => {
    const list = [f("a", 1, 2), f("b", 9, 10, { category: "clip" })];
    const r = reviewFindings(list, { selectedId: "a", durationSeconds: 10 });
    expect(r.selectedId).toBe("a");
    expect(r.rows[0]!.selected).toBe(true);
    expect(r.audition).toEqual({ startSeconds: 0, endSeconds: 4 });
    expect(reviewFindings(list, { selectedId: "b", durationSeconds: 10, contextSeconds: 5 }).audition).toEqual({ startSeconds: 4, endSeconds: 10 });
    expect(reviewFindings(list, { selectedId: "nope" })).toMatchObject({ selectedId: null, audition: null });
    expect(reviewFindings(list, { selectedId: "b", categories: ["pause"] })).toMatchObject({ selectedId: null, audition: null });
  });
});

describe("stepFindingId", () => {
  const ids = ["a", "b", "c"];
  it("wraps both ways", () => {
    expect(stepFindingId(ids, "c", "next")).toBe("a");
    expect(stepFindingId(ids, "a", "previous")).toBe("c");
    expect(stepFindingId(ids, "a", "next")).toBe("b");
  });
  it("starts at an end for unknown or null, and is null when empty", () => {
    expect(stepFindingId(ids, null, "next")).toBe("a");
    expect(stepFindingId(ids, "zz", "previous")).toBe("c");
    expect(stepFindingId([], "a", "next")).toBeNull();
  });
});
