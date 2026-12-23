import { describe, expect, it } from "vitest";
import { CorrectionReview, type Finding } from "./corrections";

const f = (id: string, category: string, s: number, e: number): Finding => ({ id, category, interval: { startSeconds: s, endSeconds: e } });
const edits = () => ({ cuts: [{ start: 50, end: 51 }], inserts: [{ at: 5, duration: 1 }] });
const make = () => new CorrectionReview([f("g", "gap", 10, 12), f("r", "repetition", 20, 23), f("n", "noise", 30, 31), f("s", "silence", 40, 40.2)], edits(), 1);

describe("CorrectionReview", () => {
  it("previews a gap trim without editing", () => {
    const r = make();
    const res = r.previewCorrection("g");
    expect(res).toEqual({ ok: true, preview: { findingId: "g", kind: "trim-gap", proposedCuts: [{ start: 10.15, end: 11.85 }], resultingCutSeconds: 1.7 } });
    expect(r.snapshot().edits).toEqual(edits());
    expect(r.snapshot().preview?.findingId).toBe("g");
  });
  it("previews a passage cut", () => {
    const res = make().previewCorrection("r");
    expect(res).toMatchObject({ ok: true, preview: { kind: "cut-passage", proposedCuts: [{ start: 20, end: 23 }], resultingCutSeconds: 3 } });
  });
  it("refuses unsupported, short, unknown and non-open findings", () => {
    const r = make();
    expect(r.previewCorrection("n")).toMatchObject({ ok: false, reason: "needs-fresh-audio" });
    expect(r.previewCorrection("s")).toMatchObject({ ok: false, reason: "nothing-to-trim" });
    expect(r.previewCorrection("zzz")).toMatchObject({ ok: false });
    r.dismissFinding("g");
    expect(r.previewCorrection("g")).toMatchObject({ ok: false });
    expect(r.applyPreview()).toMatchObject({ ok: false, reason: "no-preview" });
  });
  it("applies, preserves unrelated edits, and undoes exactly", () => {
    const r = make();
    r.previewCorrection("r");
    r.applyPreview();
    let s = r.snapshot();
    expect(s.edits.cuts).toEqual([{ start: 20, end: 23 }, { start: 50, end: 51 }]);
    expect(s.edits.inserts).toEqual(edits().inserts);
    expect(s.findings.find((x) => x.id === "r")!.status).toBe("applied");
    expect(s.canUndo).toBe(true);
    expect(s.preview).toBeNull();
    expect(r.previewCorrection("r")).toMatchObject({ ok: false });
    r.undoCorrection();
    s = r.snapshot();
    expect(s.edits).toEqual(edits());
    expect(s.findings.find((x) => x.id === "r")!.status).toBe("open");
    expect(s.canUndo).toBe(false);
  });
  it("dismisses and restores, clearing the preview", () => {
    const r = make();
    r.previewCorrection("g");
    expect(r.dismissFinding("g").preview).toBeNull();
    expect(r.snapshot().findings[0]!.status).toBe("dismissed");
    expect(r.restoreFinding("g").findings[0]!.status).toBe("open");
  });
  it("rescans keeping dismissals, dropping vanished, leaving edits", () => {
    const r = make();
    r.dismissFinding("g");
    r.previewCorrection("r");
    const s = r.rescan([f("g", "gap", 10, 12), f("r", "repetition", 20, 23), f("new", "gap", 60, 62)], 1);
    expect(s.findings.map((x) => [x.id, x.status])).toEqual([["g", "dismissed"], ["r", "open"], ["new", "open"]]);
    expect(s.preview?.findingId).toBe("r");
    expect(s.edits).toEqual(edits());
    expect(r.rescan([f("r", "repetition", 20, 23)], 2)).toMatchObject({ revision: 2, preview: null });
  });
  it("returns copies", () => {
    const r = make();
    const s = r.snapshot();
    s.edits.cuts.push({ start: 1, end: 2 });
    s.findings[0]!.status = "applied";
    expect(r.snapshot().edits).toEqual(edits());
    expect(r.snapshot().findings[0]!.status).toBe("open");
  });
});
