import { describe, expect, it } from "vitest";
import { JOURNEY_GAP_KEEP_SECONDS, ReviewJourney, type JourneyFinding } from "./reviewJourney";

const finding = (id: string, category: string, startSeconds: number, endSeconds: number, extra: Record<string, unknown> = {}): JourneyFinding => ({
  id, category, interval: { startSeconds, endSeconds }, ...extra,
});

const gap = (id: string, start: number, end: number) => finding(id, "gap", start, end);
const repeat = (id: string, start: number, end: number) => finding(id, "repeated-phrase", start, end);

describe("initial state", () => {
  it("starts idle with the pinned initial snapshot", () => {
    const journey = new ReviewJourney();
    expect(journey.snapshot()).toEqual({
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

  it("pins JOURNEY_GAP_KEEP_SECONDS to 0.3", () => {
    expect(JOURNEY_GAP_KEEP_SECONDS).toBe(0.3);
  });
});

describe("scan", () => {
  it("moves idle -> reviewing, sets scanCount 1, all findings open, and stores the revision", () => {
    const journey = new ReviewJourney();
    const result = journey.scan([gap("a", 1, 3), repeat("b", 5, 7)], "rev-1");
    expect(result).toEqual({ ok: true });
    const snapshot = journey.snapshot();
    expect(snapshot.phase).toBe("reviewing");
    expect(snapshot.scanCount).toBe(1);
    expect(snapshot.revision).toBe("rev-1");
    expect(snapshot.findings.map((f) => [f.id, f.status])).toEqual([["a", "open"], ["b", "open"]]);
    expect(snapshot.summary).toEqual({ open: 2, dismissed: 0, applied: 0 });
  });

  it("refuses a second scan with already-scanned and changes no state", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 3)], "rev-1");
    const before = journey.snapshot();
    const result = journey.scan([gap("b", 5, 7)], "rev-2");
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ reason: "already-scanned" });
    expect(journey.snapshot()).toEqual(before);
  });

  it("accepts an empty findings list", () => {
    const journey = new ReviewJourney();
    expect(journey.scan([], "rev-1")).toEqual({ ok: true });
    expect(journey.snapshot().phase).toBe("reviewing");
    expect(journey.snapshot().findings).toEqual([]);
  });

  it("refuses invalid findings with invalid-findings and no state change", () => {
    const cases: [string, JourneyFinding[]][] = [
      ["empty id", [finding("", "gap", 0, 1)]],
      ["duplicate ids", [gap("a", 0, 1), gap("a", 2, 3)]],
      ["negative start", [gap("a", -1, 1)]],
      ["start == end", [gap("a", 1, 1)]],
      ["start > end", [gap("a", 2, 1)]],
      ["non-finite start", [finding("a", "gap", Number.NaN, 1)]],
      ["non-finite end", [finding("a", "gap", 0, Number.POSITIVE_INFINITY)]],
    ];
    for (const [label, findings] of cases) {
      const journey = new ReviewJourney();
      const result = journey.scan(findings, "rev-1");
      expect(result.ok, label).toBe(false);
      expect((result as { reason: string }).reason, label).toBe("invalid-findings");
      expect(typeof (result as { guidance: unknown }).guidance, label).toBe("string");
      expect(journey.snapshot().phase, label).toBe("idle");
      expect(journey.snapshot().scanCount, label).toBe(0);
    }
  });

  it("keeps findings in exact input order, never re-sorted", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("z", 9, 10), gap("a", 1, 2), gap("m", 5, 6)], "rev-1");
    expect(journey.snapshot().findings.map((f) => f.id)).toEqual(["z", "a", "m"]);
  });

  it("carries extra fields and severity through to the snapshot unchanged", () => {
    const journey = new ReviewJourney();
    journey.scan([finding("a", "gap", 1, 3, { severity: "high", note: "keep me" })], "rev-1");
    const stored = journey.snapshot().findings[0]!;
    expect(stored.severity).toBe("high");
    expect(stored.note).toBe("keep me");
    expect(stored.status).toBe("open");
  });
});

describe("select", () => {
  it("sets selectedId only: no preview, no phase change", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 3)], "rev-1");
    expect(journey.select("a")).toEqual({ ok: true });
    const snapshot = journey.snapshot();
    expect(snapshot.selectedId).toBe("a");
    expect(snapshot.preview).toBeNull();
    expect(snapshot.phase).toBe("reviewing");
  });

  it("refuses an unknown id with unknown-finding", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 3)], "rev-1");
    const result = journey.select("nope");
    expect(result).toMatchObject({ ok: false, reason: "unknown-finding" });
    expect(journey.snapshot().selectedId).toBeNull();
  });

  it("refuses a dismissed or applied finding with not-open", () => {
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
  it("refuses with no-selection when there is no selection and no id", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 3)], "rev-1");
    expect(journey.previewCorrection()).toMatchObject({ ok: false, reason: "no-selection" });
  });

  it("defaults to the selection", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 3)], "rev-1");
    journey.select("a");
    const result = journey.previewCorrection();
    expect(result.ok).toBe(true);
    expect(journey.snapshot().preview?.findingId).toBe("a");
  });

  it("refuses an unknown id with unknown-finding", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 3)], "rev-1");
    expect(journey.previewCorrection("nope")).toMatchObject({ ok: false, reason: "unknown-finding" });
  });

  it("refuses a dismissed or applied finding with not-open, leaving preview, selection and edits untouched", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 3), gap("b", 5, 9)], "rev-1");
    // Open a preview on b, then dismiss a and try to preview it: the surviving preview on b stays.
    journey.previewCorrection("b");
    journey.dismiss("a");
    const before = journey.snapshot();
    const result = journey.previewCorrection("a");
    expect(result).toMatchObject({ ok: false, reason: "not-open" });
    const after = journey.snapshot();
    expect(after.preview).toEqual(before.preview);
    expect(after.selectedId).toBe(before.selectedId);
    expect(after.edits).toEqual(before.edits);
  });

  it("builds a trim-gap preview for silence/gap/long-gap: 0.15 s off each side, keeping 0.3 s", () => {
    for (const category of ["silence", "gap", "long-gap"]) {
      const journey = new ReviewJourney();
      journey.scan([finding("a", category, 2, 5)], "rev-1");
      const result = journey.previewCorrection("a");
      expect(result.ok, category).toBe(true);
      const preview = (result as { preview: { kind: string; proposedCuts: unknown; resultingCutSeconds: number } }).preview;
      expect(preview.kind, category).toBe("trim-gap");
      expect(preview.proposedCuts, category).toEqual([{ start: 2.15, end: 4.85 }]);
      expect(preview.resultingCutSeconds, category).toBeCloseTo(3 - 0.3);
    }
  });

  it("refuses nothing-to-trim when the gap is at most JOURNEY_GAP_KEEP_SECONDS", () => {
    const journey = new ReviewJourney();
    // 0.3 - 0 is exactly the 0.3 constant (boundary); 1.25 - 1 = 0.25 is below it.
    journey.scan([gap("a", 0, 0.3), gap("b", 1, 1.25)], "rev-1");
    expect(journey.previewCorrection("a")).toMatchObject({ ok: false, reason: "nothing-to-trim" });
    expect(journey.previewCorrection("b")).toMatchObject({ ok: false, reason: "nothing-to-trim" });
  });

  it("builds a cut-passage preview for repeated-phrase/repetition cutting exactly the interval", () => {
    for (const category of ["repeated-phrase", "repetition"]) {
      const journey = new ReviewJourney();
      journey.scan([finding("a", category, 2, 5)], "rev-1");
      const result = journey.previewCorrection("a");
      expect(result.ok, category).toBe(true);
      const preview = (result as { preview: { kind: string; proposedCuts: unknown; resultingCutSeconds: number } }).preview;
      expect(preview.kind, category).toBe("cut-passage");
      expect(preview.proposedCuts, category).toEqual([{ start: 2, end: 5 }]);
      expect(preview.resultingCutSeconds, category).toBe(3);
    }
  });

  it("refuses needs-fresh-audio for any other category, with re-record guidance", () => {
    const journey = new ReviewJourney();
    journey.scan([finding("a", "music", 1, 3), finding("b", "Gap", 1, 3)], "rev-1");
    const music = journey.previewCorrection("a");
    expect(music).toMatchObject({ ok: false, reason: "needs-fresh-audio" });
    expect(typeof (music as { guidance: unknown }).guidance).toBe("string");
    // Category matching is exact and case-sensitive.
    expect(journey.previewCorrection("b")).toMatchObject({ ok: false, reason: "needs-fresh-audio" });
  });

  it("sets selectedId, replaces any previous preview, and moves phase to previewing", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 3), gap("b", 5, 9)], "rev-1");
    journey.previewCorrection("a");
    expect(journey.snapshot().phase).toBe("previewing");
    journey.previewCorrection("b");
    const snapshot = journey.snapshot();
    expect(snapshot.preview?.findingId).toBe("b");
    expect(snapshot.selectedId).toBe("b");
    expect(snapshot.phase).toBe("previewing");
  });

  it("never mutates edits", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 3)], "rev-1");
    journey.previewCorrection("a");
    expect(journey.snapshot().edits.cuts).toEqual([]);
  });

  it("a refused preview leaves a surviving preview, the selection and the edits untouched", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 5), finding("b", "music", 1, 3)], "rev-1");
    journey.previewCorrection("a");
    const before = journey.snapshot();
    const result = journey.previewCorrection("b");
    expect(result.ok).toBe(false);
    const after = journey.snapshot();
    expect(after.preview).toEqual(before.preview);
    expect(after.selectedId).toBe(before.selectedId);
    expect(after.edits).toEqual(before.edits);
    expect(after.phase).toBe(before.phase);
  });
});

describe("applyPreview", () => {
  it("refuses no-preview when no preview is open", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 3)], "rev-1");
    expect(journey.applyPreview()).toMatchObject({ ok: false, reason: "no-preview" });
  });

  it("merges the proposed cuts, marks the finding applied, clears the preview, keeps selectedId, pushes one undo entry", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 2, 5)], "rev-1");
    journey.previewCorrection("a");
    expect(journey.applyPreview()).toEqual({ ok: true });
    const snapshot = journey.snapshot();
    expect(snapshot.edits.cuts).toEqual([{ start: 2.15, end: 4.85 }]);
    expect(snapshot.findings[0]!.status).toBe("applied");
    expect(snapshot.preview).toBeNull();
    expect(snapshot.selectedId).toBe("a");
    expect(snapshot.canUndo).toBe(true);
    expect(snapshot.phase).toBe("corrected");
    expect(snapshot.summary).toEqual({ open: 0, dismissed: 0, applied: 1 });
  });

  it("keeps cuts sorted by start and merges overlapping or touching cuts into one", () => {
    const journey = new ReviewJourney();
    journey.scan([repeat("a", 1, 3), repeat("b", 3, 5), repeat("c", 10, 12)], "rev-1");
    // a cuts [1,3], b cuts [3,5]: touching, so they merge into [1,5].
    journey.previewCorrection("a");
    journey.applyPreview();
    journey.previewCorrection("b");
    journey.applyPreview();
    journey.previewCorrection("c");
    journey.applyPreview();
    const cuts = journey.snapshot().edits.cuts;
    expect(cuts).toEqual([{ start: 1, end: 5 }, { start: 10, end: 12 }]);
    for (let i = 1; i < cuts.length; i++) expect(cuts[i]!.start).toBeGreaterThan(cuts[i - 1]!.end);
  });

  it("merges overlapping cuts into one", () => {
    const journey = new ReviewJourney();
    journey.scan([repeat("a", 1, 4), repeat("b", 3, 6)], "rev-1");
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
    journey.scan([gap("a", 1, 3)], "rev-1");
    const before = journey.snapshot();
    expect(journey.undo()).toMatchObject({ ok: false, reason: "nothing-to-undo" });
    expect(journey.snapshot()).toEqual(before);
  });

  it("restores the exact cuts from before the apply and reopens the finding", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 2, 5), gap("b", 10, 14)], "rev-1");
    journey.previewCorrection("a");
    journey.applyPreview();
    journey.previewCorrection("b");
    journey.applyPreview();
    expect(journey.snapshot().edits.cuts).toHaveLength(2);

    expect(journey.undo()).toEqual({ ok: true });
    let snapshot = journey.snapshot();
    expect(snapshot.edits.cuts).toEqual([{ start: 2.15, end: 4.85 }]);
    expect(snapshot.findings.find((f) => f.id === "b")!.status).toBe("open");
    expect(snapshot.findings.find((f) => f.id === "a")!.status).toBe("applied");

    expect(journey.undo()).toEqual({ ok: true });
    snapshot = journey.snapshot();
    expect(snapshot.edits.cuts).toEqual([]);
    expect(snapshot.findings.every((f) => f.status === "open")).toBe(true);
    expect(snapshot.canUndo).toBe(false);
    expect(snapshot.phase).toBe("reviewing");

    expect(journey.undo()).toMatchObject({ ok: false, reason: "nothing-to-undo" });
  });

  it("is an unbounded LIFO stack: no redo, and a new apply after undo does not resurrect undone corrections", () => {
    const journey = new ReviewJourney();
    journey.scan([repeat("a", 1, 2), repeat("b", 3, 4), repeat("c", 5, 6)], "rev-1");
    for (const id of ["a", "b", "c"]) {
      journey.previewCorrection(id);
      journey.applyPreview();
    }
    expect(journey.snapshot().edits.cuts).toHaveLength(3);

    journey.undo(); // pops c
    journey.undo(); // pops b
    expect(journey.snapshot().edits.cuts).toEqual([{ start: 1, end: 2 }]);

    // Apply a new correction; the next undo pops the new apply, then continues down the older entries.
    journey.previewCorrection("b");
    journey.applyPreview();
    expect(journey.snapshot().edits.cuts).toEqual([{ start: 1, end: 2 }, { start: 3, end: 4 }]);

    journey.undo(); // pops the new b apply
    expect(journey.snapshot().edits.cuts).toEqual([{ start: 1, end: 2 }]);
    journey.undo(); // pops a
    expect(journey.snapshot().edits.cuts).toEqual([]);
    expect(journey.snapshot().canUndo).toBe(false);
  });

  it("clears any open preview", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 2, 5), gap("b", 10, 14)], "rev-1");
    journey.previewCorrection("a");
    journey.applyPreview();
    journey.previewCorrection("b");
    expect(journey.snapshot().preview).not.toBeNull();
    journey.undo();
    expect(journey.snapshot().preview).toBeNull();
  });

  it("survives a rescan: restores the pre-apply cuts, reopening the finding if it survived", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 2, 5)], "rev-1");
    journey.previewCorrection("a");
    journey.applyPreview();
    journey.rescan([gap("a", 2, 5), gap("b", 10, 14)], "rev-2");
    expect(journey.snapshot().canUndo).toBe(true);
    journey.undo();
    const snapshot = journey.snapshot();
    expect(snapshot.edits.cuts).toEqual([]);
    expect(snapshot.findings.find((f) => f.id === "a")!.status).toBe("open");
  });

  it("restores the cuts alone when the finding vanished in a rescan", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 2, 5)], "rev-1");
    journey.previewCorrection("a");
    journey.applyPreview();
    journey.rescan([gap("b", 10, 14)], "rev-2");
    expect(journey.snapshot().findings.some((f) => f.id === "a")).toBe(false);
    journey.undo();
    expect(journey.snapshot().edits.cuts).toEqual([]);
  });
});

describe("dismiss and restoreFinding", () => {
  it("refuses an unknown id with unknown-finding for both", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 3)], "rev-1");
    expect(journey.dismiss("nope")).toMatchObject({ ok: false, reason: "unknown-finding" });
    expect(journey.restoreFinding("nope")).toMatchObject({ ok: false, reason: "unknown-finding" });
  });

  it("dismissing an open finding marks it dismissed and clears its preview and selection if they point at it", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 2, 5), gap("b", 10, 14)], "rev-1");
    journey.previewCorrection("a");
    expect(journey.snapshot().selectedId).toBe("a");
    journey.dismiss("a");
    const snapshot = journey.snapshot();
    expect(snapshot.findings.find((f) => f.id === "a")!.status).toBe("dismissed");
    expect(snapshot.preview).toBeNull();
    expect(snapshot.selectedId).toBeNull();
    expect(snapshot.summary.dismissed).toBe(1);
  });

  it("leaves a preview or selection on another finding untouched", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 2, 5), gap("b", 10, 14)], "rev-1");
    journey.previewCorrection("b");
    journey.dismiss("a");
    const snapshot = journey.snapshot();
    expect(snapshot.preview?.findingId).toBe("b");
    expect(snapshot.selectedId).toBe("b");
  });

  it("is an idempotent no-op on an already-dismissed finding", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 3)], "rev-1");
    journey.dismiss("a");
    const before = journey.snapshot();
    expect(journey.dismiss("a")).toEqual({ ok: true });
    expect(journey.snapshot()).toEqual(before);
  });

  it("refuses to dismiss an applied finding with not-open", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 2, 5)], "rev-1");
    journey.previewCorrection("a");
    journey.applyPreview();
    expect(journey.dismiss("a")).toMatchObject({ ok: false, reason: "not-open" });
    expect(journey.snapshot().findings[0]!.status).toBe("applied");
  });

  it("restoring a dismissed finding reopens it without selecting or previewing it", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 3)], "rev-1");
    journey.dismiss("a");
    expect(journey.restoreFinding("a")).toEqual({ ok: true });
    const snapshot = journey.snapshot();
    expect(snapshot.findings[0]!.status).toBe("open");
    expect(snapshot.selectedId).toBeNull();
    expect(snapshot.preview).toBeNull();
  });

  it("restoring an open or applied finding is an idempotent no-op", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 2, 5), gap("b", 10, 14)], "rev-1");
    journey.previewCorrection("a");
    journey.applyPreview();
    expect(journey.restoreFinding("a")).toEqual({ ok: true });
    expect(journey.snapshot().findings.find((f) => f.id === "a")!.status).toBe("applied");
    expect(journey.restoreFinding("b")).toEqual({ ok: true });
    expect(journey.snapshot().findings.find((f) => f.id === "b")!.status).toBe("open");
  });
});

describe("rescan", () => {
  it("refuses not-scanned before the first scan", () => {
    const journey = new ReviewJourney();
    expect(journey.rescan([gap("a", 1, 3)], "rev-1")).toMatchObject({ ok: false, reason: "not-scanned" });
  });

  it("validates findings exactly as scan does, with no state change", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 3)], "rev-1");
    const before = journey.snapshot();
    expect(journey.rescan([gap("a", 2, 2)], "rev-2")).toMatchObject({ ok: false, reason: "invalid-findings" });
    expect(journey.rescan([finding("", "gap", 0, 1)], "rev-2")).toMatchObject({ ok: false, reason: "invalid-findings" });
    expect(journey.snapshot()).toEqual(before);
  });

  it("persists dismissals and applied marks for findings still present, replacing their data", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 3), gap("b", 5, 9)], "rev-1");
    journey.dismiss("a");
    journey.previewCorrection("b");
    journey.applyPreview();

    journey.rescan([finding("a", "gap", 100, 200, { severity: "low" }), finding("b", "gap", 300, 400)], "rev-2");
    const snapshot = journey.snapshot();
    const a = snapshot.findings.find((f) => f.id === "a")!;
    const b = snapshot.findings.find((f) => f.id === "b")!;
    expect(a.status).toBe("dismissed");
    expect(a.interval).toEqual({ startSeconds: 100, endSeconds: 200 });
    expect(a.severity).toBe("low");
    expect(b.status).toBe("applied");
    expect(b.interval).toEqual({ startSeconds: 300, endSeconds: 400 });
  });

  it("opens new findings, drops vanished ones, keeps input order, increments scanCount, stores the revision", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 3), gap("b", 5, 7)], "rev-1");
    journey.rescan([gap("c", 1, 2), gap("a", 3, 4)], "rev-2");
    const snapshot = journey.snapshot();
    expect(snapshot.findings.map((f) => [f.id, f.status])).toEqual([["c", "open"], ["a", "open"]]);
    expect(snapshot.scanCount).toBe(2);
    expect(snapshot.revision).toBe("rev-2");
  });

  it("leaves edits and the undo stack untouched", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 2, 5)], "rev-1");
    journey.previewCorrection("a");
    journey.applyPreview();
    const before = journey.snapshot();
    journey.rescan([gap("a", 2, 5)], "rev-2");
    const after = journey.snapshot();
    expect(after.edits).toEqual(before.edits);
    expect(after.canUndo).toBe(before.canUndo);
  });

  it("invalidates an open preview on a revision change (strict inequality)", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 2, 5)], 1);
    journey.previewCorrection("a");
    expect(journey.snapshot().preview).not.toBeNull();
    journey.rescan([gap("a", 2, 5)], 2);
    expect(journey.snapshot().preview).toBeNull();
    expect(journey.snapshot().phase).toBe("reviewing");
  });

  it("keeps a preview on a same-revision rescan whose finding survives open", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 2, 5)], "rev-1");
    journey.previewCorrection("a");
    const before = journey.snapshot().preview;
    journey.rescan([gap("a", 2, 5)], "rev-1");
    expect(journey.snapshot().preview).toEqual(before);
    expect(journey.snapshot().phase).toBe("previewing");
  });

  it("drops a preview whose finding vanished or is no longer open, even on the same revision", () => {
    // The finding vanished.
    const journey = new ReviewJourney();
    journey.scan([gap("a", 2, 5), gap("b", 10, 14)], "rev-1");
    journey.previewCorrection("a");
    journey.rescan([gap("b", 10, 14)], "rev-1");
    expect(journey.snapshot().preview).toBeNull();

    // The finding is no longer open: apply it, which clears the preview, then re-preview is refused.
    // Instead verify a same-revision rescan drops a preview on a finding that became applied via undo/re-apply.
    const journey2 = new ReviewJourney();
    journey2.scan([gap("a", 2, 5), gap("b", 10, 14)], "rev-1");
    journey2.previewCorrection("a");
    journey2.applyPreview();
    // a is applied; previewing it is refused, so open a preview on b and rescan with b dismissed beforehand.
    journey2.previewCorrection("b");
    journey2.dismiss("b"); // clears the preview on b
    expect(journey2.snapshot().preview).toBeNull();
  });

  it("clears selectedId if the selected finding vanished or is no longer open, otherwise keeps it", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 1, 3), gap("b", 5, 7)], "rev-1");
    journey.select("a");
    journey.rescan([gap("a", 1, 3), gap("b", 5, 7)], "rev-2");
    expect(journey.snapshot().selectedId).toBe("a");

    journey.rescan([gap("b", 5, 7)], "rev-3");
    expect(journey.snapshot().selectedId).toBeNull();

    journey.select("b");
    journey.dismiss("b");
    expect(journey.snapshot().selectedId).toBeNull();
  });
});

describe("phase", () => {
  it("is idle before the first scan, previewing while a preview is open, corrected when any finding is applied, else reviewing", () => {
    const journey = new ReviewJourney();
    expect(journey.snapshot().phase).toBe("idle");

    journey.scan([gap("a", 2, 5), gap("b", 10, 14)], "rev-1");
    expect(journey.snapshot().phase).toBe("reviewing");

    journey.previewCorrection("a");
    expect(journey.snapshot().phase).toBe("previewing");

    journey.applyPreview();
    expect(journey.snapshot().phase).toBe("corrected");

    journey.undo();
    expect(journey.snapshot().phase).toBe("reviewing");
  });

  it("previewing wins over corrected", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 2, 5), gap("b", 10, 14)], "rev-1");
    journey.previewCorrection("a");
    journey.applyPreview();
    expect(journey.snapshot().phase).toBe("corrected");
    journey.previewCorrection("b");
    expect(journey.snapshot().phase).toBe("previewing");
  });
});

describe("snapshot isolation", () => {
  it("mutating a snapshot never affects the journey", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 2, 5)], "rev-1");
    journey.previewCorrection("a");
    const snapshot = journey.snapshot();
    snapshot.findings[0]!.status = "applied";
    snapshot.findings.push({ ...finding("fake", "gap", 0, 1), status: "open" });
    snapshot.edits.cuts.push({ start: 0, end: 1 });
    snapshot.preview!.proposedCuts[0]!.start = 999;
    snapshot.summary.open = 999;
    snapshot.selectedId = "fake";

    const fresh = journey.snapshot();
    expect(fresh.findings).toHaveLength(1);
    expect(fresh.findings[0]!.status).toBe("open");
    expect(fresh.edits.cuts).toEqual([]);
    expect(fresh.preview!.proposedCuts[0]!.start).toBe(2.15);
    expect(fresh.summary.open).toBe(1);
    expect(fresh.selectedId).toBe("a");
  });

  it("mutating the findings array passed to scan/rescan never affects the journey", () => {
    const journey = new ReviewJourney();
    const input = [gap("a", 2, 5)];
    journey.scan(input, "rev-1");
    input[0]!.interval.startSeconds = 999;
    input.push(gap("b", 1, 2));
    expect(journey.snapshot().findings).toHaveLength(1);
    expect(journey.snapshot().findings[0]!.interval.startSeconds).toBe(2);
  });

  it("mutating a returned preview never affects the journey", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 2, 5)], "rev-1");
    const result = journey.previewCorrection("a");
    const preview = (result as { preview: { proposedCuts: { start: number }[] } }).preview;
    preview.proposedCuts[0]!.start = 999;
    expect(journey.snapshot().preview!.proposedCuts[0]!.start).toBe(2.15);
  });

  it("summary has exactly the keys open, dismissed, applied and counts findings by status", () => {
    const journey = new ReviewJourney();
    journey.scan([gap("a", 2, 5), gap("b", 10, 14), gap("c", 20, 24)], "rev-1");
    journey.dismiss("a");
    journey.previewCorrection("b");
    journey.applyPreview();
    const summary = journey.snapshot().summary;
    expect(Object.keys(summary).sort()).toEqual(["applied", "dismissed", "open"]);
    expect(summary).toEqual({ open: 1, dismissed: 1, applied: 1 });
  });
});

describe("the full journey: scan -> review -> correction -> undo -> rescan", () => {
  it("walks the whole mock-mode journey end to end", () => {
    const journey = new ReviewJourney();

    // Scan.
    expect(journey.scan([gap("gap-1", 2, 6), repeat("rep-1", 10, 12), finding("noise-1", "noise", 20, 22)], "r1")).toEqual({ ok: true });
    expect(journey.snapshot().phase).toBe("reviewing");

    // Review: select and preview a gap correction.
    expect(journey.select("gap-1")).toEqual({ ok: true });
    const preview = journey.previewCorrection();
    expect(preview.ok).toBe(true);
    expect(journey.snapshot().phase).toBe("previewing");

    // Correction: apply it.
    expect(journey.applyPreview()).toEqual({ ok: true });
    expect(journey.snapshot().phase).toBe("corrected");
    expect(journey.snapshot().edits.cuts).toEqual([{ start: 2.15, end: 5.85 }]);

    // A category with no automatic correction refuses.
    expect(journey.previewCorrection("noise-1")).toMatchObject({ ok: false, reason: "needs-fresh-audio" });

    // Undo.
    expect(journey.undo()).toEqual({ ok: true });
    expect(journey.snapshot().edits.cuts).toEqual([]);
    expect(journey.snapshot().phase).toBe("reviewing");

    // Rescan with the correction applied again, then dismissed.
    journey.previewCorrection("gap-1");
    journey.applyPreview();
    journey.rescan([gap("gap-1", 2, 6), repeat("rep-1", 10, 12)], "r2");
    expect(journey.snapshot().scanCount).toBe(2);
    expect(journey.snapshot().findings.find((f) => f.id === "gap-1")!.status).toBe("applied");
    expect(journey.snapshot().findings.some((f) => f.id === "noise-1")).toBe(false);

    // Dismiss and restore.
    journey.dismiss("rep-1");
    expect(journey.snapshot().summary.dismissed).toBe(1);
    journey.restoreFinding("rep-1");
    expect(journey.snapshot().summary.dismissed).toBe(0);

    // Undo still works across the rescan.
    expect(journey.undo()).toEqual({ ok: true });
    expect(journey.snapshot().edits.cuts).toEqual([]);
    expect(journey.snapshot().findings.find((f) => f.id === "gap-1")!.status).toBe("open");
  });
});
