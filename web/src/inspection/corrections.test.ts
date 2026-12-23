// Correction review: previews that never auto-edit, apply and undo, dismiss/restore, rescan.
import { describe, expect, it } from "vitest";
import type { Edits } from "../api/types";
import { CorrectionReview, type Finding } from "./corrections";

const finding = (id: string, category: string, startSeconds: number, endSeconds: number): Finding =>
  ({ id, category, interval: { startSeconds, endSeconds } });

const gap = (id: string, start: number, end: number) => finding(id, "long-gap", start, end);
const repeat = (id: string, start: number, end: number) => finding(id, "repeated-phrase", start, end);

const edits = (cuts: [number, number][] = [], inserts: [number, number][] = []): Edits => ({
  cuts: cuts.map(([start, end]) => ({ start, end })),
  inserts: inserts.map(([at, duration]) => ({ at, duration })),
});

describe("trim-gap preview", () => {
  it("cuts the middle of the gap, leaving 0.3 s split evenly on both sides", () => {
    const review = new CorrectionReview([gap("g1", 1.0, 2.8)], edits(), 1);
    const result = review.previewCorrection("g1");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.preview.kind).toBe("trim-gap");
    expect(result.preview.findingId).toBe("g1");
    expect(result.preview.proposedCuts).toEqual([{ start: 1.15, end: 2.65 }]);
    expect(result.preview.resultingCutSeconds).toBeCloseTo(1.5);
    // 0.15 s of silence left before the cut and after it.
    const cut = result.preview.proposedCuts[0]!;
    expect(cut.start - 1.0).toBeCloseTo(0.15);
    expect(2.8 - cut.end).toBeCloseTo(0.15);
  });

  it("accepts silence, gap and long-gap categories, case-insensitively", () => {
    for (const category of ["silence", "gap", "long-gap", "Long-Gap"]) {
      const review = new CorrectionReview([finding("g", category, 0, 2)], edits(), 1);
      expect(review.previewCorrection("g").ok).toBe(true);
    }
  });

  it("refuses a gap that is already short, without throwing", () => {
    const review = new CorrectionReview([gap("g1", 1.0, 1.3), gap("g2", 2.0, 2.1)], edits(), 1);
    for (const id of ["g1", "g2"]) {
      const result = review.previewCorrection(id);
      expect(result).toMatchObject({ ok: false, reason: "nothing-to-trim" });
      if (!result.ok) expect(result.guidance.length).toBeGreaterThan(0);
    }
  });

  it("never mutates the edits", () => {
    const before = edits([[10, 12]], [[20, 0.5]]);
    const review = new CorrectionReview([gap("g1", 1.0, 2.8)], before, 1);
    review.previewCorrection("g1");
    expect(review.snapshot().edits).toEqual(before);
    expect(before).toEqual(edits([[10, 12]], [[20, 0.5]]));
  });
});

describe("cut-passage preview", () => {
  it("cuts exactly the interval, for repeated-phrase and repetition", () => {
    for (const category of ["repeated-phrase", "repetition"]) {
      const review = new CorrectionReview([finding("r1", category, 3.0, 5.5)], edits(), 1);
      const result = review.previewCorrection("r1");
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.preview.kind).toBe("cut-passage");
      expect(result.preview.proposedCuts).toEqual([{ start: 3.0, end: 5.5 }]);
      expect(result.preview.resultingCutSeconds).toBeCloseTo(2.5);
    }
  });
});

describe("refusals", () => {
  it("refuses categories that need fresh audio, with guidance to re-record", () => {
    const review = new CorrectionReview([finding("c1", "cough", 1, 2), finding("n1", "noise", 3, 4)], edits(), 1);
    for (const id of ["c1", "n1"]) {
      const result = review.previewCorrection(id);
      expect(result).toMatchObject({ ok: false, reason: "needs-fresh-audio" });
      if (!result.ok) expect(result.guidance).toMatch(/re-record/i);
    }
    expect(review.snapshot().edits).toEqual(edits());
  });

  it("refuses unknown, dismissed and applied findings, and never throws", () => {
    const review = new CorrectionReview([gap("g1", 1.0, 2.8)], edits(), 1);
    expect(review.previewCorrection("nope")).toMatchObject({ ok: false, reason: "unknown-finding" });
    review.dismissFinding("g1");
    expect(review.previewCorrection("g1")).toMatchObject({ ok: false, reason: "finding-dismissed" });
    review.restoreFinding("g1");
    review.previewCorrection("g1");
    review.applyPreview();
    expect(review.previewCorrection("g1")).toMatchObject({ ok: false, reason: "already-applied" });
  });

  it("a refusal leaves the previous preview and the edits alone", () => {
    const review = new CorrectionReview([gap("g1", 1.0, 2.8), finding("c1", "cough", 5, 6)], edits(), 1);
    review.previewCorrection("g1");
    expect(review.previewCorrection("c1").ok).toBe(false);
    expect(review.snapshot().preview?.findingId).toBe("g1");
    expect(review.snapshot().edits).toEqual(edits());
  });
});

describe("applyPreview", () => {
  it("refuses when there is no preview", () => {
    const review = new CorrectionReview([gap("g1", 1.0, 2.8)], edits(), 1);
    expect(review.applyPreview()).toMatchObject({ ok: false, reason: "no-preview" });
    expect(review.snapshot().edits).toEqual(edits());
    expect(review.snapshot().findings[0]!.status).toBe("open");
  });

  it("merges the proposed cuts, preserving unrelated cuts and inserts, and marks the finding applied", () => {
    const review = new CorrectionReview(
      [gap("g1", 1.0, 2.8), repeat("r1", 10.0, 12.0)],
      edits([[5.0, 6.0], [20.0, 21.0]], [[30.0, 0.5]]),
      1,
    );
    review.previewCorrection("g1");
    const result = review.applyPreview();
    expect(result.ok).toBe(true);
    const snapshot = review.snapshot();
    expect(snapshot.edits.cuts).toEqual([
      { start: 1.15, end: 2.65 },
      { start: 5.0, end: 6.0 },
      { start: 20.0, end: 21.0 },
    ]);
    expect(snapshot.edits.inserts).toEqual([{ at: 30.0, duration: 0.5 }]);
    expect(snapshot.findings.find((f) => f.id === "g1")!.status).toBe("applied");
    expect(snapshot.findings.find((f) => f.id === "r1")!.status).toBe("open");
    expect(snapshot.preview).toBeNull();
    expect(snapshot.canUndo).toBe(true);
  });

  it("merges a proposed cut that overlaps an existing cut into one", () => {
    const review = new CorrectionReview([repeat("r1", 5.5, 8.0)], edits([[5.0, 6.0]]), 1);
    review.previewCorrection("r1");
    review.applyPreview();
    expect(review.snapshot().edits.cuts).toEqual([{ start: 5.0, end: 8.0 }]);
  });
});

describe("undoCorrection", () => {
  it("restores the exact prior edits and reopens the finding", () => {
    const prior = edits([[5.0, 6.0]], [[30.0, 0.5]]);
    const review = new CorrectionReview([gap("g1", 1.0, 2.8)], prior, 1);
    review.previewCorrection("g1");
    review.applyPreview();
    expect(review.snapshot().edits.cuts).toHaveLength(2);
    const result = review.undoCorrection();
    expect(result.ok).toBe(true);
    const snapshot = review.snapshot();
    expect(snapshot.edits).toEqual(prior);
    expect(snapshot.findings[0]!.status).toBe("open");
    expect(snapshot.canUndo).toBe(false);
  });

  it("refuses when there is nothing to undo", () => {
    const review = new CorrectionReview([gap("g1", 1.0, 2.8)], edits(), 1);
    expect(review.undoCorrection()).toMatchObject({ ok: false, reason: "nothing-to-undo" });
  });

  it("undoes applies one at a time, most recent first", () => {
    const review = new CorrectionReview([gap("g1", 1.0, 2.8), repeat("r1", 10.0, 12.0)], edits(), 1);
    review.previewCorrection("g1");
    review.applyPreview();
    review.previewCorrection("r1");
    review.applyPreview();
    expect(review.snapshot().edits.cuts).toHaveLength(2);
    review.undoCorrection();
    let snapshot = review.snapshot();
    expect(snapshot.edits.cuts).toEqual([{ start: 1.15, end: 2.65 }]);
    expect(snapshot.findings.find((f) => f.id === "r1")!.status).toBe("open");
    expect(snapshot.findings.find((f) => f.id === "g1")!.status).toBe("applied");
    expect(snapshot.canUndo).toBe(true);
    review.undoCorrection();
    snapshot = review.snapshot();
    expect(snapshot.edits).toEqual(edits());
    expect(snapshot.findings.every((f) => f.status === "open")).toBe(true);
    expect(snapshot.canUndo).toBe(false);
  });
});

describe("dismiss and restore", () => {
  it("toggles the status and dismissing clears the finding's preview", () => {
    const review = new CorrectionReview([gap("g1", 1.0, 2.8), gap("g2", 5.0, 7.0)], edits(), 1);
    review.previewCorrection("g1");
    let snapshot = review.dismissFinding("g1");
    expect(snapshot.findings.find((f) => f.id === "g1")!.status).toBe("dismissed");
    expect(snapshot.preview).toBeNull();
    expect(snapshot.findings.find((f) => f.id === "g2")!.status).toBe("open");
    snapshot = review.restoreFinding("g1");
    expect(snapshot.findings.find((f) => f.id === "g1")!.status).toBe("open");
  });

  it("leaves other findings' previews alone and ignores unknown ids", () => {
    const review = new CorrectionReview([gap("g1", 1.0, 2.8), gap("g2", 5.0, 7.0)], edits(), 1);
    review.previewCorrection("g2");
    review.dismissFinding("g1");
    expect(review.snapshot().preview?.findingId).toBe("g2");
    expect(() => {
      review.dismissFinding("nope");
      review.restoreFinding("nope");
    }).not.toThrow();
    expect(review.snapshot().findings).toHaveLength(2);
  });
});

describe("rescan", () => {
  it("keeps dismissals for findings still present, opens new ones, drops vanished ones, and leaves edits untouched", () => {
    const review = new CorrectionReview([gap("g1", 1.0, 2.8), gap("g2", 5.0, 7.0)], edits([[20, 21]]), 1);
    review.dismissFinding("g1");
    review.previewCorrection("g2");
    review.applyPreview();
    const snapshot = review.rescan(
      [gap("g1", 1.0, 2.8), gap("g3", 9.0, 11.0), repeat("r1", 13.0, 14.0)],
      1,
    );
    expect(snapshot.findings.map((f) => [f.id, f.status])).toEqual([
      ["g1", "dismissed"],
      ["g3", "open"],
      ["r1", "open"],
    ]);
    expect(snapshot.edits.cuts).toEqual([
      { start: 5.15, end: 6.85 },
      { start: 20, end: 21 },
    ]);
    expect(snapshot.revision).toBe(1);
  });

  it("keeps a surviving preview on a same-revision rescan", () => {
    const review = new CorrectionReview([gap("g1", 1.0, 2.8), gap("g2", 5.0, 7.0)], edits(), 1);
    review.previewCorrection("g1");
    const snapshot = review.rescan([gap("g1", 1.0, 2.8), gap("g2", 5.0, 7.0)], 1);
    expect(snapshot.preview?.findingId).toBe("g1");
  });

  it("drops the preview when its finding vanished or was dismissed", () => {
    const review = new CorrectionReview([gap("g1", 1.0, 2.8), gap("g2", 5.0, 7.0)], edits(), 1);
    review.previewCorrection("g1");
    expect(review.rescan([gap("g2", 5.0, 7.0)], 1).preview).toBeNull();
    review.previewCorrection("g2");
    review.dismissFinding("g2");
    expect(review.rescan([gap("g2", 5.0, 7.0)], 1).preview).toBeNull();
  });

  it("invalidates any open preview on a revision change", () => {
    const review = new CorrectionReview([gap("g1", 1.0, 2.8)], edits(), 1);
    review.previewCorrection("g1");
    const snapshot = review.rescan([gap("g1", 1.0, 2.8)], 2);
    expect(snapshot.preview).toBeNull();
    expect(snapshot.revision).toBe(2);
    // The finding is still open, so a fresh preview works on the new revision.
    expect(review.previewCorrection("g1").ok).toBe(true);
  });
});

describe("snapshots", () => {
  it("are copies: mutating one changes nothing", () => {
    const review = new CorrectionReview([gap("g1", 1.0, 2.8)], edits([[5, 6]], [[7, 0.5]]), 1);
    review.previewCorrection("g1");
    const snapshot = review.snapshot();
    snapshot.edits.cuts.push({ start: 100, end: 101 });
    snapshot.edits.inserts[0]!.duration = 99;
    snapshot.findings[0]!.status = "dismissed";
    snapshot.findings[0]!.interval.startSeconds = 99;
    snapshot.preview!.proposedCuts[0]!.start = 99;
    const fresh = review.snapshot();
    expect(fresh.edits).toEqual(edits([[5, 6]], [[7, 0.5]]));
    expect(fresh.findings[0]!.status).toBe("open");
    expect(fresh.findings[0]!.interval.startSeconds).toBe(1.0);
    expect(fresh.preview!.proposedCuts[0]!.start).toBeCloseTo(1.15);
  });

  it("does not retain the constructor's finding or edit objects", () => {
    const findings = [gap("g1", 1.0, 2.8)];
    const original = edits([[5, 6]]);
    const review = new CorrectionReview(findings, original, 1);
    findings[0]!.interval.startSeconds = 99;
    original.cuts[0]!.start = 99;
    const snapshot = review.snapshot();
    expect(snapshot.findings[0]!.interval.startSeconds).toBe(1.0);
    expect(snapshot.edits.cuts[0]!.start).toBe(5);
  });
});
