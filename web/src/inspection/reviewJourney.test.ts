import { describe, expect, it } from "vitest";
import { ReviewJourney, type JourneyFinding } from "./reviewJourney";

const f = (id: string, category: string, s: number, e: number): JourneyFinding => ({
  id, category, interval: { startSeconds: s, endSeconds: e },
});
const base = () => [f("b", "gap", 1, 3), f("a", "repeated-phrase", 5, 7), f("c", "click", 8, 9), f("d", "silence", 10, 10.2)];

function scanned() {
  const j = new ReviewJourney();
  expect(j.scan(base(), "r1")).toEqual({ ok: true });
  return j;
}

describe("ReviewJourney", () => {
  it("starts idle", () => {
    expect(new ReviewJourney().snapshot()).toEqual({
      phase: "idle", revision: null, scanCount: 0, selectedId: null, findings: [],
      edits: { cuts: [] }, preview: null, canUndo: false, summary: { open: 0, dismissed: 0, applied: 0 },
    });
  });

  it("validates scans and refuses a second scan", () => {
    const j = new ReviewJourney();
    for (const bad of [[f("", "gap", 0, 1)], [f("x", "gap", 0, 1), f("x", "gap", 2, 3)], [f("x", "gap", 1, 1)], [f("x", "gap", -1, 1)], [f("x", "gap", 0, Infinity)]]) {
      const r = j.scan(bad, "r");
      expect(r).toMatchObject({ ok: false, reason: "invalid-findings" });
    }
    expect(j.snapshot().phase).toBe("idle");
    expect(j.scan([], "r")).toEqual({ ok: true });
    expect(j.snapshot().phase).toBe("reviewing");
    expect(j.scan([], "r")).toMatchObject({ ok: false, reason: "already-scanned" });
  });

  it("selects open findings only without previewing", () => {
    const j = scanned();
    expect(j.select("zz")).toMatchObject({ ok: false, reason: "unknown-finding" });
    expect(j.select("a")).toEqual({ ok: true });
    expect(j.snapshot()).toMatchObject({ selectedId: "a", preview: null, phase: "reviewing" });
    j.dismiss("b");
    expect(j.select("b")).toMatchObject({ ok: false, reason: "not-open" });
  });

  it("previews by category", () => {
    const j = scanned();
    expect(j.previewCorrection()).toMatchObject({ ok: false, reason: "no-selection" });
    expect(j.previewCorrection("zz")).toMatchObject({ ok: false, reason: "unknown-finding" });
    const gap = j.previewCorrection("b");
    expect(gap).toMatchObject({ ok: true, preview: { findingId: "b", kind: "trim-gap" } });
    if (gap.ok) {
      expect(gap.preview.proposedCuts[0]!.start).toBeCloseTo(1.15);
      expect(gap.preview.proposedCuts[0]!.end).toBeCloseTo(2.85);
      expect(gap.preview.resultingCutSeconds).toBeCloseTo(1.7);
    }
    expect(j.snapshot()).toMatchObject({ phase: "previewing", selectedId: "b", edits: { cuts: [] } });
    expect(j.previewCorrection("a")).toEqual({
      ok: true,
      preview: { findingId: "a", kind: "cut-passage", proposedCuts: [{ start: 5, end: 7 }], resultingCutSeconds: 2 },
    });
    expect(j.previewCorrection("c")).toMatchObject({ ok: false, reason: "needs-fresh-audio" });
    expect(j.previewCorrection("d")).toMatchObject({ ok: false, reason: "nothing-to-trim" });
    // refusals keep the surviving preview and selection
    expect(j.snapshot()).toMatchObject({ phase: "previewing", selectedId: "a", preview: { findingId: "a" } });
  });

  it("applies, merges cuts, and undoes multi-level", () => {
    const j = new ReviewJourney();
    j.scan([f("g1", "repetition", 1, 2), f("g2", "repetition", 2, 3), f("g3", "repetition", 10, 11)], "r");
    expect(j.applyPreview()).toMatchObject({ ok: false, reason: "no-preview" });
    expect(j.undo()).toMatchObject({ ok: false, reason: "nothing-to-undo" });
    j.previewCorrection("g1"); j.applyPreview();
    expect(j.snapshot()).toMatchObject({ phase: "corrected", preview: null, canUndo: true, selectedId: "g1" });
    j.previewCorrection("g3"); j.applyPreview();
    j.previewCorrection("g2"); j.applyPreview();
    expect(j.snapshot().edits.cuts).toEqual([{ start: 1, end: 3 }, { start: 10, end: 11 }]);
    j.undo();
    expect(j.snapshot().edits.cuts).toEqual([{ start: 1, end: 2 }, { start: 10, end: 11 }]);
    expect(j.snapshot().findings.find((x) => x.id === "g2")?.status).toBe("open");
    j.previewCorrection("g2");
    j.undo();
    expect(j.snapshot().preview).toBeNull();
    j.undo(); j.undo();
    expect(j.snapshot()).toMatchObject({ phase: "reviewing", canUndo: false, edits: { cuts: [] } });
    expect(j.undo()).toMatchObject({ ok: false, reason: "nothing-to-undo" });
  });

  it("refuses preview of non-open findings without side effects", () => {
    const j = scanned();
    j.previewCorrection("b"); j.applyPreview();
    j.previewCorrection("a");
    const before = j.snapshot();
    expect(j.previewCorrection("b")).toMatchObject({ ok: false, reason: "not-open" });
    expect(j.snapshot()).toEqual(before);
  });

  it("dismisses and restores", () => {
    const j = scanned();
    j.previewCorrection("a");
    expect(j.dismiss("b")).toEqual({ ok: true });
    expect(j.snapshot().preview?.findingId).toBe("a");
    expect(j.dismiss("a")).toEqual({ ok: true });
    expect(j.snapshot()).toMatchObject({ preview: null, selectedId: null, phase: "reviewing" });
    expect(j.dismiss("a")).toEqual({ ok: true });
    expect(j.dismiss("zz")).toMatchObject({ ok: false, reason: "unknown-finding" });
    expect(j.restoreFinding("zz")).toMatchObject({ ok: false, reason: "unknown-finding" });
    expect(j.restoreFinding("a")).toEqual({ ok: true });
    expect(j.snapshot()).toMatchObject({ selectedId: null, preview: null, summary: { open: 3, dismissed: 1, applied: 0 } });
    j.restoreFinding("b");
    j.previewCorrection("b"); j.applyPreview();
    expect(j.dismiss("b")).toMatchObject({ ok: false, reason: "not-open" });
    expect(j.restoreFinding("b")).toEqual({ ok: true });
    expect(j.snapshot().summary.applied).toBe(1);
  });

  it("rescans keeping order, statuses, edits and undo", () => {
    const j = scanned();
    expect(new ReviewJourney().rescan([], "r")).toMatchObject({ ok: false, reason: "not-scanned" });
    j.previewCorrection("b"); j.applyPreview();
    j.dismiss("c");
    j.select("a");
    j.previewCorrection("a");
    expect(j.rescan([f("a", "repeated-phrase", 5, 7.5), f("n", "gap", 0, 1), f("b", "gap", 1, 3), f("c", "click", 8, 9)], "r1")).toEqual({ ok: true });
    let s = j.snapshot();
    expect(s.findings.map((x) => [x.id, x.status])).toEqual([["a", "open"], ["n", "open"], ["b", "applied"], ["c", "dismissed"]]);
    expect(s).toMatchObject({ scanCount: 2, preview: { findingId: "a" }, selectedId: "a", canUndo: true, phase: "previewing" });
    expect(j.rescan([f("a", "repeated-phrase", 5, 7)], "r2")).toEqual({ ok: true });
    s = j.snapshot();
    expect(s).toMatchObject({ preview: null, selectedId: "a", revision: "r2", scanCount: 3 });
    expect(s.edits.cuts).toHaveLength(1);
    expect(j.rescan([{ ...f("x", "gap", 2, 1) }], "r3")).toMatchObject({ ok: false, reason: "invalid-findings" });
    expect(j.snapshot().scanCount).toBe(3);
    // undo after the finding vanished restores cuts only
    expect(j.undo()).toEqual({ ok: true });
    expect(j.snapshot().edits.cuts).toEqual([]);
  });

  it("drops selection and preview when their finding vanishes on same-revision rescan", () => {
    const j = scanned();
    j.previewCorrection("a");
    j.rescan([f("b", "gap", 1, 3)], "r1");
    expect(j.snapshot()).toMatchObject({ preview: null, selectedId: null });
  });

  it("returns deep copies", () => {
    const input = base();
    const j = new ReviewJourney();
    j.scan(input, "r");
    input[0]!.interval.startSeconds = 99;
    const s = j.snapshot();
    s.findings[0]!.interval.startSeconds = 42;
    s.edits.cuts.push({ start: 0, end: 1 });
    expect(j.snapshot().findings[0]!.interval.startSeconds).toBe(1);
    expect(j.snapshot().edits.cuts).toEqual([]);
  });

  it("carries extra fields and severity through", () => {
    const j = new ReviewJourney();
    j.scan([{ ...f("x", "gap", 0, 1), severity: "high", note: "n" }], 1);
    expect(j.snapshot().findings[0]).toMatchObject({ severity: "high", note: "n", status: "open" });
  });
});
