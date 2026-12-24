import { describe, expect, it } from "vitest";
import { CorrectionReview, type Finding } from "./corrections";

const f = (id: string, category: string, start: number, end: number): Finding =>
  ({ id, category, interval: { startSeconds: start, endSeconds: end } });

const gap = f("gap", "silence", 1, 3);
const repeat = f("repeat", "repeated-phrase", 5, 6.5);
const noise = f("noise", "noise", 8, 9);
const edits = () => ({ cuts: [{ start: 10, end: 11 }], inserts: [{ at: 4, duration: 0.5 }] });
const review = (findings: Finding[] = [gap, repeat, noise]) => new CorrectionReview(findings, edits(), 1);
const statuses = (r: CorrectionReview) => Object.fromEntries(r.snapshot().findings.map((x) => [x.id, x.status]));

describe("previewCorrection", () => {
  it("trims the middle of a gap to 0.3 s without editing anything", () => {
    for (const category of ["silence", "gap", "long-gap"]) {
      const r = review([{ ...gap, category }]);
      expect(r.previewCorrection("gap")).toEqual({
        ok: true, preview: { findingId: "gap", kind: "trim-gap", proposedCuts: [{ start: 1.15, end: 2.85 }], resultingCutSeconds: 1.7 },
      });
      expect(r.snapshot()).toMatchObject({ edits: edits(), canUndo: false });
      expect(statuses(r)).toEqual({ gap: "open" });
    }
  });

  it("cuts exactly a repeated passage", () => {
    for (const category of ["repeated-phrase", "repetition"]) {
      expect(review([{ ...repeat, category }]).previewCorrection("repeat")).toEqual({
        ok: true, preview: { findingId: "repeat", kind: "cut-passage", proposedCuts: [{ start: 5, end: 6.5 }], resultingCutSeconds: 1.5 },
      });
    }
  });

  it("asks for a re-recording for other defects", () => {
    for (const category of ["noise", "clipping", "level-change", "abrupt-edit", "pace", "toString"]) {
      const result = review([{ ...noise, category }]).previewCorrection("noise");
      expect(result).toMatchObject({ ok: false, reason: "needs-fresh-audio", guidance: expect.stringContaining("Re-record") });
    }
  });

  it("refuses unknown, dismissed, applied, malformed and already-short findings", () => {
    const r = review([gap, repeat, f("short", "gap", 1, 1.3), f("bad", "gap", 3, NaN)]);
    const refusal = (reason: string) => ({ ok: false, reason, guidance: expect.any(String) });
    expect(r.previewCorrection("nope")).toEqual(refusal("unknown"));
    expect(r.previewCorrection("short")).toEqual(refusal("nothing-to-trim"));
    expect(r.previewCorrection("bad")).toEqual(refusal("invalid-interval"));
    r.dismissFinding("gap");
    expect(r.previewCorrection("gap")).toEqual(refusal("dismissed"));
    r.previewCorrection("repeat");
    r.applyPreview();
    expect(r.previewCorrection("repeat")).toEqual(refusal("applied"));
  });

  it("closes an open preview when it refuses, so it cannot be applied by mistake", () => {
    const r = review();
    r.previewCorrection("gap");
    r.previewCorrection("noise");
    expect(r.applyPreview()).toMatchObject({ ok: false, reason: "no-preview" });
    expect(r.snapshot().edits).toEqual(edits());
  });

  it("counts only the silence that existing cuts leave", () => {
    const trimmed = new CorrectionReview([gap], { cuts: [{ start: 1.15, end: 2.85 }], inserts: [] }, 1);
    expect(trimmed.previewCorrection("gap")).toMatchObject({ ok: false, reason: "nothing-to-trim" });

    const half = new CorrectionReview([gap], { cuts: [{ start: 1, end: 2 }], inserts: [] }, 1);
    expect(half.previewCorrection("gap")).toMatchObject({ ok: true, preview: { resultingCutSeconds: 0.7 } });
    half.applyPreview();
    // 2-2.15 and 2.85-3 still play: 0.3 s in all.
    expect(half.snapshot().edits.cuts).toEqual([{ start: 1, end: 2 }, { start: 2.15, end: 2.85 }]);
  });

  it("refuses a passage that is already cut", () => {
    const r = new CorrectionReview([repeat], { cuts: [{ start: 4, end: 7 }], inserts: [] }, 1);
    expect(r.previewCorrection("repeat")).toMatchObject({ ok: false, reason: "nothing-to-trim" });
  });
});

describe("applyPreview and undoCorrection", () => {
  it("merges the cuts, keeps unrelated edits and undoes step by step", () => {
    const r = review();
    r.previewCorrection("gap");
    expect(r.applyPreview()).toEqual({ ok: true });
    const first = { cuts: [{ start: 1.15, end: 2.85 }, { start: 10, end: 11 }], inserts: edits().inserts };
    expect(r.snapshot()).toMatchObject({ edits: first, preview: null, canUndo: true });
    r.previewCorrection("repeat");
    r.applyPreview();
    expect(r.snapshot().edits.cuts).toEqual([{ start: 1.15, end: 2.85 }, { start: 5, end: 6.5 }, { start: 10, end: 11 }]);
    expect(statuses(r)).toEqual({ gap: "applied", repeat: "applied", noise: "open" });

    expect(r.undoCorrection()).toEqual({ ok: true });
    expect(r.snapshot().edits).toEqual(first);
    expect(statuses(r)).toEqual({ gap: "applied", repeat: "open", noise: "open" });
    r.undoCorrection();
    expect(r.snapshot()).toMatchObject({ edits: edits(), canUndo: false });
    expect(r.undoCorrection()).toMatchObject({ ok: false, reason: "nothing-to-undo" });
  });

  it("restores the exact prior cuts after merging an overlap", () => {
    const before = { cuts: [{ start: 6, end: 7 }, { start: 0, end: 0.5 }], inserts: [] };
    const r = new CorrectionReview([repeat], before, 1);
    r.previewCorrection("repeat");
    r.applyPreview();
    expect(r.snapshot().edits.cuts).toEqual([{ start: 0, end: 0.5 }, { start: 5, end: 7 }]);
    r.undoCorrection();
    expect(r.snapshot().edits).toEqual(before);
  });

  it("closes a preview worked out against edits that undo takes back", () => {
    const r = review();
    r.previewCorrection("gap");
    r.applyPreview();
    r.previewCorrection("repeat");
    r.undoCorrection();
    expect(r.snapshot().preview).toBeNull();
  });
});

describe("dismissFinding and restoreFinding", () => {
  it("toggles status and clears that finding's preview only", () => {
    const r = review();
    r.previewCorrection("gap");
    r.dismissFinding("noise");
    expect(r.snapshot().preview?.findingId).toBe("gap");
    r.dismissFinding("gap");
    expect(r.snapshot().preview).toBeNull();
    expect(statuses(r)).toEqual({ gap: "dismissed", repeat: "open", noise: "dismissed" });
    r.restoreFinding("gap");
    expect(statuses(r).gap).toBe("open");
  });

  it("leaves an applied finding to undo", () => {
    const r = review();
    r.previewCorrection("gap");
    r.applyPreview();
    expect(r.dismissFinding("gap")).toMatchObject({ ok: false, reason: "applied" });
    expect(r.restoreFinding("gap")).toMatchObject({ ok: false, reason: "applied" });
    expect(r.dismissFinding("nope")).toMatchObject({ ok: false, reason: "unknown" });
  });
});

describe("rescan", () => {
  it("keeps dismissals of findings still present and never touches edits", () => {
    const r = review();
    r.dismissFinding("noise");
    r.dismissFinding("repeat");
    const next = r.rescan([noise, f("new", "gap", 20, 22)], 2);
    expect(next.revision).toBe(2);
    expect(next.findings.map((x) => [x.id, x.status])).toEqual([["noise", "dismissed"], ["new", "open"]]);
    expect(next.edits).toEqual(edits());
    expect(statuses(review()).repeat).toBe("open");
    r.rescan([repeat], 3);
    expect(statuses(r)).toEqual({ repeat: "open" }); // vanished in between, so its dismissal is gone
  });

  it("keeps a preview only for the same revision and an unchanged finding", () => {
    const r = review();
    r.previewCorrection("gap");
    expect(r.rescan([gap], 1).preview?.findingId).toBe("gap");
    expect(r.rescan([gap], 2).preview).toBeNull();
    expect(r.applyPreview()).toMatchObject({ ok: false, reason: "no-preview" });
    r.previewCorrection("gap");
    expect(r.rescan([f("gap", "silence", 1, 4)], 2).preview).toBeNull();
    r.previewCorrection("gap");
    expect(r.rescan([], 2).preview).toBeNull();
  });

  it("can still undo after a revision change drops the corrected finding", () => {
    const r = review();
    r.previewCorrection("gap");
    r.applyPreview();
    expect(r.rescan([noise], 2)).toMatchObject({ canUndo: true });
    expect(r.rescan([gap, noise], 3).findings[0]?.status).toBe("applied"); // its cut is still in place
    r.undoCorrection();
    expect(r.snapshot().edits).toEqual(edits());
    expect(statuses(r).gap).toBe("open");
  });
});

describe("copies", () => {
  it("shares nothing with its inputs or snapshots", () => {
    const findings = [structuredClone(gap)];
    const input = edits();
    const r = new CorrectionReview(findings, input, 1);
    findings[0]!.interval.endSeconds = 99;
    input.cuts.push({ start: 20, end: 21 });
    const result = r.previewCorrection("gap");
    if (result.ok) result.preview.proposedCuts[0]!.start = 0;
    const snapshot = r.snapshot();
    snapshot.edits.cuts.length = 0;
    snapshot.findings[0]!.interval.startSeconds = 50;
    expect(r.snapshot()).toMatchObject({ edits: edits(), preview: { proposedCuts: [{ start: 1.15, end: 2.85 }] } });
    expect(r.snapshot().findings[0]!.interval).toEqual(gap.interval);
  });
});
