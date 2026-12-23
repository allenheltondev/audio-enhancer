import { describe, expect, it } from "vitest";
import { CorrectionReview, type Finding } from "./corrections";

const gap: Finding = { id: "g", category: "long-gap", interval: { startSeconds: 10, endSeconds: 12 } };
const rep: Finding = { id: "r", category: "repeated-phrase", interval: { startSeconds: 20, endSeconds: 25 } };
const noise: Finding = { id: "n", category: "background-noise", interval: { startSeconds: 1, endSeconds: 2 } };
const edits = { cuts: [{ start: 0, end: 1 }], inserts: [{ at: 5, duration: 2 }] };
const make = () => new CorrectionReview([gap, rep, noise], edits, 1);

describe("CorrectionReview", () => {
  it("previews a gap trim leaving 0.3s without editing", () => {
    const r = make();
    const res = r.previewCorrection("g");
    expect(res).toMatchObject({ ok: true, preview: { kind: "trim-gap", resultingCutSeconds: 1.7 } });
    if (res.ok) expect(res.preview.proposedCuts).toEqual([{ start: 10.15, end: 11.85 }]);
    expect(r.snapshot().edits).toEqual(edits);
  });
  it("cuts a repeated passage exactly", () => {
    const res = make().previewCorrection("r");
    expect(res).toMatchObject({ ok: true, preview: { kind: "cut-passage", proposedCuts: [{ start: 20, end: 25 }] } });
  });
  it("refuses unsupported, short, unknown and dismissed findings", () => {
    const r = new CorrectionReview([noise, { ...gap, id: "s", interval: { startSeconds: 0, endSeconds: 0.2 } }, rep], edits, 1);
    expect(r.previewCorrection("n")).toMatchObject({ ok: false, reason: "needs-fresh-audio" });
    expect(r.previewCorrection("s")).toMatchObject({ ok: false, reason: "nothing-to-trim" });
    expect(r.previewCorrection("zzz")).toMatchObject({ ok: false });
    r.dismissFinding("r");
    expect(r.previewCorrection("r")).toMatchObject({ ok: false, reason: "dismissed" });
    expect(r.applyPreview()).toMatchObject({ ok: false, reason: "no-preview" });
  });
  it("applies, preserves unrelated edits, and undoes exactly", () => {
    const r = make();
    r.previewCorrection("r");
    expect(r.applyPreview().ok).toBe(true);
    let s = r.snapshot();
    expect(s.edits.cuts).toEqual([...edits.cuts, { start: 20, end: 25 }]);
    expect(s.edits.inserts).toEqual(edits.inserts);
    expect(s.findings.find((f) => f.id === "r")?.status).toBe("applied");
    expect(s.canUndo).toBe(true);
    expect(r.previewCorrection("r")).toMatchObject({ ok: false, reason: "applied" });
    r.undoCorrection();
    s = r.snapshot();
    expect(s.edits).toEqual(edits);
    expect(s.findings.find((f) => f.id === "r")?.status).toBe("open");
    expect(s.canUndo).toBe(false);
  });
  it("dismisses, restores, and clears the preview on dismiss", () => {
    const r = make();
    r.previewCorrection("g");
    r.dismissFinding("g");
    expect(r.snapshot().preview).toBeNull();
    expect(r.snapshot().findings[0]!.status).toBe("dismissed");
    r.restoreFinding("g");
    expect(r.snapshot().findings[0]!.status).toBe("open");
  });
  it("rescans keeping dismissals and edits, dropping previews on revision change", () => {
    const r = make();
    r.dismissFinding("n");
    r.previewCorrection("g");
    let s = r.rescan([gap, noise, { ...rep, id: "new" }], 1);
    expect(s.preview?.findingId).toBe("g");
    expect(s.findings.map((f) => [f.id, f.status])).toEqual([["g", "open"], ["n", "dismissed"], ["new", "open"]]);
    expect(s.edits).toEqual(edits);
    s = r.rescan([gap, noise], 2);
    expect(s.preview).toBeNull();
    expect(s.revision).toBe(2);
  });
  it("returns copies", () => {
    const r = make();
    const s = r.snapshot();
    s.edits.cuts.push({ start: 9, end: 9 });
    s.findings[0]!.status = "applied";
    expect(r.snapshot().edits).toEqual(edits);
    expect(r.snapshot().findings[0]!.status).toBe("open");
  });
});
