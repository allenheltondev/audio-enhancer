// The correction review: previews that never edit by themselves, applying and undoing them,
// dismiss/restore, and what a rescan keeps.
import { describe, expect, it } from "vitest";
import type { Edits } from "../api/types";
import { CorrectionReview, TRIM_GAP_KEEP, type Finding } from "./corrections";

const finding = (id: string, category: string, startSeconds: number, endSeconds: number): Finding => ({
  id,
  category,
  interval: { startSeconds, endSeconds },
});

const gap = (id: string, start: number, end: number, category = "long-gap") => finding(id, category, start, end);
const edits = (cuts: [number, number][] = [], inserts: [number, number][] = []): Edits => ({
  cuts: cuts.map(([start, end]) => ({ start, end })),
  inserts: inserts.map(([at, duration]) => ({ at, duration })),
});

const statusOf = (review: CorrectionReview, id: string) =>
  review.snapshot().findings.find((f) => f.id === id)?.status;

describe("snapshot", () => {
  it("starts with every finding open, no preview and nothing to undo", () => {
    const review = new CorrectionReview([gap("a", 1, 2.8), finding("b", "noise", 5, 6)], edits([[10, 11]], [[3, 0.5]]), 7);
    const snap = review.snapshot();
    expect(snap.revision).toBe(7);
    expect(snap.findings.map((f) => [f.id, f.status])).toEqual([["a", "open"], ["b", "open"]]);
    expect(snap.edits).toEqual(edits([[10, 11]], [[3, 0.5]]));
    expect(snap.preview).toBeNull();
    expect(snap.canUndo).toBe(false);
  });

  it("is a copy: mutating it, or the constructor's inputs, changes nothing", () => {
    const findings = [gap("a", 1, 2.8)];
    const original = edits([[10, 11]], [[3, 0.5]]);
    const review = new CorrectionReview(findings, original, 1);
    findings[0]!.interval.startSeconds = 99;
    original.cuts[0]!.start = 99;
    const snap = review.snapshot();
    snap.findings[0]!.interval.startSeconds = 99;
    snap.findings[0]!.status = "dismissed";
    snap.edits.cuts.push({ start: 0, end: 1 });
    snap.edits.inserts[0]!.duration = 99;
    expect(review.snapshot().findings[0]).toEqual({ ...gap("a", 1, 2.8), status: "open" });
    expect(review.snapshot().edits).toEqual(edits([[10, 11]], [[3, 0.5]]));
  });
});

describe("previewCorrection", () => {
  it("trims a gap in the middle, leaving 0.3 s of it, without touching the edits", () => {
    for (const category of ["silence", "gap", "long-gap"]) {
      const before = edits([[10, 11]], [[3, 0.5]]);
      const review = new CorrectionReview([finding("a", category, 1, 2.8)], before, 1);
      const result = review.previewCorrection("a");
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(result.preview.findingId).toBe("a");
      expect(result.preview.kind).toBe("trim-gap");
      expect(result.preview.proposedCuts).toEqual([{ start: 1 + TRIM_GAP_KEEP / 2, end: 2.8 - TRIM_GAP_KEEP / 2 }]);
      expect(result.preview.resultingCutSeconds).toBeCloseTo(1.8 - TRIM_GAP_KEEP);
      // Never auto-edits: the edits are exactly as they were, and the preview is open.
      expect(review.snapshot().edits).toEqual(before);
      expect(review.snapshot().preview).toEqual(result.preview);
      expect(statusOf(review, "a")).toBe("open");
    }
  });

  it("leaves the silence split evenly on either side of the cut", () => {
    const review = new CorrectionReview([gap("a", 1, 2.8)], edits(), 1);
    const result = review.previewCorrection("a");
    if (!result.ok) throw new Error("expected a preview");
    const [cut] = result.preview.proposedCuts;
    expect(cut!.start - 1).toBeCloseTo(2.8 - cut!.end);
    expect(cut!.start - 1 + (2.8 - cut!.end)).toBeCloseTo(TRIM_GAP_KEEP);
  });

  it("cuts exactly the interval of a repeated passage", () => {
    for (const category of ["repeated-phrase", "repetition"]) {
      const review = new CorrectionReview([finding("a", category, 10, 12.5)], edits([[1, 2]]), 1);
      const result = review.previewCorrection("a");
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(result.preview.kind).toBe("cut-passage");
      expect(result.preview.proposedCuts).toEqual([{ start: 10, end: 12.5 }]);
      expect(result.preview.resultingCutSeconds).toBeCloseTo(2.5);
      expect(review.snapshot().edits).toEqual(edits([[1, 2]]));
    }
  });

  it("refuses defects that need fresh audio, with guidance to re-record", () => {
    for (const category of ["noise", "echo", "clipping", "background-music", "mispronunciation"]) {
      const review = new CorrectionReview([finding("a", category, 1, 2)], edits(), 1);
      const result = review.previewCorrection("a");
      expect(result).toMatchObject({ ok: false, reason: "needs-fresh-audio" });
      if (result.ok) continue;
      expect(result.guidance).toMatch(/re-record/i);
      expect(review.snapshot().preview).toBeNull();
      expect(review.snapshot().edits).toEqual(edits());
    }
  });

  it("refuses a gap that is already short (nothing-to-trim)", () => {
    for (const [start, end] of [[1, 1.2], [1, 1 + TRIM_GAP_KEEP], [1, 1.05]] as [number, number][]) {
      const review = new CorrectionReview([gap("a", start, end)], edits(), 1);
      expect(review.previewCorrection("a")).toMatchObject({ ok: false, reason: "nothing-to-trim" });
      expect(review.snapshot().preview).toBeNull();
    }
  });

  it("refuses unknown, dismissed and applied findings without throwing", () => {
    const review = new CorrectionReview([gap("a", 1, 2.8), gap("b", 5, 7)], edits(), 1);
    expect(review.previewCorrection("nope")).toMatchObject({ ok: false, reason: "unknown-finding" });
    review.dismissFinding("a");
    expect(review.previewCorrection("a")).toMatchObject({ ok: false, reason: "dismissed" });
    review.previewCorrection("b");
    review.applyPreview();
    expect(review.previewCorrection("b")).toMatchObject({ ok: false, reason: "applied" });
  });

  it("keeps an existing preview when another preview is refused", () => {
    const review = new CorrectionReview([gap("a", 1, 2.8), finding("b", "noise", 5, 6)], edits(), 1);
    review.previewCorrection("a");
    const preview = review.snapshot().preview;
    expect(review.previewCorrection("b").ok).toBe(false);
    expect(review.snapshot().preview).toEqual(preview);
  });
});

describe("applyPreview", () => {
  it("refuses when there is no preview", () => {
    const review = new CorrectionReview([gap("a", 1, 2.8)], edits(), 1);
    expect(review.applyPreview()).toMatchObject({ ok: false, reason: "no-preview" });
    expect(review.snapshot().edits).toEqual(edits());
    expect(statusOf(review, "a")).toBe("open");
  });

  it("merges the proposed cuts into the edits, preserving unrelated cuts and inserts", () => {
    const review = new CorrectionReview(
      [gap("a", 1, 2.8), finding("b", "repeated-phrase", 20, 22)],
      edits([[10, 11]], [[3, 0.5]]),
      1,
    );
    review.previewCorrection("a");
    expect(review.applyPreview()).toEqual({ ok: true });
    const snap = review.snapshot();
    expect(snap.edits.cuts).toEqual([
      { start: 1 + TRIM_GAP_KEEP / 2, end: 2.8 - TRIM_GAP_KEEP / 2 },
      { start: 10, end: 11 },
    ]);
    expect(snap.edits.inserts).toEqual([{ at: 3, duration: 0.5 }]);
    expect(statusOf(review, "a")).toBe("applied");
    expect(statusOf(review, "b")).toBe("open");
    expect(snap.preview).toBeNull();
    expect(snap.canUndo).toBe(true);
    // The preview is consumed: applying again refuses.
    expect(review.applyPreview()).toMatchObject({ ok: false, reason: "no-preview" });
  });

  it("merges a proposed cut that overlaps an existing cut", () => {
    const review = new CorrectionReview([finding("a", "repetition", 10.5, 12)], edits([[10, 11]]), 1);
    review.previewCorrection("a");
    review.applyPreview();
    expect(review.snapshot().edits.cuts).toEqual([{ start: 10, end: 12 }]);
  });

  it("applies several corrections, each undoable in turn", () => {
    const review = new CorrectionReview([gap("a", 1, 2.8), finding("b", "repeated-phrase", 20, 22)], edits([[10, 11]]), 1);
    review.previewCorrection("a");
    review.applyPreview();
    review.previewCorrection("b");
    review.applyPreview();
    expect(review.snapshot().edits.cuts).toEqual([
      { start: 1 + TRIM_GAP_KEEP / 2, end: 2.8 - TRIM_GAP_KEEP / 2 },
      { start: 10, end: 11 },
      { start: 20, end: 22 },
    ]);
    expect(review.snapshot().canUndo).toBe(true);
    expect(review.undoCorrection()).toEqual({ ok: true });
    expect(statusOf(review, "b")).toBe("open");
    expect(statusOf(review, "a")).toBe("applied");
    expect(review.snapshot().edits.cuts).toEqual([
      { start: 1 + TRIM_GAP_KEEP / 2, end: 2.8 - TRIM_GAP_KEEP / 2 },
      { start: 10, end: 11 },
    ]);
  });
});

describe("undoCorrection", () => {
  it("restores the exact prior edits and reopens the finding", () => {
    const before = edits([[10, 11]], [[3, 0.5]]);
    const review = new CorrectionReview([gap("a", 1, 2.8)], before, 1);
    review.previewCorrection("a");
    review.applyPreview();
    expect(review.undoCorrection()).toEqual({ ok: true });
    const snap = review.snapshot();
    expect(snap.edits).toEqual(before);
    expect(statusOf(review, "a")).toBe("open");
    expect(snap.canUndo).toBe(false);
    expect(review.undoCorrection()).toMatchObject({ ok: false, reason: "nothing-to-undo" });
  });

  it("undoes only its own correction, leaving unrelated edits alone", () => {
    const review = new CorrectionReview(
      [gap("a", 1, 2.8), finding("b", "repeated-phrase", 20, 22)],
      edits([[10, 11]], [[3, 0.5]]),
      1,
    );
    review.previewCorrection("a");
    review.applyPreview();
    review.previewCorrection("b");
    review.applyPreview();
    review.undoCorrection();
    review.undoCorrection();
    expect(review.snapshot().edits).toEqual(edits([[10, 11]], [[3, 0.5]]));
    expect(statusOf(review, "a")).toBe("open");
    expect(statusOf(review, "b")).toBe("open");
    expect(review.snapshot().canUndo).toBe(false);
  });

  it("lets a reopened finding be previewed and applied again", () => {
    const review = new CorrectionReview([gap("a", 1, 2.8)], edits(), 1);
    review.previewCorrection("a");
    review.applyPreview();
    review.undoCorrection();
    expect(review.previewCorrection("a").ok).toBe(true);
    expect(review.applyPreview()).toEqual({ ok: true });
    expect(statusOf(review, "a")).toBe("applied");
  });
});

describe("dismiss and restore", () => {
  it("toggle a finding between open and dismissed", () => {
    const review = new CorrectionReview([gap("a", 1, 2.8)], edits(), 1);
    review.dismissFinding("a");
    expect(statusOf(review, "a")).toBe("dismissed");
    review.restoreFinding("a");
    expect(statusOf(review, "a")).toBe("open");
  });

  it("clears the finding's preview when dismissed", () => {
    const review = new CorrectionReview([gap("a", 1, 2.8), gap("b", 5, 7)], edits(), 1);
    review.previewCorrection("a");
    review.previewCorrection("b");
    review.dismissFinding("b");
    expect(review.snapshot().preview).toBeNull();
    expect(review.applyPreview()).toMatchObject({ ok: false, reason: "no-preview" });
    // Another finding's preview is untouched.
    review.previewCorrection("a");
    review.dismissFinding("b");
    expect(review.snapshot().preview?.findingId).toBe("a");
  });

  it("leaves unknown ids and applied findings alone, and never throws", () => {
    const review = new CorrectionReview([gap("a", 1, 2.8)], edits(), 1);
    review.dismissFinding("nope");
    review.restoreFinding("nope");
    review.previewCorrection("a");
    review.applyPreview();
    review.dismissFinding("a");
    expect(statusOf(review, "a")).toBe("applied");
    review.restoreFinding("a");
    expect(statusOf(review, "a")).toBe("applied");
    // Only undo reopens an applied finding.
    review.undoCorrection();
    expect(statusOf(review, "a")).toBe("open");
  });
});

describe("rescan", () => {
  it("keeps dismissals for findings still present, opens new ones, drops vanished ones, and leaves the edits alone", () => {
    const before = edits([[10, 11]], [[3, 0.5]]);
    const review = new CorrectionReview([gap("a", 1, 2.8), gap("b", 5, 7), gap("c", 9, 11)], before, 1);
    review.dismissFinding("a");
    review.previewCorrection("b");
    review.applyPreview();
    const snap = review.rescan([gap("a", 1, 2.8), gap("b", 5, 7), gap("d", 20, 22)], 1);
    expect(snap.findings.map((f) => [f.id, f.status])).toEqual([
      ["a", "dismissed"],
      ["b", "applied"],
      ["d", "open"],
    ]);
    expect(snap.edits).toEqual(review.snapshot().edits);
    expect(snap.edits.cuts.length).toBe(2); // the applied trim plus the unrelated cut
    expect(snap.edits.inserts).toEqual([{ at: 3, duration: 0.5 }]);
    expect(snap.revision).toBe(1);
  });

  it("invalidates the open preview when the revision changes, even if the finding survives", () => {
    const review = new CorrectionReview([gap("a", 1, 2.8)], edits(), 1);
    review.previewCorrection("a");
    const snap = review.rescan([gap("a", 1, 2.8)], 2);
    expect(snap.revision).toBe(2);
    expect(snap.preview).toBeNull();
    expect(snap.findings[0]!.status).toBe("open");
    expect(review.applyPreview()).toMatchObject({ ok: false, reason: "no-preview" });
  });

  it("keeps a surviving preview on a same-revision rescan", () => {
    const review = new CorrectionReview([gap("a", 1, 2.8), gap("b", 5, 7)], edits(), 3);
    review.previewCorrection("a");
    const preview = review.snapshot().preview;
    const snap = review.rescan([gap("a", 1, 2.8), gap("b", 5, 7), gap("c", 9, 10)], 3);
    expect(snap.preview).toEqual(preview);
    expect(review.applyPreview()).toEqual({ ok: true });
  });

  it("drops the preview when its finding vanishes, and keeps undo working across a rescan", () => {
    const before = edits([[10, 11]]);
    const review = new CorrectionReview([gap("a", 1, 2.8), gap("b", 5, 7)], before, 1);
    review.previewCorrection("a");
    review.applyPreview();
    review.previewCorrection("b");
    const snap = review.rescan([gap("a", 1, 2.8)], 1);
    expect(snap.preview).toBeNull();
    expect(snap.findings.map((f) => f.id)).toEqual(["a"]);
    // The edits still hold the applied trim, and undo still restores the exact prior edits.
    expect(snap.edits.cuts).toHaveLength(2);
    expect(review.undoCorrection()).toEqual({ ok: true });
    expect(review.snapshot().edits).toEqual(before);
    expect(review.snapshot().canUndo).toBe(false);
  });

  it("returns copies, like snapshot()", () => {
    const review = new CorrectionReview([gap("a", 1, 2.8)], edits(), 1);
    const snap = review.rescan([gap("a", 1, 2.8)], 1);
    snap.findings[0]!.status = "dismissed";
    snap.edits.cuts.push({ start: 0, end: 1 });
    expect(statusOf(review, "a")).toBe("open");
    expect(review.snapshot().edits.cuts).toHaveLength(0);
  });
});
