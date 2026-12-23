import { describe, expect, it } from "vitest";
import { JOURNEY_GAP_KEEP_SECONDS, ReviewJourney, type JourneyFinding } from "./reviewJourney";

const finding = (id: string, category: string, startSeconds: number, endSeconds: number, extra: Record<string, unknown> = {}): JourneyFinding => ({
  id,
  category,
  interval: { startSeconds, endSeconds },
  ...extra,
});

const gap = (id: string, start: number, end: number) => finding(id, "gap", start, end);
const repetition = (id: string, start: number, end: number) => finding(id, "repeated-phrase", start, end);

describe("initial state", () => {
  it("matches the pinned initial snapshot", () => {
    expect(new ReviewJourney().snapshot()).toEqual({
      phase: "idle",
      revision: null,
      scanCount: 0,
      selectedId: null,
      findings: [],
      edits: { cuts: [] },
      preview: null,
      canUndo: false,
      summary: { open: 0, dismissed: 0, applied: 0 },
    });
  });

  it("pins JOURNEY_GAP_KEEP_SECONDS", () => {
    expect(JOURNEY_GAP_KEEP_SECONDS).toBe(0.3);
  });
});

describe("scan", () => {
  it("moves idle -> reviewing with all findings open", () => {
    const journey = new ReviewJourney();
    const result = journey.scan([gap("a", 1, 3), gap("b", 5, 7)], "rev-1");
    expect(result).toEqual({ ok: true });
    const snapshot = journey.snapshot();
    expect(snapshot.phase).toBe("reviewing");
    expect(snapshot.scanCount).toBe(1);
    expect(snapshot.revision).toBe("rev-1");
    expect(snapshot.findings.map((f) => [f.id, f.status])).toEqual([["a", "open"], ["b", "open"]]);
    expect(snapshot.summary).toEqual({ open: 2, dismissed: 0, applied: 0 });
  });

  it("accepts an empty findings list", () => {
    const journey = new ReviewJourney();
    expect(journey.scan([], "rev-1")).toEqual({ ok: true });
    expect(journey.snapshot().phase).toBe("reviewing");
    expect(journey.snapshot().findings).toEqual([]);
  });

  it("refuses a second scan with already-scanned", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 3)], "rev-1");
    const result = journey.scan([gap("b", 5, 7)], "rev-2");
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ reason: "already-scanned" });
    expect((result as { guidance: string }).guidance).toBeTruthy();
    // No state change.
    expect(journey.snapshot().findings.map((f) => f.id)).toEqual(["a"]);
    expect(journey.snapshot().revision).toBe("rev-1");
  });

  it("refuses invalid findings with no state change", () => {
    const cases: JourneyFinding[][] = [
      [finding("", "gap", 1, 3)],
      [gap("a", 1, 3), gap("a", 5, 7)],
      [gap("a", -1, 3)],
      [gap("a", 3, 3)],
      [gap("a", 5, 3)],
      [finding("a", "gap", Number.NaN, 3)],
      [finding("a", "gap", 1, Number.POSITIVE_INFINITY)],
    ];
    for (const findings of cases) {
      const journey = new ReviewJourney();
      const result = journey.scan(findings, "rev-1");
      expect(result.ok).toBe(false);
      expect(result).toMatchObject({ reason: "invalid-findings" });
      expect(journey.snapshot().phase).toBe("idle");
      expect(journey.snapshot().scanCount).toBe(0);
      expect(journey.snapshot().findings).toEqual([]);
    }
  });

  it("keeps the exact input order, never re-sorted", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("z", 50, 60), gap("a", 1, 2), gap("m", 10, 20)], "rev-1");
    expect(journey.snapshot().findings.map((f) => f.id)).toEqual(["z", "a", "m"]);
  });

  it("carries extra fields and severity through to the snapshot", () => {
    const journey = new ReviewJourney();
    journey.scan([finding("a", "gap", 1, 3, { severity: "high", detector: "silence-v2" })], "rev-1");
    expect(journey.snapshot().findings[0]).toMatchObject({ id: "a", severity: "high", detector: "silence-v2", status: "open" });
  });
});

describe("select", () => {
  it("selects an open finding without creating a preview or changing phase", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 3)], "rev-1");
    expect(journey.select("a")).toEqual({ ok: true });
    const snapshot = journey.snapshot();
    expect(snapshot.selectedId).toBe("a");
    expect(snapshot.preview).toBeNull();
    expect(snapshot.phase).toBe("reviewing");
  });

  it("refuses an unknown id", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 3)], "rev-1");
    expect(journey.select("nope")).toMatchObject({ ok: false, reason: "unknown-finding" });
    expect(journey.snapshot().selectedId).toBeNull();
  });

  it("refuses dismissed and applied findings with not-open", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 3), gap("b", 5, 7)], "rev-1");
    journey.dismiss("a");
    expect(journey.select("a")).toMatchObject({ ok: false, reason: "not-open" });
    journey.previewCorrection("b");
    journey.applyPreview();
    expect(journey.select("b")).toMatchObject({ ok: false, reason: "not-open" });
  });
});

describe("previewCorrection", () => {
  it("refuses with no-selection when nothing is selected and no id is given", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 3)], "rev-1");
    expect(journey.previewCorrection()).toMatchObject({ ok: false, reason: "no-selection" });
  });

  it("defaults to the selection", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 5)], "rev-1");
    journey.select("a");
    const result = journey.previewCorrection();
    expect(result.ok).toBe(true);
    expect(journey.snapshot().preview?.findingId).toBe("a");
  });

  it("refuses an unknown id", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 3)], "rev-1");
    expect(journey.previewCorrection("nope")).toMatchObject({ ok: false, reason: "unknown-finding" });
  });

  it("builds a trim-gap preview for silence/gap/long-gap, keeping 0.3 s total", () => {
    for (const category of ["silence", "gap", "long-gap"]) {
      const journey = new ReviewJourney();
      journey.scan([finding("a", category, 1, 5)], "rev-1");
      const result = journey.previewCorrection("a");
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(result.preview).toEqual({
        findingId: "a",
        kind: "trim-gap",
        proposedCuts: [{ start: 1.15, end: 4.85 }],
        resultingCutSeconds: 4 - JOURNEY_GAP_KEEP_SECONDS,
      });
      expect(journey.snapshot().phase).toBe("previewing");
      expect(journey.snapshot().selectedId).toBe("a");
      // Previewing never mutates edits.
      expect(journey.snapshot().edits.cuts).toEqual([]);
    }
  });

  it("refuses nothing-to-trim for a gap at or under the keep duration", () => {
    for (const [start, end] of [[1, 1.3], [1, 1.2], [1, 1.31]] as const) {
      const journey = new ReviewJourney();
      journey.scan([gap("a", start, end)], "rev-1");
      const result = journey.previewCorrection("a");
      if (end - start <= JOURNEY_GAP_KEEP_SECONDS) {
        expect(result).toMatchObject({ ok: false, reason: "nothing-to-trim" });
        expect(journey.snapshot().preview).toBeNull();
        expect(journey.snapshot().phase).toBe("reviewing");
      } else {
        expect(result.ok).toBe(true);
      }
    }
  });

  it("builds a cut-passage preview for repeated-phrase/repetition, cutting exactly the interval", () => {
    for (const category of ["repeated-phrase", "repetition"]) {
      const journey = new ReviewJourney();
      journey.scan([finding("a", category, 2, 6)], "rev-1");
      const result = journey.previewCorrection("a");
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(result.preview).toEqual({
        findingId: "a",
        kind: "cut-passage",
        proposedCuts: [{ start: 2, end: 6 }],
        resultingCutSeconds: 4,
      });
    }
  });

  it("refuses needs-fresh-audio for any other category", () => {
    const journey = new ReviewJourney();
    journey.scan([finding("a", "mispronounced-word", 1, 3)], "rev-1");
    const result = journey.previewCorrection("a");
    expect(result).toMatchObject({ ok: false, reason: "needs-fresh-audio" });
    expect((result as { guidance: string }).guidance).toBeTruthy();
    expect(journey.snapshot().preview).toBeNull();
  });

  it("treats category matching as exact and case-sensitive", () => {
    const journey = new ReviewJourney();
    journey.scan([finding("a", "Gap", 1, 5)], "rev-1");
    expect(journey.previewCorrection("a")).toMatchObject({ ok: false, reason: "needs-fresh-audio" });
  });

  it("refuses not-open for dismissed or applied findings, leaving state untouched", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 5), gap("b", 10, 20)], "rev-1");
    // Open a preview on b, then dismiss a: previewing a must not disturb b's preview.
    journey.previewCorrection("b");
    journey.dismiss("a");
    const before = journey.snapshot();
    const result = journey.previewCorrection("a");
    expect(result).toMatchObject({ ok: false, reason: "not-open" });
    const after = journey.snapshot();
    expect(after.preview).toEqual(before.preview);
    expect(after.selectedId).toBe(before.selectedId);
    expect(after.edits).toEqual(before.edits);
    expect(after.findings).toEqual(before.findings);
    // An applied finding refuses too.
    journey.applyPreview();
    expect(journey.previewCorrection("b")).toMatchObject({ ok: false, reason: "not-open" });
  });

  it("replaces any previous preview on success", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 5), gap("b", 10, 20)], "rev-1");
    journey.previewCorrection("a");
    journey.previewCorrection("b");
    expect(journey.snapshot().preview?.findingId).toBe("b");
  });
});

describe("applyPreview", () => {
  it("refuses no-preview when no preview is open", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 5)], "rev-1");
    expect(journey.applyPreview()).toMatchObject({ ok: false, reason: "no-preview" });
  });

  it("merges the proposed cuts, marks the finding applied, clears the preview, pushes undo", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 5)], "rev-1");
    journey.previewCorrection("a");
    expect(journey.applyPreview()).toEqual({ ok: true });
    const snapshot = journey.snapshot();
    expect(snapshot.edits.cuts).toEqual([{ start: 1.15, end: 4.85 }]);
    expect(snapshot.findings[0]!.status).toBe("applied");
    expect(snapshot.preview).toBeNull();
    expect(snapshot.selectedId).toBe("a");
    expect(snapshot.phase).toBe("corrected");
    expect(snapshot.canUndo).toBe(true);
    expect(snapshot.summary).toEqual({ open: 0, dismissed: 0, applied: 1 });
  });

  it("keeps cuts sorted and merges overlapping or touching cuts", () => {
    const journey = new ReviewJourney();
    journey.scan([repetition("a", 1, 3), repetition("b", 3, 5), repetition("c", 10, 12)], "rev-1");
    journey.previewCorrection("a");
    journey.applyPreview();
    journey.previewCorrection("b");
    journey.applyPreview();
    journey.previewCorrection("c");
    journey.applyPreview();
    // a's cut [1,3] and b's cut [3,5] touch, so they merge into [1,5].
    expect(journey.snapshot().edits.cuts).toEqual([{ start: 1, end: 5 }, { start: 10, end: 12 }]);
  });

  it("merges overlapping cuts into one", () => {
    const journey = new ReviewJourney();
    journey.scan([repetition("a", 1, 4), repetition("b", 3, 6)], "rev-1");
    journey.previewCorrection("a");
    journey.applyPreview();
    journey.previewCorrection("b");
    journey.applyPreview();
    expect(journey.snapshot().edits.cuts).toEqual([{ start: 1, end: 6 }]);
  });
});

describe("undo", () => {
  it("refuses nothing-to-undo on an empty stack, with no state change", () => {
    const journey = new ReviewJourney();
    expect(journey.undo()).toMatchObject({ ok: false, reason: "nothing-to-undo" });
    journey.scan([gap("a", 1, 5)], "rev-1");
    const before = journey.snapshot();
    expect(journey.undo()).toMatchObject({ ok: false, reason: "nothing-to-undo" });
    expect(journey.snapshot()).toEqual(before);
  });

  it("restores the exact cuts from before the apply and reopens the finding", () => {
    const journey = new ReviewJourney();
    journey.scan([repetition("a", 1, 3), repetition("b", 10, 12)], "rev-1");
    journey.previewCorrection("a");
    journey.applyPreview();
    journey.previewCorrection("b");
    journey.applyPreview();
    expect(journey.snapshot().edits.cuts).toEqual([{ start: 1, end: 3 }, { start: 10, end: 12 }]);
    expect(journey.undo()).toEqual({ ok: true });
    const snapshot = journey.snapshot();
    expect(snapshot.edits.cuts).toEqual([{ start: 1, end: 3 }]);
    expect(snapshot.findings.find((f) => f.id === "b")!.status).toBe("open");
    expect(snapshot.findings.find((f) => f.id === "a")!.status).toBe("applied");
    expect(snapshot.canUndo).toBe(true);
  });

  it("is an unbounded LIFO stack: repeated undos walk back through every apply", () => {
    const journey = new ReviewJourney();
    journey.scan([repetition("a", 1, 2), repetition("b", 3, 4), repetition("c", 5, 6)], "rev-1");
    for (const id of ["a", "b", "c"]) {
      journey.previewCorrection(id);
      journey.applyPreview();
    }
    expect(journey.snapshot().edits.cuts).toHaveLength(3);
    journey.undo();
    expect(journey.snapshot().edits.cuts).toEqual([{ start: 1, end: 2 }, { start: 3, end: 4 }]);
    journey.undo();
    expect(journey.snapshot().edits.cuts).toEqual([{ start: 1, end: 2 }]);
    journey.undo();
    expect(journey.snapshot().edits.cuts).toEqual([]);
    expect(journey.snapshot().canUndo).toBe(false);
    expect(journey.snapshot().summary).toEqual({ open: 3, dismissed: 0, applied: 0 });
    expect(journey.undo()).toMatchObject({ ok: false, reason: "nothing-to-undo" });
  });

  it("has no redo: a new apply after undoing does not resurrect undone corrections", () => {
    const journey = new ReviewJourney();
    journey.scan([repetition("a", 1, 2), repetition("b", 3, 4)], "rev-1");
    journey.previewCorrection("a");
    journey.applyPreview();
    journey.previewCorrection("b");
    journey.applyPreview();
    journey.undo(); // undoes b
    journey.undo(); // undoes a
    expect(journey.snapshot().edits.cuts).toEqual([]);
    // Apply a again: only a's cut exists; b's undone correction stays discarded.
    journey.previewCorrection("a");
    journey.applyPreview();
    expect(journey.snapshot().edits.cuts).toEqual([{ start: 1, end: 2 }]);
    journey.undo(); // pops the new apply of a
    expect(journey.snapshot().edits.cuts).toEqual([]);
    expect(journey.undo()).toMatchObject({ ok: false, reason: "nothing-to-undo" });
  });

  it("clears any open preview", () => {
    const journey = new ReviewJourney();
    journey.scan([repetition("a", 1, 2), gap("b", 10, 20)], "rev-1");
    journey.previewCorrection("a");
    journey.applyPreview();
    journey.previewCorrection("b");
    expect(journey.snapshot().phase).toBe("previewing");
    journey.undo();
    expect(journey.snapshot().preview).toBeNull();
    expect(journey.snapshot().phase).toBe("reviewing");
  });

  it("survives dismiss/restore/rescan: undo still restores the pre-apply cuts", () => {
    const journey = new ReviewJourney();
    journey.scan([repetition("a", 1, 2), gap("b", 10, 20)], "rev-1");
    journey.previewCorrection("a");
    journey.applyPreview();
    journey.dismiss("b");
    journey.rescan([repetition("a", 1, 2), gap("b", 10, 20), gap("c", 30, 40)], "rev-2");
    expect(journey.snapshot().canUndo).toBe(true);
    journey.undo();
    expect(journey.snapshot().edits.cuts).toEqual([]);
    expect(journey.snapshot().findings.find((f) => f.id === "a")!.status).toBe("open");
    // The dismissed mark on b persisted through the rescan.
    expect(journey.snapshot().findings.find((f) => f.id === "b")!.status).toBe("dismissed");
  });

  it("restores the cuts alone when the applied finding vanished in a rescan", () => {
    const journey = new ReviewJourney();
    journey.scan([repetition("a", 1, 2), repetition("b", 3, 4)], "rev-1");
    journey.previewCorrection("a");
    journey.applyPreview();
    journey.rescan([repetition("b", 3, 4)], "rev-2");
    expect(journey.snapshot().findings.map((f) => f.id)).toEqual(["b"]);
    journey.undo();
    expect(journey.snapshot().edits.cuts).toEqual([]);
  });
});

describe("dismiss and restoreFinding", () => {
  it("refuses unknown ids for both", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 3)], "rev-1");
    expect(journey.dismiss("nope")).toMatchObject({ ok: false, reason: "unknown-finding" });
    expect(journey.restoreFinding("nope")).toMatchObject({ ok: false, reason: "unknown-finding" });
  });

  it("dismissing an open finding marks it dismissed and clears its preview and selection", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 5), gap("b", 10, 20)], "rev-1");
    journey.previewCorrection("a");
    expect(journey.dismiss("a")).toEqual({ ok: true });
    const snapshot = journey.snapshot();
    expect(snapshot.findings[0]!.status).toBe("dismissed");
    expect(snapshot.preview).toBeNull();
    expect(snapshot.selectedId).toBeNull();
    expect(snapshot.summary).toEqual({ open: 1, dismissed: 1, applied: 0 });
  });

  it("leaves a preview or selection on another finding untouched", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 5), gap("b", 10, 20)], "rev-1");
    journey.previewCorrection("b");
    journey.dismiss("a");
    expect(journey.snapshot().preview?.findingId).toBe("b");
    expect(journey.snapshot().selectedId).toBe("b");
  });

  it("is an idempotent no-op on an already-dismissed finding", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 5)], "rev-1");
    journey.dismiss("a");
    const before = journey.snapshot();
    expect(journey.dismiss("a")).toEqual({ ok: true });
    expect(journey.snapshot()).toEqual(before);
  });

  it("refuses to dismiss an applied finding with not-open", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 5)], "rev-1");
    journey.previewCorrection("a");
    journey.applyPreview();
    expect(journey.dismiss("a")).toMatchObject({ ok: false, reason: "not-open" });
    expect(journey.snapshot().findings[0]!.status).toBe("applied");
  });

  it("restoring a dismissed finding reopens it without selecting or previewing it", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 5)], "rev-1");
    journey.dismiss("a");
    expect(journey.restoreFinding("a")).toEqual({ ok: true });
    const snapshot = journey.snapshot();
    expect(snapshot.findings[0]!.status).toBe("open");
    expect(snapshot.selectedId).toBeNull();
    expect(snapshot.preview).toBeNull();
  });

  it("restoring an open or applied finding is an idempotent no-op", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 5), gap("b", 10, 20)], "rev-1");
    const before = journey.snapshot();
    expect(journey.restoreFinding("a")).toEqual({ ok: true });
    expect(journey.snapshot()).toEqual(before);
    journey.previewCorrection("b");
    journey.applyPreview();
    const applied = journey.snapshot();
    expect(journey.restoreFinding("b")).toEqual({ ok: true });
    expect(journey.snapshot()).toEqual(applied);
    expect(journey.snapshot().findings.find((f) => f.id === "b")!.status).toBe("applied");
  });
});

describe("rescan", () => {
  it("refuses not-scanned before the first scan", () => {
    const journey = new ReviewJourney();
    expect(journey.rescan([gap("a", 1, 3)], "rev-1")).toMatchObject({ ok: false, reason: "not-scanned" });
    expect(journey.snapshot().phase).toBe("idle");
  });

  it("validates findings exactly as scan does, with no state change", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 3)], "rev-1");
    const before = journey.snapshot();
    expect(journey.rescan([gap("a", 3, 3)], "rev-2")).toMatchObject({ ok: false, reason: "invalid-findings" });
    expect(journey.rescan([gap("a", 1, 3), gap("a", 5, 7)], "rev-2")).toMatchObject({ ok: false, reason: "invalid-findings" });
    expect(journey.snapshot()).toEqual(before);
  });

  it("persists dismissals and applied marks, opens new findings, drops vanished ones, in input order", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 5), gap("b", 10, 20), gap("c", 30, 40)], "rev-1");
    journey.dismiss("a");
    journey.previewCorrection("b");
    journey.applyPreview();
    const result = journey.rescan([gap("c", 30, 40), gap("d", 50, 60), gap("a", 1, 5), gap("b", 10, 20)], "rev-2");
    expect(result).toEqual({ ok: true });
    const snapshot = journey.snapshot();
    expect(snapshot.findings.map((f) => [f.id, f.status])).toEqual([
      ["c", "open"],
      ["d", "open"],
      ["a", "dismissed"],
      ["b", "applied"],
    ]);
    expect(snapshot.scanCount).toBe(2);
    expect(snapshot.revision).toBe("rev-2");
    // Edits and the undo stack are untouched.
    expect(snapshot.edits.cuts).toEqual([{ start: 10.15, end: 19.85 }]);
    expect(snapshot.canUndo).toBe(true);
  });

  it("replaces the stored finding data with the rescan input", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 5)], "rev-1");
    journey.dismiss("a");
    journey.rescan([finding("a", "gap", 2, 8, { severity: "low" })], "rev-2");
    const stored = journey.snapshot().findings[0]!;
    expect(stored.status).toBe("dismissed");
    expect(stored.interval).toEqual({ startSeconds: 2, endSeconds: 8 });
    expect(stored.severity).toBe("low");
  });

  it("invalidates any open preview on a revision change", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 5)], "rev-1");
    journey.previewCorrection("a");
    journey.rescan([gap("a", 1, 5)], "rev-2");
    expect(journey.snapshot().preview).toBeNull();
    expect(journey.snapshot().phase).toBe("reviewing");
  });

  it("keeps a preview on a same-revision rescan when the finding survives open", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 5)], "rev-1");
    journey.previewCorrection("a");
    const preview = journey.snapshot().preview;
    journey.rescan([gap("a", 1, 5)], "rev-1");
    expect(journey.snapshot().preview).toEqual(preview);
    expect(journey.snapshot().phase).toBe("previewing");
  });

  it("drops a preview on a same-revision rescan when the finding vanished or is no longer open", () => {
    const vanished = new ReviewJourney();
    vanished.scan([gap("a", 1, 5), gap("b", 10, 20)], "rev-1");
    vanished.previewCorrection("a");
    vanished.rescan([gap("b", 10, 20)], "rev-1");
    expect(vanished.snapshot().preview).toBeNull();

    const dismissed = new ReviewJourney();
    dismissed.scan([gap("a", 1, 5), gap("b", 10, 20)], "rev-1");
    dismissed.previewCorrection("a");
    dismissed.dismiss("a");
    // dismiss already cleared the preview; re-open one on a now-dismissed finding is refused,
    // so instead verify a preview on b survives while a stays dismissed.
    dismissed.previewCorrection("b");
    dismissed.rescan([gap("a", 1, 5), gap("b", 10, 20)], "rev-1");
    expect(dismissed.snapshot().preview?.findingId).toBe("b");
    expect(dismissed.snapshot().findings.find((f) => f.id === "a")!.status).toBe("dismissed");
  });

  it("clears selectedId when the selected finding vanished or is no longer open, else keeps it", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 5), gap("b", 10, 20)], "rev-1");
    journey.select("a");
    journey.rescan([gap("a", 1, 5), gap("b", 10, 20)], "rev-2");
    expect(journey.snapshot().selectedId).toBe("a");
    journey.rescan([gap("b", 10, 20)], "rev-3");
    expect(journey.snapshot().selectedId).toBeNull();

    const dismissed = new ReviewJourney();
    dismissed.scan([gap("a", 1, 5), gap("b", 10, 20)], "rev-1");
    dismissed.select("a");
    dismissed.dismiss("a");
    expect(dismissed.snapshot().selectedId).toBeNull();
  });
});

describe("phase", () => {
  it("follows previewing > corrected > reviewing after the first scan", () => {
    const journey = new ReviewJourney();
    expect(journey.snapshot().phase).toBe("idle");
    journey.scan([gap("a", 1, 5), gap("b", 10, 20)], "rev-1");
    expect(journey.snapshot().phase).toBe("reviewing");
    journey.previewCorrection("a");
    expect(journey.snapshot().phase).toBe("previewing");
    journey.applyPreview();
    expect(journey.snapshot().phase).toBe("corrected");
    journey.undo();
    expect(journey.snapshot().phase).toBe("reviewing");
  });

  it("stays corrected while any finding is applied, even with a preview open elsewhere", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 5), gap("b", 10, 20)], "rev-1");
    journey.previewCorrection("a");
    journey.applyPreview();
    journey.previewCorrection("b");
    // A preview is open, so previewing wins over corrected.
    expect(journey.snapshot().phase).toBe("previewing");
    journey.applyPreview();
    expect(journey.snapshot().phase).toBe("corrected");
    journey.undo();
    // One finding is still applied.
    expect(journey.snapshot().phase).toBe("corrected");
  });
});

describe("snapshot isolation", () => {
  it("mutating a snapshot never affects the journey", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 5)], "rev-1");
    journey.previewCorrection("a");
    const snapshot = journey.snapshot();
    snapshot.findings[0]!.status = "applied";
    snapshot.findings.push(gap("injected", 0, 1) as never);
    snapshot.edits.cuts.push({ start: 0, end: 100 });
    snapshot.preview!.proposedCuts[0]!.start = 999;
    snapshot.summary.open = 999;
    const fresh = journey.snapshot();
    expect(fresh.findings).toHaveLength(1);
    expect(fresh.findings[0]!.status).toBe("open");
    expect(fresh.edits.cuts).toEqual([]);
    expect(fresh.preview!.proposedCuts[0]!.start).toBe(1.15);
    expect(fresh.summary.open).toBe(1);
  });

  it("mutating the findings array passed to scan/rescan never affects the journey", () => {
    const journey = new ReviewJourney();
    const findings = [gap("a", 1, 5)];
    journey.scan(findings, "rev-1");
    findings[0]!.interval.startSeconds = 999;
    findings.push(gap("injected", 0, 1));
    expect(journey.snapshot().findings).toHaveLength(1);
    expect(journey.snapshot().findings[0]!.interval.startSeconds).toBe(1);
  });

  it("mutating a returned preview never affects the journey", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 5)], "rev-1");
    const result = journey.previewCorrection("a");
    if (result.ok) {
      result.preview.proposedCuts[0]!.start = 999;
      result.preview.resultingCutSeconds = -1;
    }
    expect(journey.snapshot().preview!.proposedCuts[0]!.start).toBe(1.15);
    expect(journey.snapshot().preview!.resultingCutSeconds).toBeCloseTo(3.7);
  });
});

describe("the full journey: scan -> review -> correction -> undo -> rescan", () => {
  it("walks the whole mock-mode journey end to end", () => {
    const journey = new ReviewJourney();
    // Scan.
    expect(journey.scan([gap("gap-1", 2, 8), repetition("rep-1", 20, 24), finding("word-1", "mispronounced", 30, 31)], "r1")).toEqual({ ok: true });
    expect(journey.snapshot().phase).toBe("reviewing");
    // Review: select and preview a correction.
    expect(journey.select("gap-1")).toEqual({ ok: true });
    const preview = journey.previewCorrection();
    expect(preview.ok).toBe(true);
    expect(journey.snapshot().phase).toBe("previewing");
    // Correction: apply it.
    expect(journey.applyPreview()).toEqual({ ok: true });
    expect(journey.snapshot().phase).toBe("corrected");
    expect(journey.snapshot().edits.cuts).toEqual([{ start: 2.15, end: 7.85 }]);
    // A category that needs fresh audio refuses.
    expect(journey.previewCorrection("word-1")).toMatchObject({ ok: false, reason: "needs-fresh-audio" });
    // Undo.
    expect(journey.undo()).toEqual({ ok: true });
    expect(journey.snapshot().edits.cuts).toEqual([]);
    expect(journey.snapshot().findings.find((f) => f.id === "gap-1")!.status).toBe("open");
    expect(journey.snapshot().phase).toBe("reviewing");
    // Rescan with a new finding and a vanished one.
    expect(journey.rescan([repetition("rep-1", 20, 24), gap("gap-2", 40, 50)], "r2")).toEqual({ ok: true });
    const snapshot = journey.snapshot();
    expect(snapshot.findings.map((f) => f.id)).toEqual(["rep-1", "gap-2"]);
    expect(snapshot.scanCount).toBe(2);
    expect(snapshot.summary).toEqual({ open: 2, dismissed: 0, applied: 0 });
    // Correct again after the rescan.
    journey.previewCorrection("rep-1");
    journey.applyPreview();
    expect(journey.snapshot().edits.cuts).toEqual([{ start: 20, end: 24 }]);
    expect(journey.snapshot().phase).toBe("corrected");
  });
});
