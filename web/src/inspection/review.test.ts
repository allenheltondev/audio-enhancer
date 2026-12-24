import { describe, expect, it } from "vitest";
import { reviewFindings, stepFindingId, type Finding } from "./review";

const f = (id: string, start: number, end: number, extra: Partial<Finding> = {}): Finding =>
  ({ id, category: "clip", severity: "low", interval: { startSeconds: start, endSeconds: end }, ...extra });

describe("reviewFindings", () => {
  it("is empty for no findings or a filter that matches none", () => {
    expect(reviewFindings([])).toMatchObject({ rows: [], empty: true, selectedId: null, audition: null });
    expect(reviewFindings([f("a", 0, 1)], { categories: ["hum"] }).empty).toBe(true);
  });
  it("sorts by time, severity (ties by start then id) and category", () => {
    const list = [f("c", 5, 6, { severity: "high" }), f("b", 1, 2, { severity: "medium", category: "a" }), f("a", 1, 2, { severity: "high" })];
    expect(reviewFindings(list).rows.map((r) => r.id)).toEqual(["a", "b", "c"]);
    expect(reviewFindings(list, { sort: "severity" }).rows.map((r) => r.id)).toEqual(["a", "c", "b"]);
    expect(reviewFindings(list, { sort: "category" }).rows.map((r) => r.id)).toEqual(["b", "a", "c"]);
  });
  it("filters by category and severity", () => {
    const list = [f("a", 0, 1, { severity: "high" }), f("b", 2, 3, { category: "hum" })];
    expect(reviewFindings(list, { severities: ["high"] }).rows.map((r) => r.id)).toEqual(["a"]);
    expect(reviewFindings(list, { categories: ["hum"] }).rows.map((r) => r.id)).toEqual(["b"]);
  });
  it("drops invalid intervals and duplicate ids without mutating input", () => {
    const list = [f("a", 0, 1), f("a", 3, 4), f("n", NaN, 1), f("e", 2, 2), f("neg", -1, 1)];
    const copy = structuredClone(list);
    const { rows } = reviewFindings(list);
    expect(rows.map((r) => r.id)).toEqual(["a"]);
    expect(rows[0]!.startSeconds).toBe(0);
    expect(list).toEqual(copy);
  });
  it("places markers by zoom with a 2px minimum and separate lanes for overlaps", () => {
    const { rows } = reviewFindings([f("a", 0, 2), f("b", 1, 3), f("c", 2, 2.01), f("d", 10, 11)], { zoom: 100 });
    const m = Object.fromEntries(rows.map((r) => [r.id, r.marker]));
    expect(m.a).toMatchObject({ leftPx: 0, widthPx: 200, lane: 0 });
    expect(m.b!.lane).toBe(1);
    expect(m.c).toMatchObject({ widthPx: 2, lane: 0 });
    expect(m.d!.lane).toBe(0);
    expect(m.a!.ariaLabel).toContain("clip");
    expect(reviewFindings([f("a", 1, 2)]).rows[0]!.marker.leftPx).toBe(40);
  });
  it("maps to edited time through cuts and inserts without shifting source time", () => {
    const [row] = reviewFindings([f("a", 5, 6)], { cuts: [{ start: 1, end: 3 }], inserts: [{ at: 4, duration: 0.5 }] }).rows;
    expect(row).toMatchObject({ startSeconds: 5, endSeconds: 6, editedStartSeconds: 3.5, editedEndSeconds: 4.5 });
  });
  it("selects and auditions with context clamped to the audio", () => {
    const list = [f("a", 0.5, 1), f("b", 9, 9.5, { category: "hum" })];
    expect(reviewFindings(list, { selectedId: "a", durationSeconds: 10 }).audition).toEqual({ startSeconds: 0, endSeconds: 3 });
    const r = reviewFindings(list, { selectedId: "b", durationSeconds: 10, contextSeconds: 1 });
    expect(r.audition).toEqual({ startSeconds: 8, endSeconds: 10 });
    expect(r.rows.find((x) => x.selected)!.id).toBe("b");
  });
  it("ignores an unknown or filtered-out selection", () => {
    const list = [f("a", 0, 1), f("b", 2, 3, { category: "hum" })];
    expect(reviewFindings(list, { selectedId: "zzz" })).toMatchObject({ selectedId: null, audition: null });
    expect(reviewFindings(list, { selectedId: "a", categories: ["hum"] })).toMatchObject({ selectedId: null, audition: null });
  });
  it("summarizes numeric evidence and passes explanations through", () => {
    const [row] = reviewFindings([f("a", 0, 1.5, { evidence: { peakDb: -0.5, note: "x" }, explanation: "Too loud." })]).rows;
    expect(row!.measurement).toBe("peakDb -0.5, 1.5 s");
    expect(row!.explanation).toBe("Too loud.");
    expect(reviewFindings([f("a", 0, 1)]).rows[0]!.explanation).not.toBe("");
  });
});

describe("stepFindingId", () => {
  const ids = ["a", "b", "c"];
  it("wraps in both directions", () => {
    expect(stepFindingId(ids, "c", "next")).toBe("a");
    expect(stepFindingId(ids, "a", "previous")).toBe("c");
    expect(stepFindingId(ids, "a", "next")).toBe("b");
  });
  it("starts at an end for unknown or null current, and is null when empty", () => {
    expect(stepFindingId(ids, null, "next")).toBe("a");
    expect(stepFindingId(ids, "x", "previous")).toBe("c");
    expect(stepFindingId([], "a", "next")).toBeNull();
  });
});
