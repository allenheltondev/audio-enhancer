import { describe, expect, it } from "vitest";
import { TakeAudition } from "./audition";
import type { AuditionDeps, AuditionInput, Edit } from "./audition";

// The selection is [10, 12] in source time; the takes run longer, shorter and much longer than it.
const input: AuditionInput = {
  selection: { startSeconds: 10, endSeconds: 12 },
  candidates: [
    { id: "take-a", durationSeconds: 2.5 },
    { id: "take-b", durationSeconds: 1.5 },
    { id: "take-c", durationSeconds: 4 },
  ],
  otherEdits: [
    { id: "before", startSeconds: 2, endSeconds: 3 },
    { id: "after", startSeconds: 20, endSeconds: 22 },
  ],
};

/** A deps that records its saves; `failNext` makes the following save reject. */
function harness(overrides: Partial<AuditionInput> = {}) {
  const saved: Edit[] = [];
  let failure: Error | null = null;
  const deps: AuditionDeps = {
    save: async (edit) => {
      saved.push(edit);
      if (failure) { const error = failure; failure = null; throw error; }
    },
  };
  const audition = new TakeAudition(deps, { ...input, ...overrides });
  return { audition, saved, deps, failNext: (error: Error) => { failure = error; } };
}

function deferred() {
  let resolve!: () => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe("selection and mode", () => {
  it("starts on the original, at the selection's start, with no take selected", () => {
    const { audition } = harness();
    expect(audition.selectedCandidateId()).toBeNull();
    expect(audition.snapshot().mode).toBe("original");
    expect(audition.originalTimeSeconds()).toBe(10);
    expect(audition.candidateTimeSeconds()).toBe(0);
  });

  it("selects a known take and throws on an unknown id", () => {
    const { audition } = harness();
    audition.selectCandidate("take-b");
    expect(audition.selectedCandidateId()).toBe("take-b");
    expect(() => audition.selectCandidate("nope")).toThrow(/unknown candidate/i);
  });

  it("switches mode without moving the playhead", () => {
    const { audition } = harness();
    audition.selectCandidate("take-a");
    audition.seek(11.25);
    audition.setMode("candidate");
    expect(audition.snapshot().mode).toBe("candidate");
    expect(audition.originalTimeSeconds()).toBe(11.25);
    expect(audition.toggleMode()).toBe("original");
    expect(audition.originalTimeSeconds()).toBe(11.25);
    expect(audition.toggleMode()).toBe("candidate");
    expect(audition.originalTimeSeconds()).toBe(11.25);
  });

  it("renders the source-time selection on the waveform in both modes", () => {
    const { audition } = harness();
    expect(audition.waveformSelection()).toEqual({ startSeconds: 10, endSeconds: 12 });
    audition.selectCandidate("take-a");
    audition.setMode("candidate");
    expect(audition.waveformSelection()).toEqual({ startSeconds: 10, endSeconds: 12 });
  });
});

describe("time projections at any take length", () => {
  it("maps the playhead into the take, clamped to its length", () => {
    const { audition } = harness();
    audition.selectCandidate("take-a"); // 2.5 s take over a 2 s selection
    audition.seek(10);
    expect(audition.candidateTimeSeconds()).toBe(0);
    audition.seek(11);
    expect(audition.candidateTimeSeconds()).toBe(1);
    audition.seek(12);
    expect(audition.candidateTimeSeconds()).toBe(2);
    audition.seek(13);
    expect(audition.candidateTimeSeconds()).toBe(2.5); // past the selection end, still inside the take
    audition.seek(100);
    expect(audition.candidateTimeSeconds()).toBe(2.5); // clamped to the take's length
    audition.seek(5);
    expect(audition.candidateTimeSeconds()).toBe(0); // before the selection
  });

  it("clamps a shorter take at its own end", () => {
    const { audition } = harness();
    audition.selectCandidate("take-b"); // 1.5 s take over a 2 s selection
    audition.seek(12);
    expect(audition.candidateTimeSeconds()).toBe(1.5);
  });

  it("lets a longer take play past the selection", () => {
    const { audition } = harness();
    audition.selectCandidate("take-c"); // 4 s take over a 2 s selection
    audition.seek(12);
    expect(audition.candidateTimeSeconds()).toBe(2);
    audition.seek(15);
    expect(audition.candidateTimeSeconds()).toBe(4);
  });

  it("keeps seeking in source time, so both sides follow one playhead", () => {
    const { audition } = harness();
    audition.selectCandidate("take-a");
    audition.setMode("candidate");
    audition.seek(11.5);
    expect(audition.originalTimeSeconds()).toBe(11.5);
    expect(audition.candidateTimeSeconds()).toBe(1.5);
    audition.seek(-1);
    expect(audition.originalTimeSeconds()).toBe(0);
    expect(audition.candidateTimeSeconds()).toBe(0);
  });

  it("reads 0 for the candidate time while no take is selected", () => {
    const { audition } = harness();
    audition.seek(11);
    expect(audition.candidateTimeSeconds()).toBe(0);
  });
});

describe("levels", () => {
  it("starts at unity and sets each side independently", () => {
    const { audition } = harness();
    expect(audition.snapshot().levels).toEqual({ originalDb: 0, candidateDb: 0 });
    audition.setLevels({ originalDb: -3 });
    expect(audition.snapshot().levels).toEqual({ originalDb: -3, candidateDb: 0 });
    audition.setLevels({ candidateDb: 2 });
    expect(audition.snapshot().levels).toEqual({ originalDb: -3, candidateDb: 2 });
    audition.setLevels({});
    expect(audition.snapshot().levels).toEqual({ originalDb: -3, candidateDb: 2 });
  });
});

describe("commit", () => {
  it("saves exactly one replace edit, with delta = take length - selection length", async () => {
    const { audition, saved } = harness();
    audition.selectCandidate("take-a");
    const edit = await audition.commit();
    expect(saved).toHaveLength(1);
    expect(saved[0]).toEqual({
      id: expect.any(String),
      type: "replace",
      takeId: "take-a",
      startSeconds: 10,
      endSeconds: 12,
      replacementDurationSeconds: 2.5,
      deltaSeconds: 0.5,
    });
    expect(edit).toEqual(saved[0]);
    expect(audition.snapshot().committed).toBe(true);
    expect(audition.snapshot().status).toBe("committed");
    expect(audition.snapshot().edit).toEqual(edit);
    expect(audition.snapshot().error).toBeNull();
  });

  it("computes a negative delta for a shorter take", async () => {
    const { audition, saved } = harness();
    audition.selectCandidate("take-b");
    await audition.commit();
    expect(saved[0]!.deltaSeconds).toBe(-0.5);
    expect(saved[0]!.replacementDurationSeconds).toBe(1.5);
  });

  it("returns null and saves nothing with no take selected or once committed", async () => {
    const { audition, saved } = harness();
    expect(await audition.commit()).toBeNull();
    expect(saved).toHaveLength(0);
    audition.selectCandidate("take-a");
    await audition.commit();
    expect(await audition.commit()).toBeNull();
    audition.selectCandidate("take-b");
    expect(await audition.commit()).toBeNull();
    expect(saved).toHaveLength(1);
  });

  it("cannot double-commit while a save is pending", async () => {
    const gate = deferred();
    const saved: Edit[] = [];
    const deps: AuditionDeps = { save: (edit) => { saved.push(edit); return gate.promise; } };
    const audition = new TakeAudition(deps, input);
    audition.selectCandidate("take-a");
    const first = audition.commit();
    const second = audition.commit();
    expect(saved).toHaveLength(1);
    expect(audition.snapshot().pending).toBe(true);
    expect(audition.snapshot().status).toBe("pending");
    await expect(second).resolves.toBeNull();
    gate.resolve();
    await expect(first).resolves.toMatchObject({ type: "replace", takeId: "take-a" });
    expect(audition.snapshot().committed).toBe(true);
    expect(saved).toHaveLength(1);
  });

  it("surfaces a failed save on the snapshot, stays uncommitted and can retry", async () => {
    const { audition, saved, failNext } = harness();
    audition.selectCandidate("take-a");
    failNext(new Error("network down"));
    expect(await audition.commit()).toBeNull();
    expect(audition.snapshot().error).toBe("network down");
    expect(audition.snapshot().committed).toBe(false);
    expect(audition.snapshot().status).toBe("uncommitted");
    expect(audition.snapshot().edit).toBeNull();
    expect(audition.otherEdits()).toEqual(input.otherEdits); // nothing shifted

    const edit = await audition.commit(); // retry
    expect(edit).not.toBeNull();
    expect(saved).toHaveLength(2);
    expect(saved[1]!.id).toBe(saved[0]!.id); // the same edit, saved again
    expect(audition.snapshot().error).toBeNull();
    expect(audition.snapshot().committed).toBe(true);
  });
});

describe("unrelated edits", () => {
  it("shifts the edits after the selection by delta while committed, and never moves the ones before", async () => {
    const { audition } = harness();
    audition.selectCandidate("take-a"); // delta +0.5
    expect(audition.otherEdits()).toEqual(input.otherEdits);
    await audition.commit();
    expect(audition.otherEdits()).toEqual([
      { id: "before", startSeconds: 2, endSeconds: 3 },
      { id: "after", startSeconds: 20.5, endSeconds: 22.5 },
    ]);
    audition.undo();
    expect(audition.otherEdits()).toEqual(input.otherEdits);
  });

  it("shifts earlier for a shorter take", async () => {
    const { audition } = harness();
    audition.selectCandidate("take-b"); // delta -0.5
    await audition.commit();
    expect(audition.otherEdits()).toEqual([
      { id: "before", startSeconds: 2, endSeconds: 3 },
      { id: "after", startSeconds: 19.5, endSeconds: 21.5 },
    ]);
  });

  it("treats an edit starting at the selection's end as after it, and one ending at its start as before", async () => {
    const { audition } = harness({
      otherEdits: [
        { id: "touching-before", startSeconds: 8, endSeconds: 10 },
        { id: "touching-after", startSeconds: 12, endSeconds: 13 },
      ],
    });
    audition.selectCandidate("take-a");
    await audition.commit();
    expect(audition.otherEdits()).toEqual([
      { id: "touching-before", startSeconds: 8, endSeconds: 10 },
      { id: "touching-after", startSeconds: 12.5, endSeconds: 13.5 },
    ]);
  });
});

describe("undo and redo", () => {
  it("undo restores the original (mode original), redo reapplies", async () => {
    const { audition } = harness();
    audition.selectCandidate("take-a");
    audition.setMode("candidate");
    const edit = await audition.commit();
    expect(audition.undo()).toEqual(edit);
    expect(audition.snapshot().committed).toBe(false);
    expect(audition.snapshot().mode).toBe("original");
    expect(audition.snapshot().canRedo).toBe(true);
    expect(audition.otherEdits()).toEqual(input.otherEdits);
    expect(audition.redo()).toEqual(edit);
    expect(audition.snapshot().committed).toBe(true);
    expect(audition.otherEdits()).toEqual([
      { id: "before", startSeconds: 2, endSeconds: 3 },
      { id: "after", startSeconds: 20.5, endSeconds: 22.5 },
    ]);
  });

  it("is a no-op with nothing to undo or redo", async () => {
    const { audition } = harness();
    expect(audition.undo()).toBeNull();
    expect(audition.redo()).toBeNull();
    expect(audition.restoreOriginal()).toBeNull();
    audition.selectCandidate("take-a");
    await audition.commit();
    audition.undo();
    expect(audition.undo()).toBeNull();
    audition.redo();
    expect(audition.redo()).toBeNull();
  });

  it("clears the redo stack on a new commit", async () => {
    const { audition } = harness();
    audition.selectCandidate("take-a");
    await audition.commit();
    audition.undo();
    expect(audition.snapshot().canRedo).toBe(true);
    await audition.commit();
    expect(audition.snapshot().canRedo).toBe(false);
    expect(audition.redo()).toBeNull();
  });

  it("restores the original with restoreOriginal", async () => {
    const { audition } = harness();
    audition.selectCandidate("take-a");
    audition.setMode("candidate");
    const edit = await audition.commit();
    expect(audition.restoreOriginal()).toEqual(edit);
    expect(audition.snapshot().committed).toBe(false);
    expect(audition.snapshot().mode).toBe("original");
    expect(audition.otherEdits()).toEqual(input.otherEdits);
  });
});

describe("serialize and deserialize", () => {
  it("round-trips the whole state", async () => {
    const { audition, deps } = harness();
    audition.selectCandidate("take-a");
    audition.setMode("candidate");
    audition.seek(11);
    audition.setLevels({ originalDb: -3, candidateDb: 1 });
    const restored = TakeAudition.deserialize(audition.serialize(), deps);
    expect(restored.selectedCandidateId()).toBe("take-a");
    expect(restored.snapshot().mode).toBe("candidate");
    expect(restored.originalTimeSeconds()).toBe(11);
    expect(restored.candidateTimeSeconds()).toBe(1);
    expect(restored.snapshot().levels).toEqual({ originalDb: -3, candidateDb: 1 });
    expect(restored.waveformSelection()).toEqual({ startSeconds: 10, endSeconds: 12 });
    expect(restored.otherEdits()).toEqual(input.otherEdits);
    expect(restored.snapshot().committed).toBe(false);
  });

  it("keeps the committed state across a reload, so the original can be restored", async () => {
    const { audition, deps } = harness();
    audition.selectCandidate("take-a");
    const edit = await audition.commit();
    const restored = TakeAudition.deserialize(audition.serialize(), deps);
    expect(restored.snapshot().committed).toBe(true);
    expect(restored.snapshot().edit).toEqual(edit);
    expect(restored.otherEdits()).toEqual([
      { id: "before", startSeconds: 2, endSeconds: 3 },
      { id: "after", startSeconds: 20.5, endSeconds: 22.5 },
    ]);
    restored.restoreOriginal();
    expect(restored.snapshot().committed).toBe(false);
    expect(restored.snapshot().mode).toBe("original");
    expect(restored.otherEdits()).toEqual(input.otherEdits);
  });

  it("keeps the undo history across a reload", async () => {
    const { audition, deps } = harness();
    audition.selectCandidate("take-a");
    await audition.commit();
    audition.undo();
    const restored = TakeAudition.deserialize(audition.serialize(), deps);
    expect(restored.snapshot().committed).toBe(false);
    expect(restored.snapshot().canRedo).toBe(true);
    restored.redo();
    expect(restored.snapshot().committed).toBe(true);
  });

  it("accepts the parsed object as well as the JSON string", async () => {
    const { audition, deps } = harness();
    audition.selectCandidate("take-a");
    await audition.commit();
    const restored = TakeAudition.deserialize(JSON.parse(audition.serialize()), deps);
    expect(restored.snapshot().committed).toBe(true);
  });

  it("throws on input that is not a serialized audition", () => {
    const { deps } = harness();
    expect(() => TakeAudition.deserialize("not json", deps)).toThrow();
    expect(() => TakeAudition.deserialize("{}", deps)).toThrow();
    expect(() => TakeAudition.deserialize(null, deps)).toThrow();
  });
});
