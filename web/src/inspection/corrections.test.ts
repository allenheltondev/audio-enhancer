import { describe, expect, it } from "vitest";
import type { Edits, Word } from "../api/types";
import { classifyCuts } from "../transcript/cuts";
import { CorrectionReview, type Finding } from "./corrections";

const finding = (id: string, category: string, startSeconds: number, endSeconds: number): Finding =>
  ({ id, category, interval: { startSeconds, endSeconds } });

const gap = finding("gap", "long-gap", 2, 5);
const repeat = finding("repeat", "repeated-phrase", 10, 12.5);
const noise = finding("noise", "noise", 20, 21);
const all = [gap, repeat, noise];
/** Edits the user made that no correction touches. */
const own = (): Edits => ({ cuts: [{ start: 0.5, end: 1 }, { start: 30, end: 31 }], inserts: [{ at: 7, duration: 0.5 }] });
const review = (findings = all, edits = own()) => new CorrectionReview(findings, edits, "r1");

const statuses = (r: CorrectionReview) => Object.fromEntries(r.snapshot().findings.map((f) => [f.id, f.status]));
const preview = (r: CorrectionReview, id: string) => {
  const result = r.previewCorrection(id);
  if (!result.ok) throw new Error(result.reason);
  return result.preview;
};
const reason = (result: ReturnType<CorrectionReview["previewCorrection"]> | ReturnType<CorrectionReview["applyPreview"]>) =>
  result.ok ? "ok" : result.reason;

describe("preview", () => {
  it.each(["silence", "gap", "long-gap"])("trims the middle of a %s, leaving 0.3 s", (category) => {
    expect(preview(review([finding("g", category, 2, 5)]), "g")).toEqual({
      findingId: "g", kind: "trim-gap", proposedCuts: [{ start: 2.15, end: 4.85 }], resultingCutSeconds: 4.2,
    });
  });

  it.each(["repeated-phrase", "repetition"])("cuts exactly the passage of a %s", (category) => {
    expect(preview(review([finding("p", category, 10.0004, 12.5)]), "p")).toMatchObject({
      kind: "cut-passage", proposedCuts: [{ start: 10.0004, end: 12.5 }],
    });
  });

  it("never changes the edits", () => {
    const r = review();
    preview(r, "gap");
    preview(r, "repeat");
    expect(r.snapshot()).toMatchObject({ edits: own(), canUndo: false, preview: { findingId: "repeat" } });
  });

  it("keeps 0.3 s of what is still heard when part of the gap is already cut", () => {
    const r = review([gap], { cuts: [{ start: 1.5, end: 4 }], inserts: [] });
    expect(preview(r, "gap").proposedCuts).toEqual([{ start: 4.15, end: 4.85 }]);
    r.applyPreview();
    expect(r.snapshot().edits.cuts).toEqual([{ start: 1.5, end: 4 }, { start: 4.15, end: 4.85 }]);
  });

  it.each(["clipping", "noise", "level-change", "abrupt-edit", "pace", "something-new"])("asks for fresh audio for %s", (category) => {
    const result = review([finding("d", category, 1, 2)]).previewCorrection("d");
    expect(result).toMatchObject({ ok: false, reason: "needs-fresh-audio" });
    expect(!result.ok && result.guidance).toMatch(/re-record/i);
  });

  it("refuses unknown, dismissed and applied findings, keeping the open preview", () => {
    const r = review();
    preview(r, "repeat");
    r.applyPreview();
    r.dismissFinding("noise");
    preview(r, "gap");
    for (const [id, expected] of [["missing", "unknown-finding"], ["noise", "dismissed"], ["repeat", "applied"]] as const) {
      const result = r.previewCorrection(id);
      expect(reason(result)).toBe(expected);
      expect(!result.ok && result.guidance).toBeTruthy();
    }
    expect(r.snapshot().preview?.findingId).toBe("gap");
  });

  it("refuses when there is nothing to remove or no usable range", () => {
    const cases: [Finding, Edits["cuts"], string][] = [
      [finding("x", "gap", 1, 1.3), [], "nothing-to-trim"],
      [finding("x", "gap", 1, 1.305), [], "nothing-to-trim"],
      [finding("x", "gap", 2, 5), [{ start: 2.15, end: 4.85 }], "nothing-to-trim"],
      [finding("x", "repetition", 2, 5), [{ start: 1, end: 6 }], "nothing-to-trim"],
      [finding("x", "repetition", 5, 2), [], "invalid-interval"],
      [finding("x", "gap", Number.NaN, 2), [], "invalid-interval"],
    ];
    for (const [f, cuts, expected] of cases) {
      const r = review([f], { cuts, inserts: [] });
      expect(reason(r.previewCorrection("x"))).toBe(expected);
      expect(r.snapshot().preview).toBeNull();
    }
  });
});

describe("apply and undo", () => {
  it("refuses with no preview, and there is nothing to undo", () => {
    const r = review();
    expect(reason(r.applyPreview())).toBe("no-preview");
    expect(reason(r.undoCorrection())).toBe("nothing-to-undo");
    expect(r.snapshot().edits).toEqual(own());
  });

  it("merges the cut and leaves unrelated cuts and inserts alone", () => {
    const r = review();
    preview(r, "gap");
    expect(r.applyPreview()).toEqual({ ok: true });
    expect(r.snapshot()).toMatchObject({
      edits: { cuts: [{ start: 0.5, end: 1 }, { start: 2.15, end: 4.85 }, { start: 30, end: 31 }], inserts: own().inserts },
      preview: null, canUndo: true,
    });
    expect(statuses(r)).toEqual({ gap: "applied", repeat: "open", noise: "open" });
  });

  it("undoes one correction at a time, restoring the exact prior edits", () => {
    // The passage overlaps an existing cut, so applying it changes that cut.
    const edits: Edits = { cuts: [{ start: 12, end: 14 }], inserts: [{ at: 11, duration: 1 }] };
    const r = review(all, edits);
    preview(r, "gap");
    r.applyPreview();
    const afterGap = r.snapshot().edits;
    preview(r, "repeat");
    r.applyPreview();
    expect(r.snapshot().edits.cuts).toContainEqual({ start: 10, end: 14 });
    expect(r.snapshot().edits.inserts).toEqual(edits.inserts);

    expect(r.undoCorrection()).toEqual({ ok: true });
    expect(r.snapshot().edits).toEqual(afterGap);
    expect(statuses(r)).toMatchObject({ gap: "applied", repeat: "open" });
    r.undoCorrection();
    expect(r.snapshot()).toMatchObject({ edits, canUndo: false });
    expect(r.snapshot().edits).toEqual(edits);
    expect(statuses(r)).toMatchObject({ gap: "open" });
  });

  it("drops an open preview on undo", () => {
    const r = review();
    preview(r, "gap");
    r.applyPreview();
    preview(r, "repeat");
    r.undoCorrection();
    expect(r.snapshot().preview).toBeNull();
  });

  it("trims a pause the editor reads back as a shortened pause", () => {
    const words = [{ text: "one", start: 1, end: 2 }, { text: "two", start: 5, end: 6 }] as Word[];
    const r = review([gap], { cuts: [], inserts: [] });
    preview(r, "gap");
    r.applyPreview();
    expect(classifyCuts(words, r.snapshot().edits.cuts)).toMatchObject([{ kind: "pause", after: 0, keep: 0.3 }]);
  });
});

describe("dismiss and restore", () => {
  it("toggles the status and clears that finding's preview", () => {
    const r = review();
    preview(r, "gap");
    r.dismissFinding("repeat");
    expect(r.snapshot().preview?.findingId).toBe("gap");
    r.dismissFinding("gap");
    expect(r.snapshot().preview).toBeNull();
    expect(statuses(r)).toEqual({ gap: "dismissed", repeat: "dismissed", noise: "open" });
    r.restoreFinding("gap");
    expect(statuses(r).gap).toBe("open");
    expect(r.snapshot().edits).toEqual(own());
  });

  it("leaves an applied finding applied, and ignores unknown ids", () => {
    const r = review();
    preview(r, "gap");
    r.applyPreview();
    r.dismissFinding("gap");
    r.restoreFinding("gap");
    r.dismissFinding("missing");
    expect(statuses(r)).toEqual({ gap: "applied", repeat: "open", noise: "open" });
  });
});

describe("rescan", () => {
  it("keeps dismissals for findings still found, opens new ones and drops vanished ones", () => {
    const r = review();
    r.dismissFinding("noise");
    r.dismissFinding("repeat");
    const next = r.rescan([noise, finding("new", "gap", 40, 42)], "r2");
    expect(next.revision).toBe("r2");
    expect(statuses(r)).toEqual({ noise: "dismissed", new: "open" });
    expect(next.edits).toEqual(own());
    r.rescan(all, "r3");
    expect(statuses(r)).toEqual({ gap: "open", repeat: "open", noise: "dismissed" });
  });

  it("keeps a surviving preview on the same revision only", () => {
    const r = review();
    preview(r, "gap");
    expect(r.rescan(all, "r1").preview?.findingId).toBe("gap");
    expect(r.rescan(all, "r2").preview).toBeNull();
    expect(reason(r.applyPreview())).toBe("no-preview");
  });

  it("drops the preview when its finding vanishes or moves", () => {
    for (const next of [[repeat], [finding("gap", "long-gap", 2, 4)]]) {
      const r = review();
      preview(r, "gap");
      expect(r.rescan(next, "r1").preview).toBeNull();
    }
  });

  it("can still undo a correction whose finding is gone, and shows it applied if found again", () => {
    const r = review();
    preview(r, "gap");
    r.applyPreview();
    r.rescan([noise], "r2");
    expect(r.snapshot().canUndo).toBe(true);
    r.rescan(all, "r3");
    expect(statuses(r).gap).toBe("applied");
    r.undoCorrection();
    expect(r.snapshot().edits).toEqual(own());
    expect(statuses(r).gap).toBe("open");
  });
});

describe("copies", () => {
  it("shares nothing with the caller, coming in or going out", () => {
    const findings = [structuredClone(gap)];
    const edits = own();
    const r = new CorrectionReview(findings, edits, "r1");
    findings[0]!.interval.startSeconds = 0;
    edits.cuts.length = 0;
    preview(r, "gap").proposedCuts[0]!.end = 99;
    const snapshot = r.snapshot();
    snapshot.findings[0]!.interval.endSeconds = 99;
    snapshot.edits.cuts.push({ start: 50, end: 60 });
    snapshot.preview!.proposedCuts.length = 0;
    expect(r.snapshot()).toMatchObject({ findings: [gap], edits: own(), preview: { proposedCuts: [{ start: 2.15, end: 4.85 }] } });
    expect(r.snapshot().edits).toEqual(own());
  });
});
