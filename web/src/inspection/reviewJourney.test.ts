import { describe, expect, it } from "vitest";
import { ReviewJourney, type JourneyFinding } from "./reviewJourney";

const f = (id: string, category: string, s: number, e: number): JourneyFinding =>
  ({ id, category, interval: { startSeconds: s, endSeconds: e } });
const base = () => [f("g1", "silence", 1, 3), f("r1", "repetition", 5, 6), f("n1", "noise", 8, 9)];

describe("ReviewJourney", () => {
  it("starts idle", () => {
    expect(new ReviewJourney().snapshot()).toEqual({
      phase: "idle", revision: null, scanCount: 0, selectedId: null, findings: [], edits: { cuts: [] },
      preview: null, canUndo: false, summary: { open: 0, dismissed: 0, applied: 0 },
    });
  });

  it("runs scan, review, correction, undo and rescan", () => {
    const j = new ReviewJourney();
    expect(j.scan(base(), "r1")).toEqual({ ok: true });
    expect(j.scan(base(), "r1")).toMatchObject({ ok: false, reason: "already-scanned" });
    expect(j.snapshot().phase).toBe("reviewing");
    expect(j.select("g1")).toEqual({ ok: true });
    const p = j.previewCorrection();
    expect(p).toMatchObject({ ok: true, preview: { kind: "trim-gap", proposedCuts: [{ start: 1.15, end: 2.85 }] } });
    expect(j.snapshot().phase).toBe("previewing");
    expect(j.applyPreview()).toEqual({ ok: true });
    expect(j.snapshot()).toMatchObject({ phase: "corrected", canUndo: true, summary: { open: 2, dismissed: 0, applied: 1 } });
    j.previewCorrection("r1");
    j.applyPreview();
    expect(j.snapshot().edits.cuts).toEqual([{ start: 1.15, end: 2.85 }, { start: 5, end: 6 }]);
    expect(j.rescan([f("r1", "repetition", 5, 6), f("new", "gap", 0, 2)], "r1")).toEqual({ ok: true });
    expect(j.snapshot().findings.map((x) => [x.id, x.status])).toEqual([["r1", "applied"], ["new", "open"]]);
    expect(j.undo()).toEqual({ ok: true });
    expect(j.snapshot().edits.cuts).toEqual([{ start: 1.15, end: 2.85 }]);
    expect(j.snapshot().findings[0]?.status).toBe("open");
    expect(j.undo()).toEqual({ ok: true });
    expect(j.snapshot()).toMatchObject({ edits: { cuts: [] }, canUndo: false, scanCount: 2 });
    expect(j.undo()).toMatchObject({ ok: false, reason: "nothing-to-undo" });
  });

  it("refuses without changing state", () => {
    const j = new ReviewJourney();
    expect(j.rescan([], "x")).toMatchObject({ ok: false, reason: "not-scanned" });
    expect(j.scan([f("a", "gap", 2, 1)], "x")).toMatchObject({ ok: false, reason: "invalid-findings" });
    expect(j.scan([f("a", "gap", 0, 1), f("a", "gap", 2, 3)], "x")).toMatchObject({ reason: "invalid-findings" });
    expect(j.snapshot().phase).toBe("idle");
    j.scan([...base(), f("short", "gap", 0, 0.3)], 1);
    const before = j.snapshot();
    expect(j.previewCorrection()).toMatchObject({ reason: "no-selection" });
    expect(j.previewCorrection("zzz")).toMatchObject({ reason: "unknown-finding" });
    expect(j.previewCorrection("n1")).toMatchObject({ reason: "needs-fresh-audio" });
    expect(j.previewCorrection("short")).toMatchObject({ reason: "nothing-to-trim" });
    expect(j.applyPreview()).toMatchObject({ reason: "no-preview" });
    expect(j.snapshot()).toEqual(before);
  });

  it("handles dismiss and restore", () => {
    const j = new ReviewJourney();
    j.scan(base(), 1);
    j.previewCorrection("g1");
    j.dismiss("g1");
    expect(j.snapshot()).toMatchObject({ selectedId: null, preview: null, phase: "reviewing" });
    expect(j.dismiss("g1")).toEqual({ ok: true });
    expect(j.select("g1")).toMatchObject({ reason: "not-open" });
    expect(j.previewCorrection("g1")).toMatchObject({ reason: "not-open" });
    expect(j.restoreFinding("g1")).toEqual({ ok: true });
    expect(j.snapshot().findings[0]?.status).toBe("open");
    j.previewCorrection("g1");
    j.applyPreview();
    expect(j.dismiss("g1")).toMatchObject({ reason: "not-open" });
    expect(j.restoreFinding("g1")).toEqual({ ok: true });
    expect(j.snapshot().findings[0]?.status).toBe("applied");
  });

  it("merges touching cuts, keeps the rescan preview rules, and isolates snapshots", () => {
    const j = new ReviewJourney();
    j.scan([f("a", "repetition", 1, 2), f("b", "repetition", 2, 3), f("c", "repetition", 6, 7)], 1);
    for (const id of ["b", "a"]) { j.previewCorrection(id); j.applyPreview(); }
    expect(j.snapshot().edits.cuts).toEqual([{ start: 1, end: 3 }]);
    j.previewCorrection("c");
    j.rescan([f("a", "repetition", 1, 2), f("c", "repetition", 6, 7)], 1);
    expect(j.snapshot().preview?.findingId).toBe("c");
    j.rescan([f("a", "repetition", 1, 2), f("c", "repetition", 6, 7)], 2);
    expect(j.snapshot().preview).toBeNull();
    const s = j.snapshot();
    s.edits.cuts.push({ start: 0, end: 1 });
    s.findings.length = 0;
    expect(j.snapshot().edits.cuts).toHaveLength(1);
    expect(j.snapshot().findings).toHaveLength(2);
  });
});
