// The correction review: previews that never auto-edit, refusals with guidance, apply and
// undo, dismiss and restore, and rescan across revision changes.
import { describe, expect, it } from "vitest";
import type { Edits } from "../api/types";
import { CorrectionReview, type Finding } from "./corrections";

const finding = (id: string, category: string, startSeconds: number, endSeconds: number, extra: Partial<Finding> = {}): Finding => ({
  id,
  category,
  interval: { startSeconds, endSeconds },
  ...extra,
});

const gap = (id = "g1", startSeconds = 1, endSeconds = 2.8) => finding(id, "gap", startSeconds, endSeconds);
const repetition = (id = "r1", startSeconds = 4, endSeconds = 6) => finding(id, "repeated-phrase", startSeconds, endSeconds);

const NO_EDITS: Edits = { cuts: [], inserts: [] };

const review = (findings: Finding[], edits: Edits = NO_EDITS, revision = 1) => new CorrectionReview(findings, edits, revision);

const statusOf = (r: CorrectionReview, id: string) => r.snapshot().findings.find((f) => f.id === id)?.status;

describe("snapshot", () => {
  it("lists every finding open, with the given edits and revision, no preview, nothing to undo", () => {
    const edits: Edits = { cuts: [{ start: 10, end: 11 }], inserts: [{ at: 3, duration: 0.5 }] };
    const snap = review([gap(), repetition()], edits, 7).snapshot();
    expect(snap.revision).toBe(7);
    expect(snap.findings).toEqual([
      { ...gap(), status: "open" },
      { ...repetition(), status: "open" },
    ]);
    expect(snap.edits).toEqual(edits);
    expect(snap.preview).toBeNull();
    expect(snap.canUndo).toBe(false);
  });

  it("keeps optional finding fields through to the snapshot", () => {
    const f = finding("n1", "noise", 2, 3, { severity: "high", evidence: { db: 42 } });
    expect(review([f]).snapshot().findings[0]).toEqual({ ...f, status: "open" });
  });

  it("returns copies: mutating a snapshot changes nothing inside", () => {
    const r = review([gap()], { cuts: [{ start: 10, end: 11 }], inserts: [{ at: 3, duration: 0.5 }] });
    r.previewCorrection("g1");
    const snap = r.snapshot();
    snap.findings.push({ ...gap("injected", 0, 1), status: "open" });
    snap.findings[0]!.interval.startSeconds = 99;
    snap.edits.cuts[0]!.start = 99;
    snap.edits.inserts.length = 0;
    snap.preview!.proposedCuts[0]!.start = 99;
    snap.preview!.resultingCutSeconds = 99;
    const fresh = r.snapshot();
    expect(fresh.findings.map((f) => f.id)).toEqual(["g1"]);
    expect(fresh.findings[0]!.interval).toEqual({ startSeconds: 1, endSeconds: 2.8 });
    expect(fresh.edits).toEqual({ cuts: [{ start: 10, end: 11 }], inserts: [{ at: 3, duration: 0.5 }] });
    expect(fresh.preview!.proposedCuts).toEqual([{ start: 1.15, end: 2.65 }]);
    expect(fresh.preview!.resultingCutSeconds).toBe(1.5);
  });

  it("copies the constructor's inputs, so later mutation of them changes nothing", () => {
    const findings = [gap()];
    const edits: Edits = { cuts: [{ start: 10, end: 11 }], inserts: [] };
    const r = new CorrectionReview(findings, edits, 1);
    findings[0]!.interval.startSeconds = 99;
    findings.push(gap("injected", 0, 1));
    edits.cuts[0]!.start = 99;
    expect(r.snapshot().findings.map((f) => f.id)).toEqual(["g1"]);
    expect(r.snapshot().findings[0]!.interval.startSeconds).toBe(1);
    expect(r.snapshot().edits.cuts).toEqual([{ start: 10, end: 11 }]);
  });
});

describe("previewCorrection: trim-gap", () => {
  it.each(["silence", "gap", "long-gap"])("treats %s as a trim of the gap's middle, leaving 0.3 s in total", (category) => {
    const r = review([finding("g1", category, 1, 2.8)]);
    const result = r.previewCorrection("g1");
    expect(result).toEqual({
      ok: true,
      preview: {
        findingId: "g1",
        kind: "trim-gap",
        proposedCuts: [{ start: 1.15, end: 2.65 }],
        resultingCutSeconds: 1.5,
      },
    });
  });

  it("leaves 0.15 s at each end of the gap, whatever its length", () => {
    const r = review([gap("g1", 0, 10)]);
    const result = r.previewCorrection("g1");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const [cut] = result.preview.proposedCuts;
    expect(cut!.start - 0).toBeCloseTo(0.15);
    expect(10 - cut!.end).toBeCloseTo(0.15);
    expect(result.preview.resultingCutSeconds).toBeCloseTo(9.7);
  });

  it("matches the category case-insensitively", () => {
    expect(review([finding("g1", "Gap", 1, 2.8)]).previewCorrection("g1").ok).toBe(true);
    expect(review([finding("g1", " LONG-GAP ", 1, 2.8)]).previewCorrection("g1").ok).toBe(true);
  });

  it("never mutates the edits: previewing is not auto-editing", () => {
    const edits: Edits = { cuts: [{ start: 10, end: 11 }], inserts: [{ at: 3, duration: 0.5 }] };
    const r = review([gap()], edits);
    r.previewCorrection("g1");
    expect(r.snapshot().edits).toEqual(edits);
    expect(statusOf(r, "g1")).toBe("open");
    expect(r.snapshot().canUndo).toBe(false);
  });

  it("shows the preview in the snapshot", () => {
    const r = review([gap()]);
    r.previewCorrection("g1");
    expect(r.snapshot().preview).toEqual({
      findingId: "g1",
      kind: "trim-gap",
      proposedCuts: [{ start: 1.15, end: 2.65 }],
      resultingCutSeconds: 1.5,
    });
  });

  it.each([
    ["well under", 1, 1.2],
    ["exactly at", 1, 1.3],
  ])("refuses a gap %s 0.3 s as nothing-to-trim", (_label, start, end) => {
    const result = review([gap("g1", start, end)]).previewCorrection("g1");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("nothing-to-trim");
    expect(result.guidance).toBeTruthy();
  });

  it("refuses a degenerate gap without throwing", () => {
    const result = review([gap("g1", 2, 2)]).previewCorrection("g1");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("nothing-to-trim");
  });
});

describe("previewCorrection: cut-passage", () => {
  it.each(["repeated-phrase", "repetition"])("treats %s as a cut of exactly the interval", (category) => {
    const r = review([finding("r1", category, 4, 6.5)]);
    expect(r.previewCorrection("r1")).toEqual({
      ok: true,
      preview: {
        findingId: "r1",
        kind: "cut-passage",
        proposedCuts: [{ start: 4, end: 6.5 }],
        resultingCutSeconds: 2.5,
      },
    });
  });

  it("never mutates the edits", () => {
    const r = review([repetition()], { cuts: [{ start: 10, end: 11 }], inserts: [] });
    r.previewCorrection("r1");
    expect(r.snapshot().edits).toEqual({ cuts: [{ start: 10, end: 11 }], inserts: [] });
  });

  it("refuses an empty interval without throwing", () => {
    const result = review([repetition("r1", 4, 4)]).previewCorrection("r1");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("nothing-to-cut");
  });
});

describe("previewCorrection: refusals", () => {
  it.each(["noise", "echo", "clipping", "mouth-click"])(
    "refuses %s as needs-fresh-audio, with guidance to re-record",
    (category) => {
      const result = review([finding("n1", category, 2, 3)]).previewCorrection("n1");
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.reason).toBe("needs-fresh-audio");
      expect(result.guidance).toMatch(/re-record/i);
    },
  );

  it("refuses an unknown id without throwing", () => {
    const result = review([gap()]).previewCorrection("nope");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("unknown-finding");
    expect(result.guidance).toBeTruthy();
  });

  it("refuses a dismissed finding", () => {
    const r = review([gap()]);
    r.dismissFinding("g1");
    const result = r.previewCorrection("g1");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("dismissed");
  });

  it("refuses an applied finding", () => {
    const r = review([gap()]);
    r.previewCorrection("g1");
    r.applyPreview();
    const result = r.previewCorrection("g1");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("applied");
  });

  it("leaves any earlier preview in place when a refusal happens", () => {
    const r = review([gap(), repetition()]);
    r.previewCorrection("g1");
    const refused = r.previewCorrection("r1");
    expect(refused.ok).toBe(true); // sanity: r1 is previewable
    r.previewCorrection("g1");
    r.previewCorrection("nope");
    expect(r.snapshot().preview?.findingId).toBe("g1");
  });
});

describe("applyPreview", () => {
  it("refuses with no-preview when nothing was previewed", () => {
    const result = review([gap()]).applyPreview();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("no-preview");
      expect(result.guidance).toBeTruthy();
    }
  });

  it("merges the proposed cuts into the edits, preserving unrelated cuts and inserts", () => {
    const edits: Edits = { cuts: [{ start: 10, end: 11 }], inserts: [{ at: 3, duration: 0.5 }] };
    const r = review([gap()], edits);
    r.previewCorrection("g1");
    const result = r.applyPreview();
    expect(result.ok).toBe(true);
    const snap = r.snapshot();
    expect(snap.edits.cuts).toEqual([
      { start: 1.15, end: 2.65 },
      { start: 10, end: 11 },
    ]);
    expect(snap.edits.inserts).toEqual([{ at: 3, duration: 0.5 }]);
    expect(statusOf(r, "g1")).toBe("applied");
    expect(snap.preview).toBeNull();
    expect(snap.canUndo).toBe(true);
  });

  it("merges a proposed cut that overlaps an existing cut into one cut", () => {
    const r = review([gap("g1", 1, 2.8)], { cuts: [{ start: 2, end: 5 }], inserts: [] });
    r.previewCorrection("g1");
    r.applyPreview();
    expect(r.snapshot().edits.cuts).toEqual([{ start: 1.15, end: 5 }]);
  });

  it("does not duplicate a cut that is already there", () => {
    const r = review([repetition("r1", 4, 6)], { cuts: [{ start: 4, end: 6 }], inserts: [] });
    r.previewCorrection("r1");
    r.applyPreview();
    expect(r.snapshot().edits.cuts).toEqual([{ start: 4, end: 6 }]);
  });

  it("applies a cut-passage preview over exactly the interval", () => {
    const r = review([repetition("r1", 4, 6)]);
    r.previewCorrection("r1");
    r.applyPreview();
    expect(r.snapshot().edits.cuts).toEqual([{ start: 4, end: 6 }]);
    expect(statusOf(r, "r1")).toBe("applied");
  });
});

describe("undoCorrection", () => {
  it("refuses with nothing-to-undo when nothing was applied", () => {
    const result = review([gap()]).undoCorrection();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("nothing-to-undo");
  });

  it("restores the exact prior edits and reopens the finding", () => {
    const edits: Edits = { cuts: [{ start: 10, end: 11 }], inserts: [{ at: 3, duration: 0.5 }] };
    const r = review([gap()], edits);
    r.previewCorrection("g1");
    r.applyPreview();
    const result = r.undoCorrection();
    expect(result).toEqual({ ok: true, findingId: "g1" });
    const snap = r.snapshot();
    expect(snap.edits).toEqual(edits);
    expect(statusOf(r, "g1")).toBe("open");
    expect(snap.canUndo).toBe(false);
  });

  it("undoes the most recent application first, then the one before", () => {
    const r = review([gap("g1", 1, 2.8), repetition("r1", 4, 6)]);
    r.previewCorrection("g1");
    r.applyPreview();
    const afterFirst = r.snapshot().edits;
    r.previewCorrection("r1");
    r.applyPreview();
    expect(r.snapshot().edits.cuts).toEqual([
      { start: 1.15, end: 2.65 },
      { start: 4, end: 6 },
    ]);
    r.undoCorrection();
    expect(r.snapshot().edits).toEqual(afterFirst);
    expect(statusOf(r, "r1")).toBe("open");
    expect(statusOf(r, "g1")).toBe("applied");
    expect(r.snapshot().canUndo).toBe(true);
    r.undoCorrection();
    expect(r.snapshot().edits).toEqual(NO_EDITS);
    expect(statusOf(r, "g1")).toBe("open");
    expect(r.snapshot().canUndo).toBe(false);
  });
});

describe("dismiss and restore", () => {
  it("toggles a finding between open and dismissed", () => {
    const r = review([gap()]);
    expect(r.dismissFinding("g1")).toEqual({ ok: true });
    expect(statusOf(r, "g1")).toBe("dismissed");
    expect(r.restoreFinding("g1")).toEqual({ ok: true });
    expect(statusOf(r, "g1")).toBe("open");
  });

  it("clears the finding's preview when dismissed", () => {
    const r = review([gap()]);
    r.previewCorrection("g1");
    expect(r.snapshot().preview).not.toBeNull();
    r.dismissFinding("g1");
    expect(r.snapshot().preview).toBeNull();
  });

  it("leaves another finding's preview alone when one is dismissed", () => {
    const r = review([gap("g1", 1, 2.8), gap("g2", 4, 6)]);
    r.previewCorrection("g2");
    r.dismissFinding("g1");
    expect(r.snapshot().preview?.findingId).toBe("g2");
  });

  it("allows previewing again after a restore", () => {
    const r = review([gap()]);
    r.dismissFinding("g1");
    r.restoreFinding("g1");
    expect(r.previewCorrection("g1").ok).toBe(true);
  });

  it("refuses unknown ids without throwing", () => {
    const r = review([gap()]);
    expect(r.dismissFinding("nope").ok).toBe(false);
    expect(r.restoreFinding("nope").ok).toBe(false);
  });

  it("refuses to dismiss or restore an applied finding", () => {
    const r = review([gap()]);
    r.previewCorrection("g1");
    r.applyPreview();
    expect(r.dismissFinding("g1").ok).toBe(false);
    expect(r.restoreFinding("g1").ok).toBe(false);
    expect(statusOf(r, "g1")).toBe("applied");
  });

  it("does not touch the edits", () => {
    const r = review([gap()], { cuts: [{ start: 10, end: 11 }], inserts: [{ at: 3, duration: 0.5 }] });
    r.dismissFinding("g1");
    r.restoreFinding("g1");
    expect(r.snapshot().edits).toEqual({ cuts: [{ start: 10, end: 11 }], inserts: [{ at: 3, duration: 0.5 }] });
  });
});

describe("rescan", () => {
  it("keeps dismissals for findings still present, opens new findings, drops vanished ones", () => {
    const r = review([gap("g1", 1, 2.8), repetition("r1", 4, 6)]);
    r.dismissFinding("g1");
    const snap = r.rescan([gap("g1", 1, 2.8), finding("n1", "noise", 8, 9)], 1);
    expect(snap.findings.map((f) => [f.id, f.status])).toEqual([
      ["g1", "dismissed"],
      ["n1", "open"],
    ]);
  });

  it("keeps applied findings applied when they are still present", () => {
    const r = review([gap("g1", 1, 2.8)]);
    r.previewCorrection("g1");
    r.applyPreview();
    const snap = r.rescan([gap("g1", 1, 2.8)], 1);
    expect(statusOf(r, "g1")).toBe("applied");
    expect(snap.canUndo).toBe(true);
  });

  it("leaves the edits untouched", () => {
    const edits: Edits = { cuts: [{ start: 10, end: 11 }], inserts: [{ at: 3, duration: 0.5 }] };
    const r = review([gap()], edits);
    r.previewCorrection("g1");
    r.applyPreview();
    const after = r.snapshot().edits;
    r.rescan([gap("g1", 1, 2.8), repetition("r1", 4, 6)], 1);
    expect(r.snapshot().edits).toEqual(after);
    expect(after.cuts).toHaveLength(2);
  });

  it("takes the new finding data for findings still present", () => {
    const r = review([gap("g1", 1, 2.8)]);
    const snap = r.rescan([gap("g1", 1.5, 3)], 1);
    expect(snap.findings[0]!.interval).toEqual({ startSeconds: 1.5, endSeconds: 3 });
  });

  it("updates the revision", () => {
    const r = review([gap()], NO_EDITS, 1);
    expect(r.rescan([gap()], 2).revision).toBe(2);
    expect(r.snapshot().revision).toBe(2);
  });

  it("invalidates an open preview when the revision changed", () => {
    const r = review([gap()], NO_EDITS, 1);
    r.previewCorrection("g1");
    const snap = r.rescan([gap()], 2);
    expect(snap.preview).toBeNull();
  });

  it("keeps a surviving preview on a same-revision rescan", () => {
    const r = review([gap()], NO_EDITS, 1);
    r.previewCorrection("g1");
    const before = r.snapshot().preview;
    const snap = r.rescan([gap()], 1);
    expect(snap.preview).toEqual(before);
  });

  it("drops the preview when its finding vanished, even at the same revision", () => {
    const r = review([gap(), repetition()], NO_EDITS, 1);
    r.previewCorrection("g1");
    const snap = r.rescan([repetition()], 1);
    expect(snap.preview).toBeNull();
  });

  it("drops the preview when its finding did not survive as open", () => {
    const r = review([gap(), repetition()], NO_EDITS, 1);
    r.previewCorrection("g1");
    r.dismissFinding("g1");
    r.previewCorrection("r1");
    // g1 was dismissed, which cleared its own preview; r1's preview is open.
    const snap = r.rescan([gap(), repetition()], 1);
    expect(snap.preview?.findingId).toBe("r1");
  });

  it("returns a snapshot that is a copy", () => {
    const r = review([gap()]);
    const snap = r.rescan([gap()], 1);
    snap.findings.length = 0;
    snap.edits.cuts.push({ start: 0, end: 1 });
    expect(r.snapshot().findings).toHaveLength(1);
    expect(r.snapshot().edits.cuts).toEqual([]);
  });

  it("still undoes an application made before the rescan", () => {
    const r = review([gap()], { cuts: [{ start: 10, end: 11 }], inserts: [] });
    r.previewCorrection("g1");
    r.applyPreview();
    r.rescan([gap()], 5);
    expect(r.undoCorrection().ok).toBe(true);
    expect(r.snapshot().edits).toEqual({ cuts: [{ start: 10, end: 11 }], inserts: [] });
    expect(statusOf(r, "g1")).toBe("open");
  });
});
