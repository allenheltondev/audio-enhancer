import { describe, expect, it } from "vitest";
import type { Edits } from "../api/types";
import { CorrectionReview, type Finding } from "./corrections";

const finding = (id: string, category: string, startSeconds: number, endSeconds: number): Finding =>
  ({ id, category, interval: { startSeconds, endSeconds } });
const gap = finding("gap", "long-gap", 2, 5);
const repeat = finding("repeat", "repetition", 10, 12);
const noise = finding("noise", "clipping", 65, 68);
const findings = [gap, repeat, noise];
const edits: Edits = { cuts: [{ start: 0.5, end: 1 }, { start: 20, end: 21 }], inserts: [{ at: 15, duration: 0.5 }] };

const review = (list: Finding[] = findings, from: Edits = edits) => new CorrectionReview(list, from, 1);
const statuses = (r: CorrectionReview) => Object.fromEntries(r.snapshot().findings.map((f) => [f.id, f.status]));

describe("previewCorrection", () => {
  it("trims the middle of a gap, leaving 0.3 s, without editing", () => {
    for (const category of ["silence", "gap", "long-gap"]) {
      const r = review([{ ...gap, category }]);
      expect(r.previewCorrection("gap")).toEqual({
        ok: true,
        preview: { findingId: "gap", kind: "trim-gap", proposedCuts: [{ start: 2.15, end: 4.85 }], resultingCutSeconds: 4.2 },
      });
      expect(r.snapshot().edits).toEqual(edits);
      expect(r.snapshot().canUndo).toBe(false);
    }
  });

  it("cuts exactly a repeated passage", () => {
    for (const category of ["repeated-phrase", "repetition"]) {
      expect(review([{ ...repeat, category }]).previewCorrection("repeat")).toMatchObject(
        { ok: true, preview: { kind: "cut-passage", proposedCuts: [{ start: 10, end: 12 }] } });
    }
  });

  it("leaves 0.3 s of what still plays when part of the gap is already cut", () => {
    const cut = (start: number, end: number) => review([gap], { cuts: [{ start, end }], inserts: [] });
    expect(cut(2, 3).previewCorrection("gap")).toMatchObject({ preview: { proposedCuts: [{ start: 3.15, end: 4.85 }] } });
    expect(cut(4, 5).previewCorrection("gap")).toMatchObject({ preview: { proposedCuts: [{ start: 2.15, end: 3.85 }] } });
    expect(cut(3, 4).previewCorrection("gap")).toMatchObject({ preview: { proposedCuts: [{ start: 2.15, end: 4.85 }] } });
    expect(cut(2.1, 4.9).previewCorrection("gap")).toMatchObject({ reason: "nothing-to-trim" });
  });

  it("asks for fresh audio for other defects", () => {
    const result = review().previewCorrection("noise");
    expect(result).toMatchObject({ ok: false, reason: "needs-fresh-audio" });
    expect(result).toHaveProperty("guidance", expect.stringContaining("Re-record the passage from 1:05 to 1:08"));
    expect(review([{ ...noise, category: "constructor" }]).previewCorrection("noise")).toMatchObject({ reason: "needs-fresh-audio" });
  });

  it("refuses short gaps, bad intervals and findings that are not open", () => {
    expect(review([finding("g", "gap", 1, 1.3)]).previewCorrection("g")).toMatchObject({ ok: false, reason: "nothing-to-trim" });
    expect(review([finding("g", "gap", 1, 1.1)]).previewCorrection("g")).toMatchObject({ reason: "nothing-to-trim" });
    expect(review([finding("r", "repetition", 3, 3)]).previewCorrection("r")).toMatchObject({ reason: "invalid-interval" });
    expect(review([finding("g", "gap", NaN, 3)]).previewCorrection("g")).toMatchObject({ reason: "invalid-interval" });
    const r = review();
    expect(r.previewCorrection("nope")).toMatchObject({ ok: false, reason: "unknown-finding", guidance: expect.any(String) });
    r.dismissFinding("gap");
    expect(r.previewCorrection("gap")).toMatchObject({ reason: "dismissed" });
    r.previewCorrection("repeat");
    r.applyPreview();
    expect(r.previewCorrection("repeat")).toMatchObject({ reason: "applied" });
  });

  it("drops the earlier preview when the next one is refused", () => {
    const r = review();
    r.previewCorrection("gap");
    r.previewCorrection("noise");
    expect(r.snapshot().preview).toBeNull();
    expect(r.applyPreview()).toMatchObject({ ok: false, reason: "no-preview" });
  });
});

describe("applying and undoing", () => {
  it("keeps unrelated cuts and pauses, and undo restores the exact edits", () => {
    const r = review();
    r.previewCorrection("gap");
    expect(r.applyPreview()).toEqual({ ok: true });
    const trimmed = [{ start: 0.5, end: 1 }, { start: 2.15, end: 4.85 }, { start: 20, end: 21 }];
    expect(r.snapshot()).toMatchObject({ preview: null, canUndo: true });
    expect(r.snapshot().edits).toEqual({ cuts: trimmed, inserts: edits.inserts });
    expect(statuses(r).gap).toBe("applied");

    r.previewCorrection("repeat");
    r.applyPreview();
    expect(r.undoCorrection()).toEqual({ ok: true });
    expect(r.snapshot().edits.cuts).toEqual(trimmed);
    expect(statuses(r)).toMatchObject({ gap: "applied", repeat: "open" });
    r.undoCorrection();
    expect(r.snapshot().edits).toEqual(edits);
    expect(r.snapshot().canUndo).toBe(false);
    expect(statuses(r).gap).toBe("open");
    expect(r.undoCorrection()).toMatchObject({ ok: false, reason: "nothing-to-undo" });
  });

  it("merges a passage with a cut it overlaps and undo splits them again", () => {
    const before = { cuts: [{ start: 11, end: 13 }], inserts: [] };
    const r = review(findings, before);
    expect(r.previewCorrection("repeat")).toMatchObject({ preview: { resultingCutSeconds: 3 } });
    r.applyPreview();
    expect(r.snapshot().edits.cuts).toEqual([{ start: 10, end: 13 }]);
    r.undoCorrection();
    expect(r.snapshot().edits).toEqual(before);
  });

  it("drops an open preview on undo, since the edits it was made for are gone", () => {
    const r = review();
    r.previewCorrection("gap");
    r.applyPreview();
    r.previewCorrection("repeat");
    r.undoCorrection();
    expect(r.snapshot().preview).toBeNull();
  });
});

describe("dismiss and restore", () => {
  it("toggles the status and clears only its own preview", () => {
    const r = review();
    r.previewCorrection("gap");
    r.dismissFinding("repeat");
    expect(r.snapshot().preview?.findingId).toBe("gap");
    r.dismissFinding("gap");
    expect(r.snapshot().preview).toBeNull();
    expect(statuses(r)).toEqual({ gap: "dismissed", repeat: "dismissed", noise: "open" });
    expect(r.restoreFinding("gap")).toEqual({ ok: true });
    expect(statuses(r).gap).toBe("open");
    expect(r.snapshot().edits).toEqual(edits);
  });

  it("refuses unknown and applied findings", () => {
    const r = review();
    expect(r.dismissFinding("nope")).toMatchObject({ reason: "unknown-finding" });
    expect(r.restoreFinding("nope")).toMatchObject({ reason: "unknown-finding" });
    r.previewCorrection("gap");
    r.applyPreview();
    expect(r.dismissFinding("gap")).toMatchObject({ reason: "applied" });
    expect(r.restoreFinding("gap")).toMatchObject({ reason: "applied" });
  });
});

describe("rescan", () => {
  it("keeps dismissals for findings still there and leaves the edits alone", () => {
    const r = review();
    r.dismissFinding("gap");
    r.dismissFinding("noise");
    const snapshot = r.rescan([gap, repeat, finding("new", "gap", 30, 32)], 2);
    expect(snapshot.revision).toBe(2);
    expect(statuses(r)).toEqual({ gap: "dismissed", repeat: "open", new: "open" });
    expect(snapshot.edits).toEqual(edits);
    r.rescan(findings, 3);
    expect(statuses(r).noise).toBe("open"); // it vanished, so its dismissal did too
  });

  it("invalidates the preview on a revision change, not on the same revision", () => {
    const r = review();
    r.previewCorrection("gap");
    expect(r.rescan(findings, 1).preview?.findingId).toBe("gap");
    expect(r.rescan(findings, 2).preview).toBeNull();
    expect(r.applyPreview()).toMatchObject({ reason: "no-preview" });
  });

  it("drops a preview whose finding is gone or has moved", () => {
    const r = review();
    r.previewCorrection("gap");
    expect(r.rescan([repeat], 1).preview).toBeNull();
    r.previewCorrection("repeat");
    expect(r.rescan([finding("repeat", "repetition", 10, 11)], 1).preview).toBeNull();
  });

  it("can still undo a correction after the revision changes and its finding vanishes", () => {
    const r = review();
    r.previewCorrection("gap");
    r.applyPreview();
    expect(r.rescan([repeat], 2).canUndo).toBe(true);
    expect(r.rescan(findings, 3).findings[0]?.status).toBe("applied");
    r.rescan([repeat], 4);
    r.undoCorrection();
    expect(r.snapshot().edits).toEqual(edits);
  });
});

it("hands out and takes in copies", () => {
  const list = structuredClone(findings);
  const from = structuredClone(edits);
  const r = new CorrectionReview(list, from, 1);
  list[0]!.interval.endSeconds = 99;
  from.cuts.length = 0;
  const result = r.previewCorrection("gap");
  if (result.ok) result.preview.proposedCuts[0]!.end = 99;
  const snapshot = r.snapshot();
  snapshot.edits.cuts.length = 0;
  snapshot.findings[0]!.interval.startSeconds = 99;
  snapshot.preview!.proposedCuts.length = 0;
  expect(r.snapshot().edits).toEqual(edits);
  expect(r.snapshot().findings[0]?.interval).toEqual(gap.interval);
  expect(r.snapshot().preview?.proposedCuts).toEqual([{ start: 2.15, end: 4.85 }]);
});
