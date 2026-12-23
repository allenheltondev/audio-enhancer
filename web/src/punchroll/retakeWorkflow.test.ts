import { describe, expect, it } from "vitest";
import { RetakeWorkflow } from "./retakeWorkflow";
import type { MutationResult, PunchWord } from "./retakeWorkflow";

// All times are dyadic rationals, so every expected value below is exact in floating point
// and was calculated by hand, independently of the implementation.

const ORIGINAL_WORDS: PunchWord[] = [
  { text: "Welcome", start: 0, end: 0.75 },
  { text: "to", start: 1, end: 1.25 },
  { text: "the", start: 1.5, end: 1.75 },
  { text: "show", start: 2, end: 2.5 }, // ends exactly at the selection start
  { text: "today", start: 3, end: 3.5 }, // inside the selection
  { text: "everyone", start: 3.75, end: 4.25 }, // inside the selection
  { text: "and", start: 4.5, end: 4.75 }, // starts exactly at the selection end
  { text: "lets", start: 5, end: 5.5 },
  { text: "begin", start: 5.75, end: 6.25 },
];

const TAKE_A = {
  id: "take-a",
  durationSeconds: 2.5,
  words: [
    { text: "today", start: 0.25, end: 0.75 },
    { text: "everyone", start: 1, end: 1.5 },
    { text: "again", start: 1.75, end: 2.25 },
  ],
};

const TAKE_B = {
  id: "take-b",
  durationSeconds: 2.25,
  words: [
    { text: "today", start: 0, end: 0.5 },
    { text: "all", start: 0.75, end: 1 },
    { text: "everyone", start: 1.25, end: 2 },
  ],
};

// Selection [2.5, 4.5) is 2 s. Take A trimmed to [0.5, 2) keeps 1.5 s, so committing it
// shifts the output by 1.5 - 2 = -0.5 s: 12 s becomes 11.5 s and later words move up 0.5 s.
// Take words are clipped to [0.5, 2) and placed at 2.5; the original "today" and "everyone"
// inside the selection are replaced.
const COMMITTED_A_WORDS: PunchWord[] = [
  { text: "Welcome", start: 0, end: 0.75 },
  { text: "to", start: 1, end: 1.25 },
  { text: "the", start: 1.5, end: 1.75 },
  { text: "show", start: 2, end: 2.5 },
  { text: "today", start: 2.5, end: 2.75 }, // clipped from [0.25, 0.75] to [0.5, 0.75]
  { text: "everyone", start: 3, end: 3.5 },
  { text: "again", start: 3.75, end: 4 }, // clipped from [1.75, 2.25] to [1.75, 2]
  { text: "and", start: 4, end: 4.25 },
  { text: "lets", start: 4.5, end: 5 },
  { text: "begin", start: 5.25, end: 5.75 },
];

// Take B untrimmed keeps 2.25 s, so the output shifts by +0.25 s: 12.25 s in total.
const COMMITTED_B_WORDS: PunchWord[] = [
  { text: "Welcome", start: 0, end: 0.75 },
  { text: "to", start: 1, end: 1.25 },
  { text: "the", start: 1.5, end: 1.75 },
  { text: "show", start: 2, end: 2.5 },
  { text: "today", start: 2.5, end: 3 },
  { text: "all", start: 3.25, end: 3.5 },
  { text: "everyone", start: 3.75, end: 4.5 },
  { text: "and", start: 4.75, end: 5 },
  { text: "lets", start: 5.25, end: 5.75 },
  { text: "begin", start: 6, end: 6.5 },
];

function fresh(): RetakeWorkflow {
  return new RetakeWorkflow(12, ORIGINAL_WORDS);
}

function selected(): RetakeWorkflow {
  const workflow = fresh();
  workflow.select(2.5, 4.5);
  return workflow;
}

function withTakes(): RetakeWorkflow {
  const workflow = selected();
  workflow.addTake(TAKE_A);
  workflow.addTake(TAKE_B);
  return workflow;
}

function expectFailure(result: MutationResult, reason: string) {
  if (result.ok) throw new Error(`expected a failure with reason ${reason}, got ok`);
  expect(result.reason).toBe(reason);
  expect(result.message.length).toBeGreaterThan(0);
}

describe("constructor", () => {
  it("rejects a duration that cannot describe a recording", () => {
    expect(() => new RetakeWorkflow(-1, [])).toThrow();
    expect(() => new RetakeWorkflow(Number.NaN, [])).toThrow();
    expect(() => new RetakeWorkflow(Number.POSITIVE_INFINITY, [])).toThrow();
  });

  it("rejects malformed words", () => {
    expect(() => new RetakeWorkflow(12, [{ text: "x", start: 2, end: 1 }])).toThrow();
    expect(() => new RetakeWorkflow(12, [{ text: "x", start: Number.NaN, end: 1 }])).toThrow();
    expect(() => new RetakeWorkflow(12, "nope" as unknown as PunchWord[])).toThrow();
  });

  it("starts empty: no selection, no takes, original output", () => {
    const snapshot = fresh().snapshot();
    expect(snapshot.durationSeconds).toBe(12);
    expect(snapshot.selection).toBeNull();
    expect(snapshot.takes).toEqual([]);
    expect(snapshot.committedTakeId).toBeNull();
    expect(snapshot.problem).toBeNull();
    expect(snapshot.outputDurationSeconds).toBe(12);
    expect(snapshot.captionWords).toEqual(ORIGINAL_WORDS);
    expect(new RetakeWorkflow(12).snapshot().captionWords).toEqual([]);
  });
});

describe("select", () => {
  it("selects a range inside the recording", () => {
    const workflow = fresh();
    expect(workflow.select(2.5, 4.5)).toEqual({ ok: true });
    expect(workflow.snapshot().selection).toEqual({ start: 2.5, end: 4.5 });
    expect(workflow.select(0, 12)).toEqual({ ok: true });
    expect(workflow.snapshot().selection).toEqual({ start: 0, end: 12 });
  });

  it("refuses an invalid selection without changing state", () => {
    const workflow = fresh();
    const invalid: [number, number][] = [
      [-0.5, 1],
      [0, 12.5],
      [3, 3],
      [4, 2],
      [Number.NaN, 1],
      [0, Number.POSITIVE_INFINITY],
    ];
    for (const [start, end] of invalid) {
      expectFailure(workflow.select(start, end), "invalid-selection");
    }
    expect(workflow.snapshot().selection).toBeNull();
  });
});

describe("addTake", () => {
  it("refuses a take before a selection", () => {
    expectFailure(fresh().addTake(TAKE_A), "no-selection");
  });

  it("refuses an empty take", () => {
    const workflow = selected();
    expectFailure(workflow.addTake({ id: "t", durationSeconds: 0 }), "empty-take");
    expectFailure(workflow.addTake({ id: "t", durationSeconds: -1 }), "empty-take");
    expect(workflow.snapshot().takes).toEqual([]);
  });

  it("refuses a duplicate take id", () => {
    const workflow = selected();
    expect(workflow.addTake(TAKE_A)).toEqual({ ok: true });
    expectFailure(workflow.addTake(TAKE_A), "duplicate-take");
    expect(workflow.snapshot().takes).toHaveLength(1);
  });

  it("refuses a take with no id or malformed words", () => {
    const workflow = selected();
    expectFailure(workflow.addTake({ id: "", durationSeconds: 1 }), "invalid-take");
    expectFailure(
      workflow.addTake({ id: "t", durationSeconds: 1, words: [{ text: "x", start: 1, end: 0 }] }),
      "invalid-take",
    );
  });

  it("lets two distinct takes coexist", () => {
    const workflow = withTakes();
    expect(workflow.snapshot().takes).toEqual([
      { id: "take-a", durationSeconds: 2.5, words: TAKE_A.words, trim: null },
      { id: "take-b", durationSeconds: 2.25, words: TAKE_B.words, trim: null },
    ]);
  });
});

describe("trimTake", () => {
  it("refuses an unknown take", () => {
    expectFailure(withTakes().trimTake("nope", 0, 1), "unknown-take");
  });

  it("refuses a trim outside the take", () => {
    const workflow = withTakes();
    const invalid: [number, number][] = [
      [-0.5, 1],
      [0, 3], // take-a is 2.5 s long
      [1, 1],
      [2, 1],
      [Number.NaN, 1],
    ];
    for (const [start, end] of invalid) {
      expectFailure(workflow.trimTake("take-a", start, end), "invalid-trim");
    }
    expect(workflow.snapshot().takes[0]!.trim).toBeNull();
  });

  it("changes the kept duration", () => {
    const workflow = withTakes();
    expect(workflow.trimTake("take-a", 0.5, 2)).toEqual({ ok: true });
    expect(workflow.snapshot().takes[0]!.trim).toEqual({ start: 0.5, end: 2 });
    expect(workflow.compare("take-a")).toEqual({
      originalDurationSeconds: 2,
      takeDurationSeconds: 1.5,
      deltaSeconds: -0.5,
    });
  });
});

describe("compare", () => {
  it("returns null for an unknown take", () => {
    expect(withTakes().compare("nope")).toBeNull();
  });

  it("compares each take's kept length against the selection", () => {
    const workflow = withTakes();
    expect(workflow.compare("take-a")).toEqual({
      originalDurationSeconds: 2,
      takeDurationSeconds: 2.5,
      deltaSeconds: 0.5,
    });
    expect(workflow.compare("take-b")).toEqual({
      originalDurationSeconds: 2,
      takeDurationSeconds: 2.25,
      deltaSeconds: 0.25,
    });
  });
});

describe("commit", () => {
  it("refuses an unknown take", () => {
    expectFailure(withTakes().commit("nope"), "unknown-take");
  });

  it("shifts the output duration and caption words by kept minus selection", () => {
    const workflow = withTakes();
    workflow.trimTake("take-a", 0.5, 2);
    expect(workflow.commit("take-a")).toEqual({ ok: true });
    const snapshot = workflow.snapshot();
    expect(snapshot.committedTakeId).toBe("take-a");
    expect(snapshot.outputDurationSeconds).toBe(11.5); // 12 + (1.5 - 2)
    expect(snapshot.captionWords).toEqual(COMMITTED_A_WORDS);
    // Both takes still coexist after the commit.
    expect(snapshot.takes.map((t) => t.id)).toEqual(["take-a", "take-b"]);
  });

  it("recomputes when the committed take switches", () => {
    const workflow = withTakes();
    workflow.trimTake("take-a", 0.5, 2);
    workflow.commit("take-a");
    expect(workflow.commit("take-b")).toEqual({ ok: true });
    const snapshot = workflow.snapshot();
    expect(snapshot.committedTakeId).toBe("take-b");
    expect(snapshot.outputDurationSeconds).toBe(12.25); // 12 + (2.25 - 2)
    expect(snapshot.captionWords).toEqual(COMMITTED_B_WORDS);
  });

  it("recomputes when the committed take is re-trimmed", () => {
    const workflow = withTakes();
    workflow.trimTake("take-a", 0.5, 2);
    workflow.commit("take-a");
    expect(workflow.snapshot().outputDurationSeconds).toBe(11.5);
    // Widening the trim to the whole take keeps 2.5 s: 12 + (2.5 - 2) = 12.5.
    expect(workflow.trimTake("take-a", 0, 2.5)).toEqual({ ok: true });
    const snapshot = workflow.snapshot();
    expect(snapshot.outputDurationSeconds).toBe(12.5);
    expect(snapshot.captionWords).toEqual([
      { text: "Welcome", start: 0, end: 0.75 },
      { text: "to", start: 1, end: 1.25 },
      { text: "the", start: 1.5, end: 1.75 },
      { text: "show", start: 2, end: 2.5 },
      { text: "today", start: 2.75, end: 3.25 },
      { text: "everyone", start: 3.5, end: 4 },
      { text: "again", start: 4.25, end: 4.75 },
      { text: "and", start: 5, end: 5.25 },
      { text: "lets", start: 5.5, end: 6 },
      { text: "begin", start: 6.25, end: 6.75 },
    ]);
  });
});

describe("revert", () => {
  it("refuses when nothing is committed", () => {
    expectFailure(fresh().revert(), "nothing-committed");
    expectFailure(withTakes().revert(), "nothing-committed");
  });

  it("restores the original duration and words exactly, keeping takes and selection", () => {
    const workflow = withTakes();
    workflow.trimTake("take-a", 0.5, 2);
    workflow.commit("take-a");
    expect(workflow.revert()).toEqual({ ok: true });
    const snapshot = workflow.snapshot();
    expect(snapshot.committedTakeId).toBeNull();
    expect(snapshot.outputDurationSeconds).toBe(12);
    expect(snapshot.captionWords).toEqual(ORIGINAL_WORDS);
    expect(snapshot.takes).toHaveLength(2);
    expect(snapshot.takes[0]!.trim).toEqual({ start: 0.5, end: 2 });
    expect(snapshot.selection).toEqual({ start: 2.5, end: 4.5 });
    expectFailure(workflow.revert(), "nothing-committed");
    // A take can be committed again after a revert.
    expect(workflow.commit("take-b")).toEqual({ ok: true });
    expect(workflow.snapshot().outputDurationSeconds).toBe(12.25);
  });
});

describe("exportPlan", () => {
  it("is the original while nothing is committed", () => {
    expect(fresh().exportPlan("wav")).toEqual({ format: "wav", durationSeconds: 12, captionWords: ORIGINAL_WORDS });
    // Even with a selection and takes recorded, an uncommitted export is the original.
    expect(withTakes().exportPlan("mp3")).toEqual({ format: "mp3", durationSeconds: 12, captionWords: ORIGINAL_WORDS });
  });

  it("plans the committed output in either format", () => {
    const workflow = withTakes();
    workflow.trimTake("take-a", 0.5, 2);
    workflow.commit("take-a");
    expect(workflow.exportPlan("wav")).toEqual({ format: "wav", durationSeconds: 11.5, captionWords: COMMITTED_A_WORDS });
    expect(workflow.exportPlan("mp3")).toEqual({ format: "mp3", durationSeconds: 11.5, captionWords: COMMITTED_A_WORDS });
  });
});

describe("serialize and restore", () => {
  it("round-trips selection, takes, trims, commit and problem", () => {
    const workflow = withTakes();
    workflow.trimTake("take-a", 0.5, 2);
    workflow.commit("take-b");
    workflow.permissionDenied("Mic blocked.");
    const restored = RetakeWorkflow.restore(workflow.serialize());
    expect(restored.snapshot()).toEqual(workflow.snapshot());
    expect(restored.exportPlan("wav")).toEqual(workflow.exportPlan("wav"));
    expect(restored.serialize()).toBe(workflow.serialize());
  });

  it("round-trips an uncommitted workflow too", () => {
    const workflow = selected();
    expect(RetakeWorkflow.restore(workflow.serialize()).snapshot()).toEqual(workflow.snapshot());
  });

  it("throws on JSON that serialize() would never produce", () => {
    expect(() => RetakeWorkflow.restore("not json")).toThrow();
    expect(() => RetakeWorkflow.restore("[]")).toThrow();
    const valid = JSON.parse(withTakes().serialize()) as Record<string, unknown>;
    expect(() => RetakeWorkflow.restore(JSON.stringify({ ...valid, version: 2 }))).toThrow();
    // A commit pointing at a take that does not exist.
    expect(() => RetakeWorkflow.restore(JSON.stringify({ ...valid, committedTakeId: "ghost" }))).toThrow();
    // Takes without a selection.
    expect(() =>
      RetakeWorkflow.restore(JSON.stringify({ ...valid, selection: null })),
    ).toThrow();
  });
});

describe("permission denial", () => {
  it("sets the problem with a default or a given message", () => {
    const workflow = fresh();
    expect(workflow.permissionDenied()).toEqual({ ok: true });
    expect(workflow.snapshot().problem).toEqual({
      kind: "permission-denied",
      message: "Microphone permission was denied.",
    });
    expect(workflow.permissionDenied("Allow the microphone and retry.")).toEqual({ ok: true });
    expect(workflow.snapshot().problem).toEqual({
      kind: "permission-denied",
      message: "Allow the microphone and retry.",
    });
  });

  it("loses no takes or commit", () => {
    const workflow = withTakes();
    workflow.commit("take-b");
    const before = workflow.snapshot();
    workflow.permissionDenied("No mic.");
    const after = workflow.snapshot();
    expect(after.problem).toEqual({ kind: "permission-denied", message: "No mic." });
    expect(after.takes).toEqual(before.takes);
    expect(after.committedTakeId).toBe("take-b");
    expect(after.selection).toEqual(before.selection);
    expect(after.outputDurationSeconds).toBe(before.outputDurationSeconds);
    expect(after.captionWords).toEqual(before.captionWords);
  });

  it("is cleared by a later successful addTake, and only by one", () => {
    const workflow = withTakes();
    workflow.permissionDenied("No mic.");
    expectFailure(workflow.addTake({ id: "take-a", durationSeconds: 1 }), "duplicate-take");
    expect(workflow.snapshot().problem).not.toBeNull();
    expectFailure(workflow.addTake({ id: "take-c", durationSeconds: 0 }), "empty-take");
    expect(workflow.snapshot().problem).not.toBeNull();
    expect(workflow.addTake({ id: "take-c", durationSeconds: 1 })).toEqual({ ok: true });
    expect(workflow.snapshot().problem).toBeNull();
    expect(workflow.snapshot().takes).toHaveLength(3);
  });
});

describe("copies", () => {
  it("keeps state safe from mutating its inputs", () => {
    const words = [{ text: "hi", start: 0, end: 1 }];
    const workflow = new RetakeWorkflow(5, words);
    words[0]!.text = "changed";
    const take = { id: "t", durationSeconds: 1, words: [{ text: "yo", start: 0, end: 0.5 }] };
    workflow.select(0, 1);
    workflow.addTake(take);
    take.words[0]!.text = "changed";
    const snapshot = workflow.snapshot();
    expect(snapshot.captionWords).toEqual([{ text: "hi", start: 0, end: 1 }]);
    expect(snapshot.takes[0]!.words).toEqual([{ text: "yo", start: 0, end: 0.5 }]);
  });

  it("returns snapshots and plans that are copies", () => {
    const workflow = withTakes();
    workflow.trimTake("take-a", 0.5, 2);
    workflow.commit("take-a");
    workflow.permissionDenied("No mic.");
    const before = workflow.snapshot();
    const beforePlan = workflow.exportPlan("wav");

    const snapshot = workflow.snapshot();
    snapshot.selection!.start = 0;
    snapshot.takes[0]!.words[0]!.text = "MUTATED";
    snapshot.takes[0]!.trim!.start = 0;
    snapshot.takes.push({ id: "fake", durationSeconds: 1, words: [], trim: null });
    snapshot.captionWords.length = 0;
    snapshot.problem!.message = "changed";
    expect(workflow.snapshot()).toEqual(before);

    const plan = workflow.exportPlan("wav");
    plan.captionWords.length = 0;
    expect(workflow.exportPlan("wav")).toEqual(beforePlan);
  });
});

describe("the complete retake journey", () => {
  it("records two takes, trims, compares, commits, reloads, exports and reverts", () => {
    const workflow = fresh();
    expectFailure(workflow.addTake(TAKE_A), "no-selection");

    expect(workflow.select(2.5, 4.5)).toEqual({ ok: true });
    expect(workflow.addTake(TAKE_A)).toEqual({ ok: true });
    expect(workflow.addTake(TAKE_B)).toEqual({ ok: true });
    expect(workflow.snapshot().takes.map((t) => t.id)).toEqual(["take-a", "take-b"]);

    expect(workflow.trimTake("take-a", 0.5, 2)).toEqual({ ok: true });
    expect(workflow.compare("take-a")).toEqual({
      originalDurationSeconds: 2,
      takeDurationSeconds: 1.5,
      deltaSeconds: -0.5,
    });
    expect(workflow.compare("take-b")).toEqual({
      originalDurationSeconds: 2,
      takeDurationSeconds: 2.25,
      deltaSeconds: 0.25,
    });

    expect(workflow.commit("take-a")).toEqual({ ok: true });
    expect(workflow.snapshot().outputDurationSeconds).toBe(11.5);
    expect(workflow.snapshot().captionWords).toEqual(COMMITTED_A_WORDS);

    // Reload: the serialized state restores everything, including the derived output.
    const reloaded = RetakeWorkflow.restore(workflow.serialize());
    expect(reloaded.snapshot()).toEqual(workflow.snapshot());

    // Export renders the committed plan, checked against hand-calculated times.
    expect(reloaded.exportPlan("wav")).toEqual({
      format: "wav",
      durationSeconds: 11.5,
      captionWords: COMMITTED_A_WORDS,
    });

    expect(reloaded.commit("take-b")).toEqual({ ok: true });
    expect(reloaded.snapshot().outputDurationSeconds).toBe(12.25);
    expect(reloaded.snapshot().captionWords).toEqual(COMMITTED_B_WORDS);

    expect(reloaded.revert()).toEqual({ ok: true });
    expect(reloaded.snapshot().outputDurationSeconds).toBe(12);
    expect(reloaded.snapshot().captionWords).toEqual(ORIGINAL_WORDS);
  });
});
