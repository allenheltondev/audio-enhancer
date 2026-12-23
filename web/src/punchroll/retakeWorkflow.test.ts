import { describe, expect, it } from "vitest";
import { RetakeWorkflow, type Word } from "./retakeWorkflow";

const w = (text: string, start: number, end: number): Word => ({ text, start, end });

// The original recording: 10 seconds, words at 0.5-1.0, 1.2-1.6, 1.7-2.0, 3.0-3.5, 3.6-4.0,
// then 6.0-6.5, 6.7-7.0, 8.0-8.5.
const originalWords = [
  w("a", 0.5, 1.0), w("b", 1.2, 1.6), w("c", 1.7, 2.0), w("d", 3.0, 3.5), w("e", 3.6, 4.0),
  w("f", 6.0, 6.5), w("g", 6.7, 7.0), w("h", 8.0, 8.5),
];
const ORIGINAL_DURATION = 10;

function fresh() {
  return new RetakeWorkflow(ORIGINAL_DURATION, originalWords);
}

describe("select", () => {
  it("accepts a range within the recording", () => {
    const wf = fresh();
    expect(wf.select(2, 5)).toEqual({ ok: true });
    expect(wf.snapshot().selection).toEqual({ start: 2, end: 5 });
  });

  it("rejects an empty or reversed range", () => {
    const wf = fresh();
    expect(wf.select(3, 3)).toMatchObject({ ok: false, reason: "invalid-selection" });
    expect(wf.select(5, 2)).toMatchObject({ ok: false, reason: "invalid-selection" });
    expect(wf.snapshot().selection).toBeNull();
  });

  it("rejects a range outside the recording", () => {
    const wf = fresh();
    expect(wf.select(-1, 5)).toMatchObject({ ok: false, reason: "invalid-selection" });
    expect(wf.select(2, 11)).toMatchObject({ ok: false, reason: "invalid-selection" });
    expect(wf.snapshot().selection).toBeNull();
  });

  it("clamps a range that touches the edges", () => {
    const wf = fresh();
    expect(wf.select(0, ORIGINAL_DURATION)).toEqual({ ok: true });
    expect(wf.snapshot().selection).toEqual({ start: 0, end: ORIGINAL_DURATION });
  });
});

describe("addTake", () => {
  it("rejects a take before any selection", () => {
    const wf = fresh();
    expect(wf.addTake({ id: "t1", durationSeconds: 3 })).toMatchObject({ ok: false, reason: "no-selection" });
    expect(wf.snapshot().takes).toEqual([]);
  });

  it("rejects an empty take", () => {
    const wf = fresh();
    wf.select(2, 5);
    expect(wf.addTake({ id: "t1", durationSeconds: 0 })).toMatchObject({ ok: false, reason: "empty-take" });
    expect(wf.addTake({ id: "t1", durationSeconds: -1 })).toMatchObject({ ok: false, reason: "empty-take" });
    expect(wf.snapshot().takes).toEqual([]);
  });

  it("rejects a duplicate take id", () => {
    const wf = fresh();
    wf.select(2, 5);
    expect(wf.addTake({ id: "t1", durationSeconds: 3 })).toEqual({ ok: true });
    expect(wf.addTake({ id: "t1", durationSeconds: 4 })).toMatchObject({ ok: false, reason: "duplicate-take" });
    expect(wf.snapshot().takes).toHaveLength(1);
  });

  it("lets two distinct takes coexist", () => {
    const wf = fresh();
    wf.select(2, 5);
    expect(wf.addTake({ id: "t1", durationSeconds: 3, words: [w("x", 0, 1)] })).toEqual({ ok: true });
    expect(wf.addTake({ id: "t2", durationSeconds: 4, words: [w("y", 0, 1.5)] })).toEqual({ ok: true });
    const { takes } = wf.snapshot();
    expect(takes).toHaveLength(2);
    expect(takes[0]!.id).toBe("t1");
    expect(takes[1]!.id).toBe("t2");
    expect(takes[0]!.words).toEqual([w("x", 0, 1)]);
    expect(takes[1]!.words).toEqual([w("y", 0, 1.5)]);
  });

  it("copies the take's words so later mutation of the input changes nothing", () => {
    const wf = fresh();
    wf.select(2, 5);
    const words = [w("x", 0, 1)];
    wf.addTake({ id: "t1", durationSeconds: 3, words });
    words[0]!.text = "changed";
    expect(wf.snapshot().takes[0]!.words[0]!.text).toBe("x");
  });
});

describe("trimTake", () => {
  it("rejects an unknown take", () => {
    const wf = fresh();
    wf.select(2, 5);
    expect(wf.trimTake("nope", 0, 1)).toMatchObject({ ok: false, reason: "unknown-take" });
  });

  it("rejects an empty or reversed trim", () => {
    const wf = fresh();
    wf.select(2, 5);
    wf.addTake({ id: "t1", durationSeconds: 3 });
    expect(wf.trimTake("t1", 1, 1)).toMatchObject({ ok: false, reason: "invalid-trim" });
    expect(wf.trimTake("t1", 2, 1)).toMatchObject({ ok: false, reason: "invalid-trim" });
  });

  it("rejects a trim outside the take", () => {
    const wf = fresh();
    wf.select(2, 5);
    wf.addTake({ id: "t1", durationSeconds: 3 });
    expect(wf.trimTake("t1", -1, 2)).toMatchObject({ ok: false, reason: "invalid-trim" });
    expect(wf.trimTake("t1", 0, 4)).toMatchObject({ ok: false, reason: "invalid-trim" });
  });

  it("changes the kept duration", () => {
    const wf = fresh();
    wf.select(2, 5);
    wf.addTake({ id: "t1", durationSeconds: 3 });
    expect(wf.compare("t1")!.takeDurationSeconds).toBe(3);
    expect(wf.trimTake("t1", 0.5, 2.5)).toEqual({ ok: true });
    expect(wf.compare("t1")!.takeDurationSeconds).toBe(2);
    expect(wf.snapshot().takes[0]!.trim).toEqual({ start: 0.5, end: 2.5 });
  });
});

describe("compare", () => {
  it("returns null for an unknown take", () => {
    const wf = fresh();
    wf.select(2, 5);
    expect(wf.compare("nope")).toBeNull();
  });

  it("compares the selection's duration against the take's kept duration", () => {
    const wf = fresh();
    wf.select(2, 5); // 3 seconds
    wf.addTake({ id: "t1", durationSeconds: 4 });
    expect(wf.compare("t1")).toEqual({ originalDurationSeconds: 3, takeDurationSeconds: 4, deltaSeconds: 1 });
  });

  it("uses the trimmed duration when the take is trimmed", () => {
    const wf = fresh();
    wf.select(2, 5); // 3 seconds
    wf.addTake({ id: "t1", durationSeconds: 4 });
    wf.trimTake("t1", 0.5, 2.5); // keeps 2 seconds
    expect(wf.compare("t1")).toEqual({ originalDurationSeconds: 3, takeDurationSeconds: 2, deltaSeconds: -1 });
  });
});

describe("commit and revert", () => {
  it("rejects committing an unknown take", () => {
    const wf = fresh();
    wf.select(2, 5);
    expect(wf.commit("nope")).toMatchObject({ ok: false, reason: "unknown-take" });
  });

  it("rejects reverting with nothing committed", () => {
    const wf = fresh();
    expect(wf.revert()).toMatchObject({ ok: false, reason: "nothing-committed" });
  });

  it("shifts the output duration by (kept trim - selection)", () => {
    const wf = fresh();
    wf.select(2, 5); // selection is 3 seconds
    wf.addTake({ id: "t1", durationSeconds: 4 });
    expect(wf.commit("t1")).toEqual({ ok: true });
    // delta = 4 - 3 = +1
    expect(wf.snapshot().outputDurationSeconds).toBe(ORIGINAL_DURATION + 1);
  });

  it("uses the trimmed duration for the shift", () => {
    const wf = fresh();
    wf.select(2, 5); // 3 seconds
    wf.addTake({ id: "t1", durationSeconds: 4 });
    wf.trimTake("t1", 0.5, 2.5); // keeps 2 seconds
    wf.commit("t1");
    // delta = 2 - 3 = -1
    expect(wf.snapshot().outputDurationSeconds).toBe(ORIGINAL_DURATION - 1);
  });

  it("recomputes when the committed take is switched", () => {
    const wf = fresh();
    wf.select(2, 5); // 3 seconds
    wf.addTake({ id: "t1", durationSeconds: 4 });
    wf.addTake({ id: "t2", durationSeconds: 2 });
    wf.commit("t1");
    expect(wf.snapshot().outputDurationSeconds).toBe(ORIGINAL_DURATION + 1);
    expect(wf.commit("t2")).toEqual({ ok: true });
    // delta = 2 - 3 = -1, recomputed from the original
    expect(wf.snapshot().outputDurationSeconds).toBe(ORIGINAL_DURATION - 1);
    expect(wf.snapshot().committedTakeId).toBe("t2");
  });

  it("restores the original duration and words exactly on revert", () => {
    const wf = fresh();
    wf.select(2, 5);
    wf.addTake({ id: "t1", durationSeconds: 4, words: [w("x", 0, 1)] });
    wf.commit("t1");
    expect(wf.revert()).toEqual({ ok: true });
    const snap = wf.snapshot();
    expect(snap.outputDurationSeconds).toBe(ORIGINAL_DURATION);
    expect(snap.captionWords).toEqual(originalWords);
    expect(snap.committedTakeId).toBeNull();
  });
});

describe("caption words", () => {
  it("are the original words when nothing is committed", () => {
    const wf = fresh();
    wf.select(2, 5);
    wf.addTake({ id: "t1", durationSeconds: 3, words: [w("x", 0, 1)] });
    expect(wf.snapshot().captionWords).toEqual(originalWords);
  });

  it("replaces the selection's words with the take's words, offset later words", () => {
    const wf = fresh();
    // Selection [2, 5) covers original words d (3.0-3.5) and e (3.6-4.0).
    // Words a (0.5-1.0), b (1.2-1.6) and c (1.7-2.0) end at or before 2, so they stay.
    // Words f (6.0-6.5), g (6.7-7.0), h (8.0-8.5) start at or after 5, so they shift.
    wf.select(2, 5); // 3 seconds
    wf.addTake({ id: "t1", durationSeconds: 4, words: [w("x", 0, 1), w("y", 1.5, 2.5)] });
    wf.commit("t1");
    // delta = 4 - 3 = +1
    const words = wf.snapshot().captionWords;
    // Before: a, b, c unchanged (c ends exactly at the selection start)
    expect(words[0]).toEqual(w("a", 0.5, 1.0));
    expect(words[1]).toEqual(w("b", 1.2, 1.6));
    expect(words[2]).toEqual(w("c", 1.7, 2.0));
    // Take words placed at selection start (2):
    expect(words[3]).toEqual(w("x", 2, 3));
    expect(words[4]).toEqual(w("y", 3.5, 4.5));
    // After: f, g, h shifted by +1
    expect(words[5]).toEqual(w("f", 7.0, 7.5));
    expect(words[6]).toEqual(w("g", 7.7, 8.0));
    expect(words[7]).toEqual(w("h", 9.0, 9.5));
    expect(words).toHaveLength(8);
  });

  it("clips take words to the trim", () => {
    const wf = fresh();
    wf.select(2, 5); // 3 seconds
    wf.addTake({
      id: "t1",
      durationSeconds: 4,
      words: [w("before", 0, 0.5), w("kept", 1, 2), w("after", 3.5, 4)],
    });
    wf.trimTake("t1", 0.5, 3); // keeps [0.5, 3), 2.5 seconds
    wf.commit("t1");
    // delta = 2.5 - 3 = -0.5
    const words = wf.snapshot().captionWords;
    // "before" (0-0.5) is entirely before the trim: dropped.
    // "kept" (1-2) is inside: placed at 2 + (1 - 0.5) = 2.5 to 2 + (2 - 0.5) = 3.5.
    // "after" (3.5-4) is entirely after the trim: dropped.
    const takeWords = words.filter((word) => word.text === "kept");
    expect(takeWords).toEqual([w("kept", 2.5, 3.5)]);
    expect(words.some((word) => word.text === "before")).toBe(false);
    expect(words.some((word) => word.text === "after")).toBe(false);
  });

  it("clips take words that partially overlap the trim edges", () => {
    const wf = fresh();
    wf.select(2, 5);
    wf.addTake({ id: "t1", durationSeconds: 4, words: [w("edge", 0.25, 1)] });
    wf.trimTake("t1", 0.5, 3);
    wf.commit("t1");
    // "edge" (0.25-1) partially overlaps trim start 0.5: clipped to [0.5, 1].
    // Placed at 2 + (0.5 - 0.5) = 2 to 2 + (1 - 0.5) = 2.5.
    const edge = wf.snapshot().captionWords.find((word) => word.text === "edge");
    expect(edge).toEqual(w("edge", 2, 2.5));
  });

  it("drops original words that overlap the selection", () => {
    const wf = fresh();
    // Selection [1.5, 3.5) partially overlaps b (1.2-1.6) and d (3.0-3.5).
    wf.select(1.5, 3.5); // 2 seconds
    wf.addTake({ id: "t1", durationSeconds: 2, words: [w("x", 0, 1)] });
    wf.commit("t1");
    const texts = wf.snapshot().captionWords.map((word) => word.text);
    expect(texts).not.toContain("b"); // 1.2-1.6 overlaps selection start 1.5
    expect(texts).not.toContain("c"); // 1.7-2.0 is inside
    expect(texts).not.toContain("d"); // 3.0-3.5 overlaps selection end 3.5
    expect(texts).toContain("a"); // 0.5-1.0 is before
    expect(texts).toContain("e"); // 3.6-4.0 is after
  });
});

describe("exportPlan", () => {
  it("is the original recording when uncommitted", () => {
    const wf = fresh();
    wf.select(2, 5);
    wf.addTake({ id: "t1", durationSeconds: 4, words: [w("x", 0, 1)] });
    const plan = wf.exportPlan("wav");
    expect(plan.format).toBe("wav");
    expect(plan.durationSeconds).toBe(ORIGINAL_DURATION);
    expect(plan.captionWords).toEqual(originalWords);
  });

  it("reflects the committed take", () => {
    const wf = fresh();
    wf.select(2, 5); // 3 seconds
    wf.addTake({ id: "t1", durationSeconds: 4, words: [w("x", 0, 1)] });
    wf.commit("t1");
    const plan = wf.exportPlan("mp3");
    expect(plan.format).toBe("mp3");
    expect(plan.durationSeconds).toBe(ORIGINAL_DURATION + 1);
    expect(plan.captionWords.some((word) => word.text === "x")).toBe(true);
  });
});

describe("permissionDenied", () => {
  it("sets a problem without losing takes or the commit", () => {
    const wf = fresh();
    wf.select(2, 5);
    wf.addTake({ id: "t1", durationSeconds: 4, words: [w("x", 0, 1)] });
    wf.commit("t1");
    expect(wf.permissionDenied("Microphone blocked")).toEqual({ ok: true });
    const snap = wf.snapshot();
    expect(snap.problem).toEqual({ kind: "permission-denied", message: "Microphone blocked" });
    expect(snap.takes).toHaveLength(1);
    expect(snap.committedTakeId).toBe("t1");
    expect(snap.outputDurationSeconds).toBe(ORIGINAL_DURATION + 1);
  });

  it("uses a default message when none is given", () => {
    const wf = fresh();
    wf.permissionDenied();
    expect(wf.snapshot().problem?.kind).toBe("permission-denied");
    expect(wf.snapshot().problem?.message).toBeTruthy();
  });

  it("is cleared by a later successful addTake", () => {
    const wf = fresh();
    wf.select(2, 5);
    wf.permissionDenied();
    expect(wf.snapshot().problem).not.toBeNull();
    expect(wf.addTake({ id: "t1", durationSeconds: 3 })).toEqual({ ok: true });
    expect(wf.snapshot().problem).toBeNull();
  });

  it("is not cleared by a failed addTake", () => {
    const wf = fresh();
    wf.select(2, 5);
    wf.addTake({ id: "t1", durationSeconds: 3 });
    wf.permissionDenied();
    expect(wf.addTake({ id: "t1", durationSeconds: 3 })).toMatchObject({ ok: false });
    expect(wf.snapshot().problem).not.toBeNull();
  });
});

describe("snapshot", () => {
  it("returns copies: mutating the snapshot changes nothing", () => {
    const wf = fresh();
    wf.select(2, 5);
    wf.addTake({ id: "t1", durationSeconds: 3, words: [w("x", 0, 1)] });
    wf.trimTake("t1", 0, 2);
    const snap = wf.snapshot();
    snap.selection!.start = 99;
    snap.takes[0]!.words[0]!.text = "changed";
    snap.takes[0]!.trim!.start = 99;
    snap.captionWords[0]!.text = "changed";
    const fresh2 = wf.snapshot();
    expect(fresh2.selection).toEqual({ start: 2, end: 5 });
    expect(fresh2.takes[0]!.words[0]!.text).toBe("x");
    expect(fresh2.takes[0]!.trim).toEqual({ start: 0, end: 2 });
  });
});

describe("serialize and restore", () => {
  it("round-trips selection, takes, trims and commit", () => {
    const wf = fresh();
    wf.select(2, 5);
    wf.addTake({ id: "t1", durationSeconds: 4, words: [w("x", 0, 1), w("y", 1.5, 2.5)] });
    wf.addTake({ id: "t2", durationSeconds: 2, words: [w("z", 0, 1)] });
    wf.trimTake("t1", 0.5, 3);
    wf.commit("t1");

    const restored = RetakeWorkflow.restore(wf.serialize());
    const a = wf.snapshot();
    const b = restored.snapshot();
    expect(b.durationSeconds).toBe(a.durationSeconds);
    expect(b.selection).toEqual(a.selection);
    expect(b.takes).toEqual(a.takes);
    expect(b.committedTakeId).toBe(a.committedTakeId);
    expect(b.outputDurationSeconds).toBe(a.outputDurationSeconds);
    expect(b.captionWords).toEqual(a.captionWords);
  });

  it("round-trips a permission denial", () => {
    const wf = fresh();
    wf.select(2, 5);
    wf.permissionDenied("Blocked");
    const restored = RetakeWorkflow.restore(wf.serialize());
    expect(restored.snapshot().problem).toEqual({ kind: "permission-denied", message: "Blocked" });
  });

  it("round-trips an empty workflow", () => {
    const wf = fresh();
    const restored = RetakeWorkflow.restore(wf.serialize());
    expect(restored.snapshot().selection).toBeNull();
    expect(restored.snapshot().takes).toEqual([]);
    expect(restored.snapshot().committedTakeId).toBeNull();
    expect(restored.snapshot().outputDurationSeconds).toBe(ORIGINAL_DURATION);
    expect(restored.snapshot().captionWords).toEqual(originalWords);
  });

  it("restored workflow keeps working: revert after restore", () => {
    const wf = fresh();
    wf.select(2, 5);
    wf.addTake({ id: "t1", durationSeconds: 4 });
    wf.commit("t1");
    const restored = RetakeWorkflow.restore(wf.serialize());
    expect(restored.revert()).toEqual({ ok: true });
    expect(restored.snapshot().outputDurationSeconds).toBe(ORIGINAL_DURATION);
  });
});

describe("the complete retake journey", () => {
  it("records two takes, trims, compares, commits, reloads, exports and reverts", () => {
    // Record: select the stretch to retake.
    const wf = fresh();
    expect(wf.select(2, 5)).toEqual({ ok: true });

    // Two distinct takes coexist.
    expect(wf.addTake({ id: "take-1", durationSeconds: 4, words: [w("hello", 0, 0.8), w("world", 1, 1.8)] })).toEqual({ ok: true });
    expect(wf.addTake({ id: "take-2", durationSeconds: 3.5, words: [w("hello", 0, 0.7), w("there", 0.9, 1.6)] })).toEqual({ ok: true });
    expect(wf.snapshot().takes).toHaveLength(2);

    // Trim the first take.
    expect(wf.trimTake("take-1", 0.2, 3.5)).toEqual({ ok: true });

    // Compare both against the selection (3 seconds).
    const cmp1 = wf.compare("take-1")!;
    expect(cmp1.originalDurationSeconds).toBe(3);
    expect(cmp1.takeDurationSeconds).toBeCloseTo(3.3);
    expect(cmp1.deltaSeconds).toBeCloseTo(0.3);
    const cmp2 = wf.compare("take-2")!;
    expect(cmp2.originalDurationSeconds).toBe(3);
    expect(cmp2.takeDurationSeconds).toBeCloseTo(3.5);
    expect(cmp2.deltaSeconds).toBeCloseTo(0.5);

    // Commit the first take.
    expect(wf.commit("take-1")).toEqual({ ok: true });
    expect(wf.snapshot().outputDurationSeconds).toBeCloseTo(ORIGINAL_DURATION + 0.3);

    // Reload: serialize and restore.
    const restored = RetakeWorkflow.restore(wf.serialize());
    expect(restored.snapshot().committedTakeId).toBe("take-1");
    expect(restored.snapshot().outputDurationSeconds).toBeCloseTo(ORIGINAL_DURATION + 0.3);

    // Export reflects the commit.
    const plan = restored.exportPlan("wav");
    expect(plan.durationSeconds).toBeCloseTo(ORIGINAL_DURATION + 0.3);
    expect(plan.captionWords.some((word) => word.text === "hello")).toBe(true);

    // Switch the committed take: recomputes from the original.
    expect(restored.commit("take-2")).toEqual({ ok: true });
    expect(restored.snapshot().outputDurationSeconds).toBeCloseTo(ORIGINAL_DURATION + 0.5);

    // Revert restores the original exactly.
    expect(restored.revert()).toEqual({ ok: true });
    expect(restored.snapshot().outputDurationSeconds).toBe(ORIGINAL_DURATION);
    expect(restored.snapshot().captionWords).toEqual(originalWords);
  });

  it("survives a permission denial mid-journey", () => {
    const wf = fresh();
    wf.select(2, 5);
    wf.addTake({ id: "take-1", durationSeconds: 4 });
    wf.commit("take-1");

    // The microphone gets blocked.
    wf.permissionDenied("The browser is blocking the microphone.");
    expect(wf.snapshot().problem?.kind).toBe("permission-denied");
    // The take and commit survive.
    expect(wf.snapshot().takes).toHaveLength(1);
    expect(wf.snapshot().committedTakeId).toBe("take-1");

    // A later successful take clears the problem.
    wf.addTake({ id: "take-2", durationSeconds: 3 });
    expect(wf.snapshot().problem).toBeNull();
    expect(wf.snapshot().takes).toHaveLength(2);
  });
});
