import { describe, expect, it } from "vitest";
import { CorrectionReview, type Finding } from "./corrections";

const gap: Finding = { id: "g", category: "gap", interval: { startSeconds: 10, endSeconds: 12 } };
const rep: Finding = { id: "r", category: "repeated-phrase", interval: { startSeconds: 20, endSeconds: 25 } };
const noise: Finding = { id: "n", category: "noise", interval: { startSeconds: 1, endSeconds: 2 } };
const short: Finding = { id: "s", category: "silence", interval: { startSeconds: 5, endSeconds: 5.2 } };
const edits = () => ({ cuts: [{ start: 100, end: 101 }], inserts: [{ at: 3, duration: 1 }] });
const make = () => new CorrectionReview([gap, rep, noise, short], edits(), 1);

describe("CorrectionReview", () => {
  it("previews a gap trim leaving 0.3s without editing", () => {
    const r = make();
    const res = r.previewCorrection("g");
    if (!res.ok) throw new Error("refused");
    expect(res.preview.kind).toBe("trim-gap");
    const cut = res.preview.proposedCuts[0]!;
    expect(cut.start).toBeCloseTo(10.15);
    expect(cut.end).toBeCloseTo(11.85);
    expect(res.preview.resultingCutSeconds).toBeCloseTo(1.7);
    expect(r.snapshot().edits).toEqual(edits());
  });

  it("previews a passage cut of exactly the interval", () => {
    const res = make().previewCorrection("r");
    expect(res).toMatchObject({ ok: true, preview: { kind: "cut-passage", proposedCuts: [{ start: 20, end: 25 }], resultingCutSeconds: 5 } });
  });

  it("refuses without throwing", () => {
    const r = make();
    expect(r.previewCorrection("n")).toMatchObject({ ok: false, reason: "needs-fresh-audio" });
    expect(r.previewCorrection("s")).toMatchObject({ ok: false, reason: "nothing-to-trim" });
    expect(r.previewCorrection("x")).toMatchObject({ ok: false });
    r.dismissFinding("g");
    expect(r.previewCorrection("g")).toMatchObject({ ok: false });
    expect(r.applyPreview()).toMatchObject({ ok: false, reason: "no-preview" });
  });

  it("applies, preserves unrelated edits, and undoes exactly", () => {
    const r = make();
    r.previewCorrection("r");
    r.applyPreview();
    let s = r.snapshot();
    expect(s.edits.cuts).toEqual([{ start: 20, end: 25 }, { start: 100, end: 101 }]);
    expect(s.edits.inserts).toEqual(edits().inserts);
    expect(s.findings.find((f) => f.id === "r")!.status).toBe("applied");
    expect(s.preview).toBeNull();
    expect(s.canUndo).toBe(true);
    expect(r.previewCorrection("r")).toMatchObject({ ok: false });
    r.undoCorrection();
    s = r.snapshot();
    expect(s.edits).toEqual(edits());
    expect(s.findings.find((f) => f.id === "r")!.status).toBe("open");
    expect(s.canUndo).toBe(false);
  });

  it("dismisses and restores, clearing the preview on dismiss", () => {
    const r = make();
    r.previewCorrection("g");
    r.dismissFinding("g");
    expect(r.snapshot().preview).toBeNull();
    expect(r.snapshot().findings[0]!.status).toBe("dismissed");
    r.restoreFinding("g");
    expect(r.snapshot().findings[0]!.status).toBe("open");
  });

  it("rescans: keeps dismissals, drops vanished, opens new, keeps edits", () => {
    const r = make();
    r.dismissFinding("g");
    r.previewCorrection("r");
    r.applyPreview();
    const fresh: Finding = { id: "new", category: "gap", interval: { startSeconds: 0, endSeconds: 2 } };
    const s = r.rescan([gap, fresh], 1);
    expect(s.findings.map((f) => [f.id, f.status])).toEqual([["g", "dismissed"], ["new", "open"]]);
    expect(s.edits.cuts).toHaveLength(2);
  });

  it("revision change invalidates preview; same revision keeps it", () => {
    const r = make();
    r.previewCorrection("g");
    expect(r.rescan([gap], 1).preview?.findingId).toBe("g");
    expect(r.rescan([gap], 2)).toMatchObject({ preview: null, revision: 2 });
  });

  it("returns copies", () => {
    const r = make();
    const s = r.snapshot();
    s.edits.cuts.push({ start: 0, end: 1 });
    s.findings[0]!.status = "applied";
    expect(r.snapshot().edits).toEqual(edits());
    expect(r.snapshot().findings[0]!.status).toBe("open");
  });
});
