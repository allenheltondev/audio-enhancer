import { describe, expect, it } from "vitest";
import { ReviewJourney, type JourneyFinding } from "./reviewJourney";

const f = (id: string, category: string, s: number, e: number): JourneyFinding => ({
  id, category, interval: { startSeconds: s, endSeconds: e },
});
const sample = () => [f("g1", "silence", 1, 3), f("r1", "repetition", 5, 6), f("n1", "noise", 8, 9), f("g2", "gap", 2.5, 4)];

function scanned() {
  const j = new ReviewJourney();
  expect(j.scan(sample(), "v1")).toEqual({ ok: true });
  return j;
}

describe("ReviewJourney", () => {
  it("starts idle", () => {
    expect(new ReviewJourney().snapshot()).toEqual({
      phase: "idle", revision: null, scanCount: 0, selectedId: null, findings: [],
      edits: { cuts: [] }, preview: null, canUndo: false, summary: { open: 0, dismissed: 0, applied: 0 },
    });
  });

  it("validates scans without changing state", () => {
    const j = new ReviewJourney();
    for (const bad of [[f("", "gap", 0, 1)], [f("a", "gap", 0, 1), f("a", "gap", 2, 3)], [f("a", "gap", 1, 1)], [f("a", "gap", -1, 1)], [f("a", "gap", 0, Infinity)]]) {
      const r = j.scan(bad, "v");
      expect(r).toMatchObject({ ok: false, reason: "invalid-findings" });
    }
    expect(j.snapshot().phase).toBe("idle");
    expect(j.scan([], "v")).toEqual({ ok: true });
    expect(j.scan([], "v")).toMatchObject({ reason: "already-scanned" });
  });

  it("runs scan, review, correction, undo and rescan", () => {
    const j = scanned();
    expect(j.snapshot().phase).toBe("reviewing");
    expect(j.select("g1")).toEqual({ ok: true });
    const p = j.previewCorrection();
    expect(p).toMatchObject({ ok: true, preview: { findingId: "g1", kind: "trim-gap", proposedCuts: [{ start: 1.15, end: 2.85 }] } });
    expect(j.snapshot().phase).toBe("previewing");
    j.applyPreview();
    let s = j.snapshot();
    expect(s.phase).toBe("corrected");
    expect(s.canUndo).toBe(true);
    expect(s.edits.cuts).toEqual([{ start: 1.15, end: 2.85 }]);
    expect(s.selectedId).toBe("g1");

    // overlapping cut merges
    j.previewCorrection("g2");
    j.applyPreview();
    expect(j.snapshot().edits.cuts).toEqual([{ start: 1.15, end: 3.85 }]);

    j.previewCorrection("r1");
    j.applyPreview();
    expect(j.snapshot().edits.cuts).toEqual([{ start: 1.15, end: 3.85 }, { start: 5, end: 6 }]);

    expect(j.undo()).toEqual({ ok: true });
    s = j.snapshot();
    expect(s.edits.cuts).toEqual([{ start: 1.15, end: 3.85 }]);
    expect(s.findings.find((x) => x.id === "r1")?.status).toBe("open");

    // rescan: g1 vanishes, undo restores cuts alone
    expect(j.rescan([f("g2", "gap", 2.5, 4), f("new", "gap", 20, 22)], "v1")).toEqual({ ok: true });
    s = j.snapshot();
    expect(s.scanCount).toBe(2);
    expect(s.findings.map((x) => [x.id, x.status])).toEqual([["g2", "applied"], ["new", "open"]]);
    j.undo();
    expect(j.snapshot().edits.cuts).toEqual([{ start: 1.15, end: 2.85 }]);
    expect(j.snapshot().findings[0]!.status).toBe("open");
    j.undo();
    expect(j.snapshot().edits.cuts).toEqual([]);
    expect(j.undo()).toMatchObject({ ok: false, reason: "nothing-to-undo" });
  });

  it("refuses previews by rule", () => {
    const j = scanned();
    expect(j.previewCorrection()).toMatchObject({ reason: "no-selection" });
    expect(j.previewCorrection("zz")).toMatchObject({ reason: "unknown-finding" });
    expect(j.previewCorrection("n1")).toMatchObject({ reason: "needs-fresh-audio" });
    j.rescan([f("short", "gap", 0, 0.3)], "v1");
    expect(j.previewCorrection("short")).toMatchObject({ reason: "nothing-to-trim" });
    expect(j.snapshot().preview).toBeNull();
    expect(j.applyPreview()).toMatchObject({ reason: "no-preview" });
  });

  it("dismisses and restores", () => {
    const j = scanned();
    j.previewCorrection("g1");
    expect(j.dismiss("r1")).toEqual({ ok: true });
    expect(j.snapshot().preview?.findingId).toBe("g1");
    j.dismiss("g1");
    expect(j.snapshot()).toMatchObject({ preview: null, selectedId: null, phase: "reviewing" });
    expect(j.dismiss("g1")).toEqual({ ok: true });
    expect(j.select("g1")).toMatchObject({ reason: "not-open" });
    expect(j.previewCorrection("g1")).toMatchObject({ reason: "not-open" });
    j.restoreFinding("g1");
    expect(j.snapshot().findings[0]!.status).toBe("open");
    j.previewCorrection("g1");
    j.applyPreview();
    expect(j.dismiss("g1")).toMatchObject({ reason: "not-open" });
    expect(j.restoreFinding("g1")).toEqual({ ok: true });
    expect(j.snapshot().findings[0]!.status).toBe("applied");
    expect(j.dismiss("zz")).toMatchObject({ reason: "unknown-finding" });
    expect(j.restoreFinding("zz")).toMatchObject({ reason: "unknown-finding" });
  });

  it("handles rescan previews, selection and validation", () => {
    const j = scanned();
    expect(new ReviewJourney().rescan([], "v")).toMatchObject({ reason: "not-scanned" });
    j.previewCorrection("g1");
    j.rescan(sample().reverse(), "v1");
    expect(j.snapshot().preview?.findingId).toBe("g1");
    expect(j.snapshot().findings.map((x) => x.id)).toEqual(["g2", "n1", "r1", "g1"]);
    j.rescan(sample(), "v2");
    expect(j.snapshot().preview).toBeNull();
    j.select("n1");
    j.rescan([f("g1", "silence", 1, 3)], "v2");
    expect(j.snapshot().selectedId).toBeNull();
    const before = j.snapshot();
    expect(j.rescan([f("a", "gap", 2, 1)], "v3")).toMatchObject({ reason: "invalid-findings" });
    expect(j.snapshot()).toEqual(before);
  });

  it("returns deep copies", () => {
    const input = sample();
    const j = new ReviewJourney();
    j.scan(input, "v1");
    input[0]!.category = "x";
    const s = j.snapshot();
    s.findings[0]!.interval.startSeconds = 99;
    s.edits.cuts.push({ start: 0, end: 1 });
    expect(j.snapshot().findings[0]).toMatchObject({ category: "silence", interval: { startSeconds: 1 } });
    expect(j.snapshot().edits.cuts).toEqual([]);
  });
});
