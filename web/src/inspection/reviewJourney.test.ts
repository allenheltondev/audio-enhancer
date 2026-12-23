import { describe, expect, it } from "vitest";
import { JOURNEY_GAP_KEEP_SECONDS, ReviewJourney, type Finding, type JourneyResult, type Revision } from "./reviewJourney";

const finding = (id: string, category: string, startSeconds: number, endSeconds: number, extra: Record<string, unknown> = {}): Finding => ({
  id,
  category,
  interval: { startSeconds, endSeconds },
  ...extra,
});

const scanned = (findings: readonly Finding[], revision: Revision = "r1"): ReviewJourney => {
  const journey = new ReviewJourney();
  const result = journey.scan(findings, revision);
  if (!result.ok) throw new Error(`scan refused: ${result.reason}`);
  return journey;
};

const expectRefusal = (result: JourneyResult, reason: string): void => {
  if (result.ok) throw new Error(`expected refusal ${reason}, got ok`);
  expect(result.reason).toBe(reason);
  expect(typeof result.guidance).toBe("string");
  expect(result.guidance.length).toBeGreaterThan(0);
};

const expectOk = (result: JourneyResult): void => {
  if (!result.ok) throw new Error(`expected ok, got refusal ${result.reason}: ${result.guidance}`);
};

/** Applies a preview for `id` and asserts both steps succeeded. */
const previewAndApply = (journey: ReviewJourney, id: string): void => {
  const preview = journey.previewCorrection(id);
  if (!preview.ok) throw new Error(`preview refused: ${preview.reason}`);
  expectOk(journey.applyPreview());
};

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
  it("stores the findings open, in input order, with the revision as given", () => {
    const journey = new ReviewJourney();
    expectOk(journey.scan([finding("b", "gap", 2, 3), finding("a", "silence", 0, 1)], "rev-1"));
    const snapshot = journey.snapshot();
    expect(snapshot.phase).toBe("reviewing");
    expect(snapshot.scanCount).toBe(1);
    expect(snapshot.revision).toBe("rev-1");
    expect(snapshot.findings.map((f) => f.id)).toEqual(["b", "a"]);
    expect(snapshot.findings.map((f) => f.status)).toEqual(["open", "open"]);
    expect(snapshot.summary).toEqual({ open: 2, dismissed: 0, applied: 0 });
  });

  it("accepts an empty findings list", () => {
    const journey = new ReviewJourney();
    expectOk(journey.scan([], 7));
    expect(journey.snapshot()).toMatchObject({ phase: "reviewing", scanCount: 1, revision: 7, findings: [] });
  });

  it("refuses a second scan with already-scanned and changes nothing", () => {
    const journey = scanned([finding("a", "gap", 0, 1)]);
    const before = journey.snapshot();
    expectRefusal(journey.scan([finding("b", "gap", 0, 1)], "r2"), "already-scanned");
    expect(journey.snapshot()).toEqual(before);
  });

  it("refuses invalid findings with invalid-findings and changes nothing", () => {
    const cases: [string, Finding[]][] = [
      ["duplicate ids", [finding("a", "gap", 0, 1), finding("a", "gap", 2, 3)]],
      ["empty id", [finding("", "gap", 0, 1)]],
      ["negative start", [finding("a", "gap", -1, 1)]],
      ["start equals end", [finding("a", "gap", 1, 1)]],
      ["start after end", [finding("a", "gap", 2, 1)]],
      ["NaN end", [finding("a", "gap", 0, Number.NaN)]],
      ["infinite start", [finding("a", "gap", Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY)]],
      ["missing interval", [{ id: "a", category: "gap" } as unknown as Finding]],
    ];
    for (const [label, findings] of cases) {
      const journey = new ReviewJourney();
      const result = journey.scan(findings, "r1");
      expectRefusal(result, "invalid-findings");
      expect(journey.snapshot().phase, label).toBe("idle");
      expect(journey.snapshot().scanCount, label).toBe(0);
    }
  });
});

describe("findings order", () => {
  it("keps the exact input order through every mutation, never re-sorted", () => {
    const journey = scanned([
      finding("c", "gap", 5, 6),
      finding("a", "repeated-phrase", 1, 2),
      finding("b", "noise", 3, 4),
    ]);
    const order = () => journey.snapshot().findings.map((f) => f.id);
    expect(order()).toEqual(["c", "a", "b"]);
    expectOk(journey.select("a"));
    expect(order()).toEqual(["c", "a", "b"]);
    expectOk(journey.previewCorrection("a"));
    expect(order()).toEqual(["c", "a", "b"]);
    expectOk(journey.applyPreview());
    expect(order()).toEqual(["c", "a", "b"]);
    expectOk(journey.dismiss("c"));
    expect(order()).toEqual(["c", "a", "b"]);
    expectOk(journey.restoreFinding("c"));
    expect(order()).toEqual(["c", "a", "b"]);
    expectOk(journey.undo());
    expect(order()).toEqual(["c", "a", "b"]);
  });

  it("drops vanished findings and inserts new ones at their input positions on rescan", () => {
    const journey = scanned([finding("a", "gap", 0, 1), finding("b", "gap", 2, 3), finding("c", "gap", 4, 5)]);
    expectOk(journey.rescan([finding("c", "gap", 4, 5), finding("d", "gap", 6, 7), finding("a", "gap", 0, 1)], "r2"));
    expect(journey.snapshot().findings.map((f) => f.id)).toEqual(["c", "d", "a"]);
  });
});

describe("select", () => {
  it("sets selectedId only: no preview, no phase change", () => {
    const journey = scanned([finding("a", "gap", 0, 1)]);
    expectOk(journey.select("a"));
    expect(journey.snapshot()).toMatchObject({ selectedId: "a", preview: null, phase: "reviewing" });
  });

  it("refuses unknown ids and findings that are not open", () => {
    const journey = scanned([finding("a", "gap", 0, 1), finding("b", "gap", 2, 3)]);
    expectRefusal(journey.select("nope"), "unknown-finding");
    expectOk(journey.dismiss("b"));
    expectRefusal(journey.select("b"), "not-open");
    previewAndApply(journey, "a");
    expectRefusal(journey.select("a"), "not-open");
  });
});

describe("previewCorrection", () => {
  it("refuses with no-selection when there is no selection and no id", () => {
    const journey = scanned([finding("a", "gap", 0, 1)]);
    expectRefusal(journey.previewCorrection(), "no-selection");
  });

  it("refuses unknown ids", () => {
    const journey = scanned([finding("a", "gap", 0, 1)]);
    expectRefusal(journey.previewCorrection("nope"), "unknown-finding");
  });

  it("defaults to the selection", () => {
    const journey = scanned([finding("a", "gap", 0.5, 2.5)]);
    expectOk(journey.select("a"));
    const result = journey.previewCorrection();
    expectOk(result);
    if (!result.ok) return;
    expect(result.preview?.findingId).toBe("a");
  });

  it("previews a trim-gap for silence, gap and long-gap, keeping 0.3 s (0.15 s each side)", () => {
    for (const category of ["silence", "gap", "long-gap"]) {
      const journey = scanned([finding("a", category, 0.5, 2.5)]);
      const result = journey.previewCorrection("a");
      expectOk(result);
      if (!result.ok || !result.preview) throw new Error("expected a preview");
      expect(result.preview).toEqual({
        findingId: "a",
        kind: "trim-gap",
        proposedCuts: [{ start: 0.5 + 0.15, end: 2.5 - 0.15 }],
        resultingCutSeconds: 2.5 - 0.5 - JOURNEY_GAP_KEEP_SECONDS,
      });
      const snapshot = journey.snapshot();
      expect(snapshot.phase).toBe("previewing");
      expect(snapshot.selectedId).toBe("a");
      expect(snapshot.edits.cuts).toEqual([]); // a preview never mutates the edits
    }
  });

  it("refuses nothing-to-trim for a gap of JOURNEY_GAP_KEEP_SECONDS or less", () => {
    for (const [start, end] of [[0, 0.3], [0.5, 0.75], [1, 1.2]] as const) {
      const journey = scanned([finding("a", "gap", start, end)]);
      const before = journey.snapshot();
      expectRefusal(journey.previewCorrection("a"), "nothing-to-trim");
      expect(journey.snapshot()).toEqual(before);
    }
  });

  it("previews a cut-passage for repeated-phrase and repetition, cutting exactly the interval", () => {
    for (const category of ["repeated-phrase", "repetition"]) {
      const journey = scanned([finding("a", category, 1.5, 4)]);
      const result = journey.previewCorrection("a");
      expectOk(result);
      if (!result.ok || !result.preview) throw new Error("expected a preview");
      expect(result.preview).toEqual({
        findingId: "a",
        kind: "cut-passage",
        proposedCuts: [{ start: 1.5, end: 4 }],
        resultingCutSeconds: 4 - 1.5,
      });
    }
  });

  it("refuses needs-fresh-audio for any other category, case-sensitively", () => {
    for (const category of ["noise", "Gap", "SILENCE", "filler"]) {
      const journey = scanned([finding("a", category, 0, 5)]);
      const before = journey.snapshot();
      expectRefusal(journey.previewCorrection("a"), "needs-fresh-audio");
      expect(journey.snapshot()).toEqual(before);
    }
  });

  it("refuses not-open for dismissed and applied findings, leaving all state untouched", () => {
    const journey = scanned([finding("a", "gap", 0.5, 2.5), finding("b", "gap", 3, 5)]);
    expectOk(journey.previewCorrection("a")); // a surviving preview on a
    expectOk(journey.dismiss("b"));
    const before = journey.snapshot();
    expectRefusal(journey.previewCorrection("b"), "not-open");
    expect(journey.snapshot()).toEqual(before); // preview, selection, edits, statuses untouched

    previewAndApply(journey, "a");
    const afterApply = journey.snapshot();
    expectRefusal(journey.previewCorrection("a"), "not-open");
    expectRefusal(journey.previewCorrection(), "not-open"); // the selection still points at applied a
    expect(journey.snapshot()).toEqual(afterApply);
  });

  it("replaces any previous preview on success", () => {
    const journey = scanned([finding("a", "gap", 0.5, 2.5), finding("b", "repeated-phrase", 4, 5)]);
    expectOk(journey.previewCorrection("a"));
    const result = journey.previewCorrection("b");
    expectOk(result);
    if (!result.ok || !result.preview) throw new Error("expected a preview");
    expect(result.preview.findingId).toBe("b");
    expect(journey.snapshot().preview?.findingId).toBe("b");
    expect(journey.snapshot().selectedId).toBe("b");
  });
});

describe("applyPreview", () => {
  it("refuses no-preview when no preview is open", () => {
    const journey = scanned([finding("a", "gap", 0, 1)]);
    const before = journey.snapshot();
    expectRefusal(journey.applyPreview(), "no-preview");
    expect(journey.snapshot()).toEqual(before);
  });

  it("merges the proposed cuts, marks the finding applied, clears the preview, keeps the selection", () => {
    const journey = scanned([finding("a", "repeated-phrase", 1, 2)]);
    expectOk(journey.select("a"));
    expectOk(journey.previewCorrection("a"));
    expectOk(journey.applyPreview());
    const snapshot = journey.snapshot();
    expect(snapshot.edits.cuts).toEqual([{ start: 1, end: 2 }]);
    expect(snapshot.findings[0]!.status).toBe("applied");
    expect(snapshot.preview).toBeNull();
    expect(snapshot.selectedId).toBe("a"); // unchanged
    expect(snapshot.phase).toBe("corrected");
    expect(snapshot.canUndo).toBe(true);
    expect(snapshot.summary).toEqual({ open: 0, dismissed: 0, applied: 1 });
  });

  it("keeps cuts sorted by start with exactly the keys start and end", () => {
    const journey = scanned([finding("a", "repeated-phrase", 5, 6), finding("b", "repeated-phrase", 1, 2)]);
    previewAndApply(journey, "a");
    previewAndApply(journey, "b");
    const cuts = journey.snapshot().edits.cuts;
    expect(cuts).toEqual([
      { start: 1, end: 2 },
      { start: 5, end: 6 },
    ]);
    for (const cut of cuts) expect(Object.keys(cut).sort()).toEqual(["end", "start"]);
  });

  it("merges overlapping and touching cuts into one", () => {
    const touching = scanned([finding("a", "repeated-phrase", 1, 2), finding("b", "repeated-phrase", 2, 3)]);
    previewAndApply(touching, "a");
    previewAndApply(touching, "b");
    expect(touching.snapshot().edits.cuts).toEqual([{ start: 1, end: 3 }]);

    const overlapping = scanned([finding("a", "repeated-phrase", 1, 2), finding("b", "repeated-phrase", 1.5, 2.5)]);
    previewAndApply(overlapping, "a");
    previewAndApply(overlapping, "b");
    expect(overlapping.snapshot().edits.cuts).toEqual([{ start: 1, end: 2.5 }]);

    const contained = scanned([finding("a", "repeated-phrase", 1, 3), finding("b", "repeated-phrase", 1.5, 2)]);
    previewAndApply(contained, "a");
    previewAndApply(contained, "b");
    expect(contained.snapshot().edits.cuts).toEqual([{ start: 1, end: 3 }]);
  });
});

describe("undo", () => {
  it("refuses nothing-to-undo on an empty stack, with no state change", () => {
    const journey = scanned([finding("a", "gap", 0, 1)]);
    const before = journey.snapshot();
    expectRefusal(journey.undo(), "nothing-to-undo");
    expect(journey.snapshot()).toEqual(before);
  });

  it("restores the exact cuts from before the apply and reopens the finding", () => {
    const journey = scanned([finding("a", "repeated-phrase", 1, 2), finding("b", "repeated-phrase", 5, 6)]);
    previewAndApply(journey, "a");
    previewAndApply(journey, "b");
    expect(journey.snapshot().edits.cuts).toEqual([
      { start: 1, end: 2 },
      { start: 5, end: 6 },
    ]);

    expectOk(journey.undo()); // pops b's apply
    let snapshot = journey.snapshot();
    expect(snapshot.edits.cuts).toEqual([{ start: 1, end: 2 }]);
    expect(snapshot.findings.find((f) => f.id === "b")!.status).toBe("open");
    expect(snapshot.findings.find((f) => f.id === "a")!.status).toBe("applied");
    expect(snapshot.phase).toBe("corrected");
    expect(snapshot.canUndo).toBe(true);

    expectOk(journey.undo()); // pops a's apply
    snapshot = journey.snapshot();
    expect(snapshot.edits.cuts).toEqual([]);
    expect(snapshot.findings.every((f) => f.status === "open")).toBe(true);
    expect(snapshot.phase).toBe("reviewing");
    expect(snapshot.canUndo).toBe(false);

    expectRefusal(journey.undo(), "nothing-to-undo");
  });

  it("is LIFO with no redo: a new apply after an undo is popped first, then older entries", () => {
    const journey = scanned([
      finding("a", "repeated-phrase", 1, 2),
      finding("b", "repeated-phrase", 3, 4),
      finding("c", "repeated-phrase", 5, 6),
    ]);
    previewAndApply(journey, "a");
    previewAndApply(journey, "b");
    expectOk(journey.undo()); // b's correction discarded
    previewAndApply(journey, "c");
    expect(journey.snapshot().edits.cuts).toEqual([
      { start: 1, end: 2 },
      { start: 5, end: 6 },
    ]);
    expectOk(journey.undo()); // pops c's apply, not the discarded b
    expect(journey.snapshot().edits.cuts).toEqual([{ start: 1, end: 2 }]);
    expectOk(journey.undo()); // continues down to a's apply
    expect(journey.snapshot().edits.cuts).toEqual([]);
    expect(journey.snapshot().findings.every((f) => f.status === "open")).toBe(true);
    expectRefusal(journey.undo(), "nothing-to-undo");
  });

  it("clears any open preview", () => {
    const journey = scanned([finding("a", "repeated-phrase", 1, 2), finding("b", "gap", 4, 6)]);
    previewAndApply(journey, "a");
    expectOk(journey.previewCorrection("b"));
    expect(journey.snapshot().phase).toBe("previewing");
    expectOk(journey.undo());
    expect(journey.snapshot().preview).toBeNull();
    expect(journey.snapshot().phase).toBe("reviewing");
  });

  it("still works after a rescan: restores the pre-apply cuts, reopening the finding if it survived", () => {
    const journey = scanned([finding("a", "repeated-phrase", 1, 2), finding("b", "gap", 4, 6)]);
    previewAndApply(journey, "a");
    expectOk(journey.rescan([finding("a", "repeated-phrase", 1, 2), finding("b", "gap", 4, 6)], "r2"));
    expect(journey.snapshot().canUndo).toBe(true); // rescan does not touch the undo stack
    expectOk(journey.undo());
    expect(journey.snapshot().edits.cuts).toEqual([]);
    expect(journey.snapshot().findings.find((f) => f.id === "a")!.status).toBe("open");

    // The finding vanished in the rescan: the cuts are still restored, nothing to reopen.
    const vanished = scanned([finding("a", "repeated-phrase", 1, 2)]);
    previewAndApply(vanished, "a");
    expectOk(vanished.rescan([finding("b", "gap", 4, 6)], "r2"));
    expectOk(vanished.undo());
    expect(vanished.snapshot().edits.cuts).toEqual([]);
    expect(vanished.snapshot().findings.map((f) => f.id)).toEqual(["b"]);
  });

  it("is not affected by dismiss or restore", () => {
    const journey = scanned([finding("a", "repeated-phrase", 1, 2), finding("b", "gap", 4, 6)]);
    previewAndApply(journey, "a");
    expectOk(journey.dismiss("b"));
    expectOk(journey.restoreFinding("b"));
    expect(journey.snapshot().canUndo).toBe(true);
    expectOk(journey.undo());
    expect(journey.snapshot().edits.cuts).toEqual([]);
  });

  it("re-applying an undone correction works, and undoing it again empties the stack", () => {
    const journey = scanned([finding("a", "repeated-phrase", 1, 2)]);
    previewAndApply(journey, "a");
    expectOk(journey.undo());
    previewAndApply(journey, "a"); // re-applied after the undo, as the contract describes
    expect(journey.snapshot().edits.cuts).toEqual([{ start: 1, end: 2 }]);
    expect(journey.snapshot().findings[0]!.status).toBe("applied");
    expectOk(journey.undo());
    expect(journey.snapshot().edits.cuts).toEqual([]);
    expect(journey.snapshot().findings[0]!.status).toBe("open");
    expect(journey.snapshot().canUndo).toBe(false);
    expectRefusal(journey.undo(), "nothing-to-undo"); // every apply has been undone
  });
});

describe("dismiss and restoreFinding", () => {
  it("refuses unknown ids for both", () => {
    const journey = scanned([finding("a", "gap", 0, 1)]);
    expectRefusal(journey.dismiss("nope"), "unknown-finding");
    expectRefusal(journey.restoreFinding("nope"), "unknown-finding");
  });

  it("dismissing an open finding clears its preview and selection only if they point at it", () => {
    const journey = scanned([finding("a", "gap", 0.5, 2.5), finding("b", "gap", 4, 6)]);
    expectOk(journey.previewCorrection("a")); // preview and selection on a
    expectOk(journey.dismiss("b")); // another finding: preview and selection untouched
    expect(journey.snapshot().preview?.findingId).toBe("a");
    expect(journey.snapshot().selectedId).toBe("a");
    expect(journey.snapshot().phase).toBe("previewing");

    expectOk(journey.dismiss("a")); // points at it: both cleared
    const snapshot = journey.snapshot();
    expect(snapshot.preview).toBeNull();
    expect(snapshot.selectedId).toBeNull();
    expect(snapshot.findings.find((f) => f.id === "a")!.status).toBe("dismissed");
    expect(snapshot.summary).toEqual({ open: 0, dismissed: 2, applied: 0 });
  });

  it("is an idempotent no-op on an already-dismissed finding", () => {
    const journey = scanned([finding("a", "gap", 0, 1)]);
    expectOk(journey.dismiss("a"));
    const before = journey.snapshot();
    expectOk(journey.dismiss("a"));
    expect(journey.snapshot()).toEqual(before);
  });

  it("refuses to dismiss an applied finding with not-open", () => {
    const journey = scanned([finding("a", "repeated-phrase", 1, 2)]);
    previewAndApply(journey, "a");
    const before = journey.snapshot();
    expectRefusal(journey.dismiss("a"), "not-open");
    expect(journey.snapshot()).toEqual(before);
  });

  it("restoring a dismissed finding reopens it without selecting or previewing it", () => {
    const journey = scanned([finding("a", "gap", 0, 1)]);
    expectOk(journey.dismiss("a"));
    expectOk(journey.restoreFinding("a"));
    expect(journey.snapshot()).toMatchObject({
      selectedId: null,
      preview: null,
      phase: "reviewing",
      summary: { open: 1, dismissed: 0, applied: 0 },
    });
    expect(journey.snapshot().findings[0]!.status).toBe("open");
  });

  it("is an idempotent no-op on open and applied findings", () => {
    const journey = scanned([finding("a", "gap", 0, 1), finding("b", "repeated-phrase", 2, 3)]);
    previewAndApply(journey, "b");
    const before = journey.snapshot();
    expectOk(journey.restoreFinding("a")); // open
    expectOk(journey.restoreFinding("b")); // applied stays applied
    expect(journey.snapshot()).toEqual(before);
  });
});

describe("rescan", () => {
  it("refuses not-scanned before the first scan", () => {
    const journey = new ReviewJourney();
    const before = journey.snapshot();
    expectRefusal(journey.rescan([finding("a", "gap", 0, 1)], "r1"), "not-scanned");
    expect(journey.snapshot()).toEqual(before);
  });

  it("validates findings exactly as scan does, with no state change", () => {
    const journey = scanned([finding("a", "gap", 0, 1)]);
    const before = journey.snapshot();
    expectRefusal(journey.rescan([finding("a", "gap", 0, 1), finding("a", "gap", 2, 3)], "r2"), "invalid-findings");
    expectRefusal(journey.rescan([finding("b", "gap", 3, 2)], "r2"), "invalid-findings");
    expect(journey.snapshot()).toEqual(before);
  });

  it("persists dismissals and applied marks by id, replacing the stored finding data", () => {
    const journey = scanned([finding("a", "repeated-phrase", 1, 2, { severity: "low" }), finding("b", "gap", 4, 6)]);
    previewAndApply(journey, "a");
    expectOk(journey.dismiss("b"));
    expectOk(journey.rescan([finding("a", "repeated-phrase", 10, 20, { severity: "high" }), finding("b", "gap", 40, 60)], "r2"));
    const snapshot = journey.snapshot();
    expect(snapshot.scanCount).toBe(2);
    expect(snapshot.revision).toBe("r2");
    const a = snapshot.findings.find((f) => f.id === "a")!;
    expect(a.status).toBe("applied");
    expect(a.interval).toEqual({ startSeconds: 10, endSeconds: 20 }); // data replaced
    expect(a.severity).toBe("high");
    expect(snapshot.findings.find((f) => f.id === "b")!.status).toBe("dismissed");
    expect(snapshot.edits.cuts).toEqual([{ start: 1, end: 2 }]); // edits untouched
  });

  it("invalidates any open preview when the revision changes", () => {
    const journey = scanned([finding("a", "gap", 0.5, 2.5)], "r1");
    expectOk(journey.previewCorrection("a"));
    expectOk(journey.rescan([finding("a", "gap", 0.5, 2.5)], "r2"));
    expect(journey.snapshot().preview).toBeNull();
    expect(journey.snapshot().phase).toBe("reviewing");
  });

  it("keeps a preview on a same-revision rescan whose finding survives open", () => {
    const journey = scanned([finding("a", "gap", 0.5, 2.5)], "r1");
    expectOk(journey.previewCorrection("a"));
    const preview = journey.snapshot().preview;
    expectOk(journey.rescan([finding("a", "gap", 0.5, 2.5)], "r1"));
    expect(journey.snapshot().preview).toEqual(preview);
    expect(journey.snapshot().phase).toBe("previewing");
  });

  it("drops a preview on a same-revision rescan whose finding vanished", () => {
    const journey = scanned([finding("a", "gap", 0.5, 2.5), finding("b", "gap", 4, 6)], "r1");
    expectOk(journey.previewCorrection("a"));
    expectOk(journey.rescan([finding("b", "gap", 4, 6)], "r1"));
    expect(journey.snapshot().preview).toBeNull();
  });

  it("clears selectedId when the selected finding vanished or is no longer open, otherwise keeps it", () => {
    const kept = scanned([finding("a", "gap", 0, 1), finding("b", "gap", 2, 3)]);
    expectOk(kept.select("a"));
    expectOk(kept.rescan([finding("a", "gap", 0, 1), finding("b", "gap", 2, 3)], "r2"));
    expect(kept.snapshot().selectedId).toBe("a");

    const vanished = scanned([finding("a", "gap", 0, 1), finding("b", "gap", 2, 3)]);
    expectOk(vanished.select("a"));
    expectOk(vanished.rescan([finding("b", "gap", 2, 3)], "r2"));
    expect(vanished.snapshot().selectedId).toBeNull();

    const applied = scanned([finding("a", "repeated-phrase", 1, 2)]);
    previewAndApply(applied, "a"); // selection still points at a, now applied
    expect(applied.snapshot().selectedId).toBe("a");
    expectOk(applied.rescan([finding("a", "repeated-phrase", 1, 2)], "r2"));
    expect(applied.snapshot().selectedId).toBeNull(); // no longer open
  });
});

describe("snapshot", () => {
  it("carries extra fields and severity through unchanged", () => {
    const journey = scanned([finding("a", "gap", 0, 1, { severity: "high", note: "keep", nested: { deep: [1, 2] } })]);
    const stored = journey.snapshot().findings[0]!;
    expect(stored).toEqual({
      id: "a",
      category: "gap",
      interval: { startSeconds: 0, endSeconds: 1 },
      severity: "high",
      note: "keep",
      nested: { deep: [1, 2] },
      status: "open",
    });
  });

  it("is a deep copy: mutating a snapshot never affects the journey", () => {
    const journey = scanned([finding("a", "gap", 0.5, 2.5, { nested: { deep: 1 } })]);
    expectOk(journey.previewCorrection("a"));
    expectOk(journey.applyPreview());
    const snapshot = journey.snapshot();
    snapshot.findings[0]!.interval.startSeconds = 999;
    (snapshot.findings[0]!.nested as { deep: number }).deep = 999;
    snapshot.edits.cuts.push({ start: 0, end: 1 });
    snapshot.edits.cuts[0]!.start = 999;
    if (snapshot.preview) snapshot.preview.proposedCuts[0]!.start = 999;
    (snapshot.summary as Record<string, number>).open = 999;
    const fresh = journey.snapshot();
    expect(fresh.findings[0]!.interval.startSeconds).toBe(0.5);
    expect(fresh.findings[0]!.nested).toEqual({ deep: 1 });
    expect(fresh.edits.cuts).toEqual([{ start: 0.5 + 0.15, end: 2.5 - 0.15 }]);
    expect(fresh.summary).toEqual({ open: 0, dismissed: 0, applied: 1 });
  });

  it("is not affected by mutating the findings array passed to scan or rescan", () => {
    const findings = [finding("a", "gap", 0.5, 2.5)];
    const journey = scanned(findings);
    findings[0]!.interval.startSeconds = 999;
    findings.push(finding("b", "gap", 4, 5));
    expect(journey.snapshot().findings).toHaveLength(1);
    expect(journey.snapshot().findings[0]!.interval.startSeconds).toBe(0.5);

    const rescanFindings = [finding("a", "gap", 0.5, 2.5)];
    expectOk(journey.rescan(rescanFindings, "r2"));
    rescanFindings[0]!.interval.startSeconds = 999;
    expect(journey.snapshot().findings[0]!.interval.startSeconds).toBe(0.5);
  });

  it("is not affected by mutating a returned preview", () => {
    const journey = scanned([finding("a", "gap", 0.5, 2.5)]);
    const result = journey.previewCorrection("a");
    if (!result.ok || !result.preview) throw new Error("expected a preview");
    result.preview.proposedCuts[0]!.start = 999;
    result.preview.resultingCutSeconds = 999;
    expect(journey.snapshot().preview).toEqual({
      findingId: "a",
      kind: "trim-gap",
      proposedCuts: [{ start: 0.5 + 0.15, end: 2.5 - 0.15 }],
      resultingCutSeconds: 2.5 - 0.5 - JOURNEY_GAP_KEEP_SECONDS,
    });
  });

  it("has exactly the keys open, dismissed and applied in summary", () => {
    const journey = scanned([finding("a", "gap", 0, 1)]);
    expect(Object.keys(journey.snapshot().summary).sort()).toEqual(["applied", "dismissed", "open"]);
  });
});

describe("the full journey: scan -> review -> correction -> undo -> rescan", () => {
  it("walks the whole mock-mode journey", () => {
    const journey = new ReviewJourney();
    expect(journey.snapshot().phase).toBe("idle");

    // Scan.
    expectOk(
      journey.scan(
        [finding("g1", "gap", 1, 3), finding("r1", "repeated-phrase", 5, 6), finding("n1", "noise", 8, 9)],
        "r1",
      ),
    );
    expect(journey.snapshot()).toMatchObject({ phase: "reviewing", scanCount: 1, summary: { open: 3, dismissed: 0, applied: 0 } });

    // Review: select and preview a correction.
    expectOk(journey.select("g1"));
    const preview = journey.previewCorrection();
    expectOk(preview);
    if (!preview.ok || !preview.preview) throw new Error("expected a preview");
    expect(preview.preview.kind).toBe("trim-gap");
    expect(journey.snapshot().phase).toBe("previewing");

    // Correction: apply it, then a second one.
    expectOk(journey.applyPreview());
    expect(journey.snapshot()).toMatchObject({ phase: "corrected", canUndo: true });
    expect(journey.snapshot().edits.cuts).toEqual([{ start: 1 + 0.15, end: 3 - 0.15 }]);
    previewAndApply(journey, "r1");
    expect(journey.snapshot().edits.cuts).toEqual([
      { start: 1 + 0.15, end: 3 - 0.15 },
      { start: 5, end: 6 },
    ]);

    // A finding that needs fresh audio cannot be corrected; dismiss it instead.
    expectRefusal(journey.previewCorrection("n1"), "needs-fresh-audio");
    expectOk(journey.dismiss("n1"));
    expect(journey.snapshot().summary).toEqual({ open: 0, dismissed: 1, applied: 2 });

    // Undo both corrections, most recent first.
    expectOk(journey.undo());
    expect(journey.snapshot().edits.cuts).toEqual([{ start: 1 + 0.15, end: 3 - 0.15 }]);
    expectOk(journey.undo());
    expect(journey.snapshot()).toMatchObject({ phase: "reviewing", canUndo: false, edits: { cuts: [] } });
    expect(journey.snapshot().summary).toEqual({ open: 2, dismissed: 1, applied: 0 });

    // Rescan: the dismissal persists, a new finding arrives, the revision moves on.
    expectOk(
      journey.rescan(
        [
          finding("g1", "gap", 1, 3),
          finding("r1", "repeated-phrase", 5, 6),
          finding("n1", "noise", 8, 9),
          finding("g2", "long-gap", 10, 14),
        ],
        "r2",
      ),
    );
    const rescanned = journey.snapshot();
    expect(rescanned.scanCount).toBe(2);
    expect(rescanned.revision).toBe("r2");
    expect(rescanned.findings.map((f) => [f.id, f.status])).toEqual([
      ["g1", "open"],
      ["r1", "open"],
      ["n1", "dismissed"],
      ["g2", "open"],
    ]);

    // Correct the new finding and finish.
    previewAndApply(journey, "g2");
    const done = journey.snapshot();
    expect(done.phase).toBe("corrected");
    expect(done.edits.cuts).toEqual([{ start: 10 + 0.15, end: 14 - 0.15 }]);
    expect(done.summary).toEqual({ open: 2, dismissed: 1, applied: 1 });
    expect(done.canUndo).toBe(true);
  });
});
