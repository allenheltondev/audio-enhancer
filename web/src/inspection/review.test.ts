import { describe, expect, it } from "vitest";
import type { Cut, Insert } from "../api/types";
import {
  DEFAULT_CONTEXT_SECONDS,
  DEFAULT_REVIEW_ZOOM,
  MIN_MARKER_WIDTH_PX,
  reviewFindings,
  stepFindingId,
  type Finding,
} from "./review";

const f = (
  id: string,
  category: string,
  severity: Finding["severity"],
  startSeconds: number,
  endSeconds: number,
  extra: Partial<Finding> = {},
): Finding => ({ id, category, severity, interval: { startSeconds, endSeconds }, ...extra });

describe("reviewFindings", () => {
  describe("validation", () => {
    it("drops invalid intervals: non-finite, end <= start, start < 0", () => {
      const result = reviewFindings([
        f("ok", "cut", "high", 1, 2),
        f("nan", "cut", "high", NaN, 2),
        f("inf", "cut", "high", 1, Infinity),
        f("equal", "cut", "high", 2, 2),
        f("backwards", "cut", "high", 3, 2),
        f("negative", "cut", "high", -1, 2),
      ]);
      expect(result.rows.map((row) => row.id)).toEqual(["ok"]);
    });

    it("drops duplicate ids, keeping the first", () => {
      const result = reviewFindings([
        f("a", "cut", "high", 1, 2),
        f("a", "pause", "low", 3, 4),
        f("b", "cut", "medium", 5, 6),
      ]);
      expect(result.rows.map((row) => row.id)).toEqual(["a", "b"]);
      expect(result.rows[0]!.category).toBe("cut");
    });

    it("does not mutate the input", () => {
      const findings = [f("a", "cut", "high", 1, 2), f("b", "pause", "low", 3, 4)];
      const snapshot = JSON.parse(JSON.stringify(findings));
      reviewFindings(findings, { sort: "severity" });
      expect(findings).toEqual(snapshot);
    });
  });

  describe("filtering", () => {
    const findings = [
      f("a", "cut", "high", 1, 2),
      f("b", "pause", "medium", 3, 4),
      f("c", "noise", "low", 5, 6),
    ];

    it("filters by category", () => {
      const result = reviewFindings(findings, { categories: ["cut", "pause"] });
      expect(result.rows.map((row) => row.id)).toEqual(["a", "b"]);
    });

    it("filters by severity", () => {
      const result = reviewFindings(findings, { severities: ["high", "medium"] });
      expect(result.rows.map((row) => row.id)).toEqual(["a", "b"]);
    });

    it("combines category and severity filters", () => {
      const result = reviewFindings(findings, { categories: ["cut", "pause"], severities: ["high"] });
      expect(result.rows.map((row) => row.id)).toEqual(["a"]);
    });

    it("an empty filter list matches nothing", () => {
      expect(reviewFindings(findings, { categories: [] }).empty).toBe(true);
      expect(reviewFindings(findings, { severities: [] }).empty).toBe(true);
    });
  });

  describe("sorting", () => {
    const findings = [
      f("c", "noise", "low", 5, 6),
      f("a", "cut", "high", 3, 4),
      f("b", "pause", "medium", 1, 2),
    ];

    it("sorts by time by default", () => {
      const result = reviewFindings(findings);
      expect(result.rows.map((row) => row.id)).toEqual(["b", "a", "c"]);
    });

    it("sorts by severity: high > medium > low, ties by start then id", () => {
      const result = reviewFindings(findings, { sort: "severity" });
      expect(result.rows.map((row) => row.id)).toEqual(["a", "b", "c"]);

      const tied = reviewFindings([
        f("z", "cut", "high", 5, 6),
        f("a", "cut", "high", 1, 2),
        f("m", "cut", "high", 1, 3),
      ], { sort: "severity" });
      expect(tied.rows.map((row) => row.id)).toEqual(["a", "m", "z"]);
    });

    it("sorts by category, then by time", () => {
      const result = reviewFindings(findings, { sort: "category" });
      // categories: "cut" (a), "noise" (c), "pause" (b) — alphabetical
      expect(result.rows.map((row) => row.id)).toEqual(["a", "c", "b"]);
    });
  });

  describe("rows", () => {
    it("computes duration and maps source times to edited time through cuts and inserts", () => {
      const cuts: Cut[] = [{ start: 1, end: 2 }];
      const inserts: Insert[] = [{ at: 3, duration: 0.5 }];
      const result = reviewFindings([f("a", "cut", "high", 1.5, 4)], { cuts, inserts });
      const row = result.rows[0]!;
      expect(row.durationSeconds).toBe(2.5);
      // 1.5 is inside the cut [1,2], so it maps to the cut's start (1) minus... toEditedTime maps a
      // time inside a cut to where the cut was: 1.5 -> 1.5 - (1.5 - 1) = 1
      expect(row.editedStartSeconds).toBe(1);
      // 4 is past the cut (removes 1s) and past the insert at 3 (adds 0.5s)
      expect(row.editedEndSeconds).toBe(4 - 1 + 0.5);
      // source times never shift
      expect(row.startSeconds).toBe(1.5);
      expect(row.endSeconds).toBe(4);
    });

    it("summarizes numeric evidence in the measurement", () => {
      const result = reviewFindings([
        f("a", "cut", "high", 1, 2, { evidence: -12.5 }),
        f("b", "pause", "medium", 3, 4.8, { evidence: { peak: -6.02, gap: 1.8 } }),
        f("c", "noise", "low", 5, 6, { evidence: [0.1, 0.2] }),
        f("d", "other", "low", 7, 8),
      ]);
      expect(result.rows.find((row) => row.id === "a")!.measurement).toBe("-12.5");
      expect(result.rows.find((row) => row.id === "b")!.measurement).toBe("peak: -6.02, gap: 1.8");
      expect(result.rows.find((row) => row.id === "c")!.measurement).toBe("0.1, 0.2");
      expect(result.rows.find((row) => row.id === "d")!.measurement).toBe("1.00s");
    });

    it("passes through a given explanation and generates one otherwise", () => {
      const result = reviewFindings([
        f("a", "cut", "high", 1, 2, { explanation: "Removed a cough" }),
        f("b", "pause", "low", 3, 4),
      ]);
      expect(result.rows.find((row) => row.id === "a")!.explanation).toBe("Removed a cough");
      expect(result.rows.find((row) => row.id === "b")!.explanation).toBe("pause (low) at 3.00s");
    });
  });

  describe("markers", () => {
    it("positions markers from the zoom, with a minimum width of 2px", () => {
      const result = reviewFindings(
        [f("a", "cut", "high", 1, 2), f("b", "cut", "high", 10, 10.01)],
        { zoom: 100 },
      );
      const a = result.rows.find((row) => row.id === "a")!;
      const b = result.rows.find((row) => row.id === "b")!;
      expect(a.marker.leftPx).toBe(100);
      expect(a.marker.widthPx).toBe(100);
      expect(b.marker.leftPx).toBe(1000);
      expect(b.marker.widthPx).toBe(MIN_MARKER_WIDTH_PX);
    });

    it("uses the default zoom of 40 px/s", () => {
      const result = reviewFindings([f("a", "cut", "high", 1, 2)]);
      expect(result.rows[0]!.marker.leftPx).toBe(40);
      expect(result.rows[0]!.marker.widthPx).toBe(40);
      expect(DEFAULT_REVIEW_ZOOM).toBe(40);
    });

    it("gives overlapping markers distinct lanes, greedy by time, and reuses lane 0 for disjoint ones", () => {
      const result = reviewFindings([
        f("a", "cut", "high", 1, 3),
        f("b", "cut", "high", 2, 4),
        f("c", "cut", "high", 3, 5),
        f("d", "cut", "high", 10, 11),
      ]);
      const laneOf = (id: string) => result.rows.find((row) => row.id === id)!.marker.lane;
      expect(laneOf("a")).toBe(0);
      expect(laneOf("b")).toBe(1); // overlaps a
      expect(laneOf("c")).toBe(0); // disjoint from a (they only touch at 3), overlaps b but b is in lane 1
      expect(laneOf("d")).toBe(0); // disjoint from everything
    });

    it("gives mutually overlapping markers distinct lanes", () => {
      const result = reviewFindings([
        f("a", "cut", "high", 1, 5),
        f("b", "cut", "high", 2, 6),
        f("c", "cut", "high", 3, 7),
      ]);
      const laneOf = (id: string) => result.rows.find((row) => row.id === id)!.marker.lane;
      expect(laneOf("a")).toBe(0);
      expect(laneOf("b")).toBe(1);
      expect(laneOf("c")).toBe(2);
    });

    it("builds an accessible label for each marker", () => {
      const result = reviewFindings([f("a", "false start", "high", 1.5, 3)]);
      expect(result.rows[0]!.marker.ariaLabel).toBe("high false start from 1.50s to 3.00s");
    });
  });

  describe("selection and audition", () => {
    const findings = [f("a", "cut", "high", 10, 12), f("b", "pause", "low", 20, 21)];

    it("selects a finding and auditions its interval plus context, clamped to the duration", () => {
      const result = reviewFindings(findings, { selectedId: "a", durationSeconds: 30, contextSeconds: 2 });
      expect(result.selectedId).toBe("a");
      expect(result.rows.find((row) => row.id === "a")!.selected).toBe(true);
      expect(result.rows.find((row) => row.id === "b")!.selected).toBe(false);
      expect(result.audition).toEqual({ start: 8, end: 14 });
    });

    it("clamps the audition at time 0 and at the duration", () => {
      const atStart = reviewFindings([f("a", "cut", "high", 1, 2)], { selectedId: "a", durationSeconds: 10 });
      expect(atStart.audition).toEqual({ start: 0, end: 4 });
      expect(DEFAULT_CONTEXT_SECONDS).toBe(2);

      const atEnd = reviewFindings([f("a", "cut", "high", 9, 10)], { selectedId: "a", durationSeconds: 10 });
      expect(atEnd.audition).toEqual({ start: 7, end: 10 });
    });

    it("does not clamp the audition end when no duration is given", () => {
      const result = reviewFindings([f("a", "cut", "high", 10, 12)], { selectedId: "a" });
      expect(result.audition).toEqual({ start: 8, end: 14 });
    });

    it("yields no selection and no audition for an unknown or filtered-out selectedId", () => {
      const unknown = reviewFindings(findings, { selectedId: "nope" });
      expect(unknown.selectedId).toBeNull();
      expect(unknown.audition).toBeNull();

      const filtered = reviewFindings(findings, { selectedId: "a", categories: ["pause"] });
      expect(filtered.selectedId).toBeNull();
      expect(filtered.audition).toBeNull();
    });
  });

  describe("empty results", () => {
    it("reports empty for no input", () => {
      const result = reviewFindings([]);
      expect(result.rows).toEqual([]);
      expect(result.empty).toBe(true);
      expect(result.selectedId).toBeNull();
      expect(result.audition).toBeNull();
    });

    it("reports empty when every finding is filtered out", () => {
      const result = reviewFindings([f("a", "cut", "high", 1, 2)], { categories: ["pause"] });
      expect(result.rows).toEqual([]);
      expect(result.empty).toBe(true);
    });

    it("reports empty when every finding is invalid", () => {
      const result = reviewFindings([f("a", "cut", "high", -1, 2)]);
      expect(result.rows).toEqual([]);
      expect(result.empty).toBe(true);
    });
  });
});

describe("stepFindingId", () => {
  const ids = ["a", "b", "c"];

  it("moves next and previous, wrapping both directions", () => {
    expect(stepFindingId(ids, "a", "next")).toBe("b");
    expect(stepFindingId(ids, "b", "next")).toBe("c");
    expect(stepFindingId(ids, "c", "next")).toBe("a");
    expect(stepFindingId(ids, "a", "previous")).toBe("c");
    expect(stepFindingId(ids, "c", "previous")).toBe("b");
  });

  it("starts at the first id for next and the last for previous when the current id is unknown or null", () => {
    expect(stepFindingId(ids, null, "next")).toBe("a");
    expect(stepFindingId(ids, null, "previous")).toBe("c");
    expect(stepFindingId(ids, "nope", "next")).toBe("a");
    expect(stepFindingId(ids, "nope", "previous")).toBe("c");
    expect(stepFindingId(ids, undefined, "next")).toBe("a");
  });

  it("returns null for an empty list", () => {
    expect(stepFindingId([], null, "next")).toBeNull();
    expect(stepFindingId([], "a", "previous")).toBeNull();
  });

  it("handles a single id", () => {
    expect(stepFindingId(["a"], "a", "next")).toBe("a");
    expect(stepFindingId(["a"], "a", "previous")).toBe("a");
  });
});
