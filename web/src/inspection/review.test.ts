import { describe, expect, it } from "vitest";
import type { Cut, Insert } from "../api/types";
import {
  DEFAULT_CONTEXT_SECONDS,
  DEFAULT_ZOOM,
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

describe("reviewFindings: validation", () => {
  it("drops findings with invalid intervals", () => {
    const result = reviewFindings([
      f("ok", "cut", "high", 1, 2),
      f("negative", "cut", "high", -1, 2),
      f("reversed", "cut", "high", 3, 2),
      f("equal", "cut", "high", 2, 2),
      f("nan", "cut", "high", NaN, 2),
      f("infinite", "cut", "high", 1, Infinity),
    ]);
    expect(result.rows.map((r) => r.id)).toEqual(["ok"]);
  });

  it("drops duplicate ids, keeping the first", () => {
    const result = reviewFindings([
      f("a", "cut", "high", 1, 2),
      f("a", "pause", "low", 5, 6),
      f("b", "cut", "medium", 3, 4),
    ]);
    expect(result.rows.map((r) => r.id)).toEqual(["a", "b"]);
    expect(result.rows[0]!.category).toBe("cut");
  });

  it("does not mutate the input", () => {
    const findings = [f("a", "cut", "high", 2, 3), f("b", "pause", "low", 1, 1.5)];
    const snapshot = JSON.parse(JSON.stringify(findings));
    reviewFindings(findings, { sort: "severity" });
    expect(findings).toEqual(snapshot);
  });

  it("returns empty for no findings", () => {
    const result = reviewFindings([]);
    expect(result.rows).toEqual([]);
    expect(result.empty).toBe(true);
    expect(result.selectedId).toBeNull();
    expect(result.audition).toBeNull();
  });
});

describe("reviewFindings: filtering", () => {
  const findings = [
    f("a", "cut", "high", 1, 2),
    f("b", "pause", "medium", 3, 4),
    f("c", "noise", "low", 5, 6),
    f("d", "cut", "low", 7, 8),
  ];

  it("filters by category", () => {
    const result = reviewFindings(findings, { categories: ["cut", "pause"] });
    expect(result.rows.map((r) => r.id)).toEqual(["a", "b", "d"]);
  });

  it("filters by severity", () => {
    const result = reviewFindings(findings, { severities: ["high", "medium"] });
    expect(result.rows.map((r) => r.id)).toEqual(["a", "b"]);
  });

  it("filters by both", () => {
    const result = reviewFindings(findings, { categories: ["cut"], severities: ["high"] });
    expect(result.rows.map((r) => r.id)).toEqual(["a"]);
  });

  it("treats an empty filter list as no filter", () => {
    expect(reviewFindings(findings, { categories: [] }).rows).toHaveLength(4);
    expect(reviewFindings(findings, { severities: [] }).rows).toHaveLength(4);
  });

  it("reports empty when the filter removes everything", () => {
    const result = reviewFindings(findings, { categories: ["nonexistent"] });
    expect(result.rows).toEqual([]);
    expect(result.empty).toBe(true);
  });
});

describe("reviewFindings: sorting", () => {
  const findings = [
    f("c", "noise", "low", 5, 6),
    f("a", "cut", "high", 1, 2),
    f("b", "pause", "medium", 3, 4),
    f("d", "cut", "high", 1.5, 2.5),
  ];

  it("sorts by time by default", () => {
    const result = reviewFindings(findings);
    expect(result.rows.map((r) => r.id)).toEqual(["a", "d", "b", "c"]);
  });

  it("sorts by severity (high, medium, low), ties by start then id", () => {
    const result = reviewFindings(findings, { sort: "severity" });
    expect(result.rows.map((r) => r.id)).toEqual(["a", "d", "b", "c"]);
  });

  it("breaks severity ties by start time, then id", () => {
    const tied = [
      f("b", "cut", "high", 3, 4),
      f("a", "cut", "high", 1, 2),
      f("c", "cut", "high", 1, 2),
    ];
    const result = reviewFindings(tied, { sort: "severity" });
    expect(result.rows.map((r) => r.id)).toEqual(["a", "c", "b"]);
  });

  it("sorts by category, then time, then id", () => {
    const result = reviewFindings(findings, { sort: "category" });
    // Categories alphabetically: cut (a, d), noise (c), pause (b)
    expect(result.rows.map((r) => r.id)).toEqual(["a", "d", "c", "b"]);
  });
});

describe("reviewFindings: rows", () => {
  it("computes durations and passes through fields", () => {
    const result = reviewFindings([f("a", "cut", "high", 1.5, 3, { channel: "mic1" })]);
    const row = result.rows[0]!;
    expect(row.startSeconds).toBe(1.5);
    expect(row.endSeconds).toBe(3);
    expect(row.durationSeconds).toBe(1.5);
    expect(row.category).toBe("cut");
    expect(row.severity).toBe("high");
  });

  it("summarizes numeric evidence as the measurement", () => {
    const result = reviewFindings([
      f("a", "noise", "high", 1, 2, { evidence: { peak: -3.5, gap: 1.8 } }),
      f("b", "pause", "low", 3, 4, { evidence: 0.5 }),
      f("c", "cut", "medium", 5, 6),
    ]);
    expect(result.rows[0]!.measurement).toBe("peak -3.5, gap 1.8");
    expect(result.rows[1]!.measurement).toBe("0.5");
    expect(result.rows[2]!.measurement).toBe("");
  });

  it("passes through a provided explanation and generates one otherwise", () => {
    const result = reviewFindings([
      f("a", "cut", "high", 1, 2, { explanation: "Too loud" }),
      f("b", "pause", "low", 3, 4),
    ]);
    expect(result.rows[0]!.explanation).toBe("Too loud");
    expect(result.rows[1]!.explanation).toContain("pause");
    expect(result.rows[1]!.explanation).toContain("low");
  });

  it("builds an aria label for the marker", () => {
    const result = reviewFindings([f("a", "cut", "high", 1, 2, { channel: "mic1", evidence: { peak: -3 } })]);
    const label = result.rows[0]!.marker.ariaLabel;
    expect(label).toContain("cut");
    expect(label).toContain("high");
    expect(label).toContain("1.00");
    expect(label).toContain("2.00");
    expect(label).toContain("mic1");
    expect(label).toContain("peak");
  });
});

describe("reviewFindings: markers", () => {
  it("positions markers from the zoom (default 40 px/s)", () => {
    const result = reviewFindings([f("a", "cut", "high", 2, 3)]);
    expect(result.rows[0]!.marker.leftPx).toBe(80);
    expect(result.rows[0]!.marker.widthPx).toBe(40);
  });

  it("uses a custom zoom", () => {
    const result = reviewFindings([f("a", "cut", "high", 2, 3)], { zoom: 100 });
    expect(result.rows[0]!.marker.leftPx).toBe(200);
    expect(result.rows[0]!.marker.widthPx).toBe(100);
  });

  it("keeps markers at least 2px wide", () => {
    const result = reviewFindings([f("a", "cut", "high", 2, 2.01)], { zoom: 40 });
    expect(result.rows[0]!.marker.widthPx).toBe(MIN_MARKER_WIDTH_PX);
  });

  it("puts overlapping markers on distinct lanes, disjoint ones on lane 0", () => {
    const result = reviewFindings([
      f("a", "cut", "high", 1, 3),
      f("b", "cut", "high", 2, 4), // overlaps a
      f("c", "cut", "high", 3.5, 5), // overlaps b, but lane 0 is free after a
      f("d", "cut", "high", 10, 11), // disjoint
    ]);
    const lanes = Object.fromEntries(result.rows.map((r) => [r.id, r.marker.lane]));
    expect(lanes["a"]).toBe(0);
    expect(lanes["b"]).toBe(1);
    expect(lanes["c"]).toBe(0); // a ends at 3, c starts at 3.5: lane 0 is free again
    expect(lanes["d"]).toBe(0);
  });

  it("needs a third lane when three markers overlap", () => {
    const result = reviewFindings([
      f("a", "cut", "high", 1, 5),
      f("b", "cut", "high", 2, 6),
      f("c", "cut", "high", 3, 7),
    ]);
    const lanes = Object.fromEntries(result.rows.map((r) => [r.id, r.marker.lane]));
    expect(lanes["a"]).toBe(0);
    expect(lanes["b"]).toBe(1);
    expect(lanes["c"]).toBe(2);
  });

  it("reuses lane 0 for disjoint markers", () => {
    const result = reviewFindings([
      f("a", "cut", "high", 1, 2),
      f("b", "cut", "high", 5, 6),
      f("c", "cut", "high", 10, 11),
    ]);
    expect(result.rows.every((r) => r.marker.lane === 0)).toBe(true);
  });

  it("assigns lanes greedily by time regardless of row order", () => {
    const result = reviewFindings(
      [f("b", "cut", "high", 2, 4), f("a", "cut", "high", 1, 3)],
      { sort: "severity" }, // both high: sorted by start, so a then b
    );
    const lanes = Object.fromEntries(result.rows.map((r) => [r.id, r.marker.lane]));
    expect(lanes["a"]).toBe(0);
    expect(lanes["b"]).toBe(1);
  });
});

describe("reviewFindings: edited times", () => {
  it("maps source times to edited time through cuts", () => {
    const cuts: Cut[] = [{ start: 1, end: 2 }];
    const result = reviewFindings([f("a", "cut", "high", 3, 4)], { cuts });
    expect(result.rows[0]!.startSeconds).toBe(3); // source times never shift
    expect(result.rows[0]!.endSeconds).toBe(4);
    expect(result.rows[0]!.editedStartSeconds).toBe(2); // 3 - 1 second cut
    expect(result.rows[0]!.editedEndSeconds).toBe(3);
  });

  it("maps through inserts too", () => {
    const inserts: Insert[] = [{ at: 1, duration: 0.5 }];
    const result = reviewFindings([f("a", "cut", "high", 3, 4)], { inserts });
    expect(result.rows[0]!.editedStartSeconds).toBe(3.5);
    expect(result.rows[0]!.editedEndSeconds).toBe(4.5);
  });

  it("maps a finding inside a cut to where the cut was", () => {
    const cuts: Cut[] = [{ start: 1, end: 2 }];
    const result = reviewFindings([f("a", "cut", "high", 1.5, 1.7)], { cuts });
    expect(result.rows[0]!.editedStartSeconds).toBe(1);
    expect(result.rows[0]!.editedEndSeconds).toBe(1);
  });
});

describe("reviewFindings: selection and audition", () => {
  const findings = [f("a", "cut", "high", 10, 12), f("b", "pause", "low", 20, 21)];

  it("marks the selected row and builds the audition range with default context", () => {
    const result = reviewFindings(findings, { selectedId: "a" });
    expect(result.selectedId).toBe("a");
    expect(result.rows.find((r) => r.id === "a")!.selected).toBe(true);
    expect(result.rows.find((r) => r.id === "b")!.selected).toBe(false);
    expect(result.audition).toEqual({ start: 10 - DEFAULT_CONTEXT_SECONDS, end: 12 + DEFAULT_CONTEXT_SECONDS });
  });

  it("uses a custom context", () => {
    const result = reviewFindings(findings, { selectedId: "a", contextSeconds: 0.5 });
    expect(result.audition).toEqual({ start: 9.5, end: 12.5 });
  });

  it("clamps the audition to the recording", () => {
    const result = reviewFindings([f("a", "cut", "high", 0.5, 1)], {
      selectedId: "a",
      contextSeconds: 2,
      durationSeconds: 30,
    });
    expect(result.audition).toEqual({ start: 0, end: 3 });
    const end = reviewFindings([f("a", "cut", "high", 29, 30)], {
      selectedId: "a",
      contextSeconds: 2,
      durationSeconds: 30,
    });
    expect(end.audition).toEqual({ start: 27, end: 30 });
  });

  it("returns null selection and audition for an unknown id, without throwing", () => {
    const result = reviewFindings(findings, { selectedId: "nope" });
    expect(result.selectedId).toBeNull();
    expect(result.audition).toBeNull();
    expect(result.rows.every((r) => !r.selected)).toBe(true);
  });

  it("returns null selection and audition when the selected id is filtered out", () => {
    const result = reviewFindings(findings, { selectedId: "a", categories: ["pause"] });
    expect(result.selectedId).toBeNull();
    expect(result.audition).toBeNull();
  });

  it("has no selection by default", () => {
    const result = reviewFindings(findings);
    expect(result.selectedId).toBeNull();
    expect(result.audition).toBeNull();
  });
});

describe("stepFindingId", () => {
  const ids = ["a", "b", "c"];

  it("moves next and previous", () => {
    expect(stepFindingId(ids, "a", "next")).toBe("b");
    expect(stepFindingId(ids, "b", "next")).toBe("c");
    expect(stepFindingId(ids, "b", "previous")).toBe("a");
    expect(stepFindingId(ids, "a", "previous")).toBe("c"); // wraps
    expect(stepFindingId(ids, "c", "next")).toBe("a"); // wraps
  });

  it("starts at the first (next) or last (previous) for an unknown or null current", () => {
    expect(stepFindingId(ids, null, "next")).toBe("a");
    expect(stepFindingId(ids, null, "previous")).toBe("c");
    expect(stepFindingId(ids, "nope", "next")).toBe("a");
    expect(stepFindingId(ids, "nope", "previous")).toBe("c");
    expect(stepFindingId(ids, undefined, "next")).toBe("a");
  });

  it("returns null for an empty list", () => {
    expect(stepFindingId([], "a", "next")).toBeNull();
    expect(stepFindingId([], null, "previous")).toBeNull();
  });

  it("works with a single id", () => {
    expect(stepFindingId(["a"], "a", "next")).toBe("a");
    expect(stepFindingId(["a"], "a", "previous")).toBe("a");
    expect(stepFindingId(["a"], null, "next")).toBe("a");
  });
});
