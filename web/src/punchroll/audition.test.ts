import { describe, expect, it } from "vitest";
import { TakeAudition } from "./audition";
import type { AuditionDeps, AuditionInput, Edit, OtherEdit } from "./audition";

// The selection is 10-12s (2s long). take-a matches its length, take-b is longer, take-c shorter.
const makeInput = (overrides: Partial<AuditionInput> = {}): AuditionInput => ({
  selection: { startSeconds: 10, endSeconds: 12 },
  candidates: [
    { id: "take-a", durationSeconds: 2 },
    { id: "take-b", durationSeconds: 3.5, status: "ready" },
    { id: "take-c", durationSeconds: 1 },
  ],
  ...overrides,
});

function fakeDeps() {
  const saved: Edit[] = [];
  const deps: AuditionDeps = { save: (edit) => { saved.push(edit); return Promise.resolve(); } };
  return { deps, saved };
}

function deferredDeps() {
  const saved: Edit[] = [];
  let fireResolve: () => void = () => {};
  let fireReject: (error: Error) => void = () => {};
  const deps: AuditionDeps = {
    save: (edit) => {
      saved.push(edit);
      return new Promise<void>((resolve, reject) => {
        fireResolve = () => resolve();
        fireReject = (error) => reject(error);
      });
    },
  };
  return { deps, saved, resolve: () => fireResolve(), reject: (error: Error) => fireReject(error) };
}

describe("initial state", () => {
  it("starts in original mode with the playhead at the selection start and the first take selected", () => {
    const { deps } = fakeDeps();
    const a = new TakeAudition(deps, makeInput());
    expect(a.snapshot().mode).toBe("original");
    expect(a.selectedCandidateId()).toBe("take-a");
    expect(a.originalTimeSeconds()).toBe(10);
    expect(a.candidateTimeSeconds()).toBe(0);
    expect(a.snapshot().committed).toBeNull();
    expect(a.snapshot().pending).toBe(false);
    expect(a.snapshot().error).toBeNull();
    expect(a.snapshot().canUndo).toBe(false);
    expect(a.snapshot().canRedo).toBe(false);
  });
});

describe("playhead and mode", () => {
  it("never moves the playhead when the mode changes", () => {
    const { deps } = fakeDeps();
    const a = new TakeAudition(deps, makeInput());
    a.seek(11.25);
    a.setMode("candidate");
    expect(a.originalTimeSeconds()).toBe(11.25);
    expect(a.snapshot().playheadSeconds).toBe(11.25);
    expect(a.toggleMode()).toBe("original");
    expect(a.originalTimeSeconds()).toBe(11.25);
    expect(a.toggleMode()).toBe("candidate");
    expect(a.snapshot().mode).toBe("candidate");
    expect(a.originalTimeSeconds()).toBe(11.25);
  });

  it("maps the playhead into the selected take, clamped at any take length", () => {
    const { deps } = fakeDeps();
    const a = new TakeAudition(deps, makeInput());
    a.seek(11); // 1s into the selection
    expect(a.candidateTimeSeconds()).toBe(1); // take-a, 2s
    a.selectCandidate("take-b"); // 3.5s, longer than the selection
    expect(a.candidateTimeSeconds()).toBe(1);
    a.seek(13); // past the selection end, still inside the longer take
    expect(a.candidateTimeSeconds()).toBe(3);
    a.seek(100); // past the take's end
    expect(a.candidateTimeSeconds()).toBe(3.5);
    a.selectCandidate("take-c"); // 1s, shorter than the selection
    a.seek(11.5);
    expect(a.candidateTimeSeconds()).toBe(1); // clamped to the take's length
    a.seek(5); // before the selection
    expect(a.candidateTimeSeconds()).toBe(0);
  });

  it("keeps candidate time independent of the mode", () => {
    const { deps } = fakeDeps();
    const a = new TakeAudition(deps, makeInput());
    a.seek(11.5);
    expect(a.candidateTimeSeconds()).toBe(1.5);
    a.setMode("candidate");
    expect(a.candidateTimeSeconds()).toBe(1.5);
    a.setMode("original");
    expect(a.candidateTimeSeconds()).toBe(1.5);
  });

  it("always renders the source-time selection on the waveform", async () => {
    const { deps } = fakeDeps();
    const a = new TakeAudition(deps, makeInput());
    const selection = { startSeconds: 10, endSeconds: 12 };
    expect(a.waveformSelection()).toEqual(selection);
    a.setMode("candidate");
    expect(a.waveformSelection()).toEqual(selection);
    await a.commit();
    expect(a.waveformSelection()).toEqual(selection);
    a.undo();
    expect(a.waveformSelection()).toEqual(selection);
  });
});

describe("candidates", () => {
  it("selects the first candidate by default and switches on request", () => {
    const { deps } = fakeDeps();
    const a = new TakeAudition(deps, makeInput());
    expect(a.selectedCandidateId()).toBe("take-a");
    a.selectCandidate("take-c");
    expect(a.selectedCandidateId()).toBe("take-c");
    expect(a.snapshot().selectedCandidateId).toBe("take-c");
  });

  it("throws for an unknown candidate id", () => {
    const { deps } = fakeDeps();
    const a = new TakeAudition(deps, makeInput());
    expect(() => a.selectCandidate("ghost")).toThrow(/unknown candidate id/i);
    expect(a.selectedCandidateId()).toBe("take-a"); // unchanged
  });

  it("has no selection and nothing to commit without candidates", async () => {
    const { deps, saved } = fakeDeps();
    const a = new TakeAudition(deps, { selection: { startSeconds: 10, endSeconds: 12 }, candidates: [] });
    expect(a.selectedCandidateId()).toBeNull();
    expect(a.candidateTimeSeconds()).toBe(0);
    expect(await a.commit()).toBeNull();
    expect(saved).toHaveLength(0);
    expect(() => a.selectCandidate("take-a")).toThrow(/unknown candidate id/i);
  });
});

describe("levels", () => {
  it("sets levels independently per side", () => {
    const { deps } = fakeDeps();
    const a = new TakeAudition(deps, makeInput());
    expect(a.snapshot().levels).toEqual({ originalDb: 0, candidateDb: 0 });
    a.setLevels({ originalDb: -6 });
    expect(a.snapshot().levels).toEqual({ originalDb: -6, candidateDb: 0 });
    a.setLevels({ candidateDb: 3 });
    expect(a.snapshot().levels).toEqual({ originalDb: -6, candidateDb: 3 });
    a.setLevels({}); // a side left undefined keeps its level
    expect(a.snapshot().levels).toEqual({ originalDb: -6, candidateDb: 3 });
    a.setLevels({ originalDb: 0, candidateDb: 0 });
    expect(a.snapshot().levels).toEqual({ originalDb: 0, candidateDb: 0 });
  });
});

describe("commit", () => {
  it("saves exactly one replace edit with the delta from the take length", async () => {
    const { deps, saved } = fakeDeps();
    const a = new TakeAudition(deps, makeInput());
    a.selectCandidate("take-b"); // 3.5s into a 2s selection
    const edit = await a.commit();
    expect(saved).toHaveLength(1);
    expect(edit).toEqual(saved[0]);
    expect(edit).toMatchObject({
      type: "replace",
      takeId: "take-b",
      startSeconds: 10,
      endSeconds: 12,
      replacementDurationSeconds: 3.5,
      deltaSeconds: 1.5,
    });
    expect(typeof edit?.id).toBe("string");
    expect(edit?.id).not.toBe("");
    expect(Object.keys(edit ?? {}).sort()).toEqual(
      ["deltaSeconds", "endSeconds", "id", "replacementDurationSeconds", "startSeconds", "takeId", "type"],
    );
    expect(a.snapshot().committed).toEqual(edit);
    expect(a.snapshot().canUndo).toBe(true);
  });

  it("computes a negative delta for a shorter take and zero for an equal one", async () => {
    const { deps } = fakeDeps();
    const shorter = new TakeAudition(deps, makeInput());
    shorter.selectCandidate("take-c"); // 1s
    expect((await shorter.commit())?.deltaSeconds).toBe(-1);
    const equal = new TakeAudition(deps, makeInput());
    equal.selectCandidate("take-a"); // 2s, the selection's length
    expect((await equal.commit())?.deltaSeconds).toBe(0);
  });

  it("does not double-commit while a save is pending", async () => {
    const { deps, saved, resolve } = deferredDeps();
    const a = new TakeAudition(deps, makeInput());
    a.selectCandidate("take-b");
    const first = a.commit();
    const second = a.commit();
    expect(saved).toHaveLength(1); // the second call saved nothing
    expect(a.snapshot().pending).toBe(true);
    expect(await second).toBeNull();
    resolve();
    const edit = await first;
    expect(edit).toMatchObject({ type: "replace", takeId: "take-b" });
    expect(a.snapshot().pending).toBe(false);
    expect(a.snapshot().committed).toEqual(edit);
  });

  it("surfaces a failed save, stays uncommitted and can retry", async () => {
    let fail = true;
    const saved: Edit[] = [];
    const deps: AuditionDeps = {
      save: (edit) => {
        saved.push(edit);
        return fail ? Promise.reject(new Error("network down")) : Promise.resolve();
      },
    };
    const a = new TakeAudition(deps, makeInput());
    a.selectCandidate("take-b");
    expect(await a.commit()).toBeNull();
    expect(a.snapshot().error).toBe("network down");
    expect(a.snapshot().committed).toBeNull();
    expect(a.snapshot().canUndo).toBe(false);
    expect(a.snapshot().pending).toBe(false);
    fail = false;
    const edit = await a.commit(); // retry
    expect(edit).toMatchObject({ takeId: "take-b" });
    expect(a.snapshot().error).toBeNull();
    expect(a.snapshot().committed).toEqual(edit);
    expect(saved).toHaveLength(2);
  });

  it("does not save again when the selected take is already committed", async () => {
    const { deps, saved } = fakeDeps();
    const a = new TakeAudition(deps, makeInput());
    const first = await a.commit(); // take-a, selected by default
    expect(first).not.toBeNull();
    expect(await a.commit()).toBeNull();
    expect(saved).toHaveLength(1);
    a.selectCandidate("take-b"); // a different take can still be committed
    expect(await a.commit()).toMatchObject({ takeId: "take-b" });
    expect(saved).toHaveLength(2);
  });

  it("saves again when committing after an undo", async () => {
    const { deps, saved } = fakeDeps();
    const a = new TakeAudition(deps, makeInput());
    await a.commit();
    a.undo();
    expect(await a.commit()).not.toBeNull();
    expect(saved).toHaveLength(2);
  });
});

describe("undo, redo and restoreOriginal", () => {
  it("undoes the commit as one step and redoes it", async () => {
    const { deps } = fakeDeps();
    const a = new TakeAudition(deps, makeInput({ otherEdits: [{ id: "after", startSeconds: 15, endSeconds: 16 }] }));
    a.selectCandidate("take-b");
    a.setMode("candidate");
    const edit = await a.commit();
    expect(a.snapshot().canUndo).toBe(true);
    expect(a.snapshot().canRedo).toBe(false);

    a.undo();
    expect(a.snapshot().committed).toBeNull();
    expect(a.snapshot().mode).toBe("original");
    expect(a.snapshot().canUndo).toBe(false);
    expect(a.snapshot().canRedo).toBe(true);
    expect(a.otherEdits()).toEqual([{ id: "after", startSeconds: 15, endSeconds: 16 }]); // shifted back

    a.redo();
    expect(a.snapshot().committed).toEqual(edit);
    expect(a.snapshot().mode).toBe("candidate");
    expect(a.snapshot().canRedo).toBe(false);
    expect(a.otherEdits()).toEqual([{ id: "after", startSeconds: 16.5, endSeconds: 17.5 }]); // shifted again
  });

  it("does nothing when there is nothing to undo or redo", () => {
    const { deps } = fakeDeps();
    const a = new TakeAudition(deps, makeInput());
    a.setMode("candidate");
    a.undo();
    expect(a.snapshot().mode).toBe("candidate"); // unchanged: nothing was committed
    expect(a.snapshot().committed).toBeNull();
    a.redo();
    expect(a.snapshot().committed).toBeNull();
  });

  it("restoreOriginal drops the commit and its redo", async () => {
    const { deps } = fakeDeps();
    const a = new TakeAudition(deps, makeInput());
    await a.commit();
    a.restoreOriginal();
    expect(a.snapshot().committed).toBeNull();
    expect(a.snapshot().canRedo).toBe(false);
    expect(a.snapshot().mode).toBe("original");

    await a.commit();
    a.undo();
    expect(a.snapshot().canRedo).toBe(true);
    a.restoreOriginal();
    expect(a.snapshot().canRedo).toBe(false);
    a.redo(); // nothing left to redo
    expect(a.snapshot().committed).toBeNull();
  });
});

describe("otherEdits", () => {
  const unrelated: OtherEdit[] = [
    { id: "before", startSeconds: 2, endSeconds: 3 },
    { id: "touching", startSeconds: 12, endSeconds: 13 }, // starts exactly at the selection's end
    { id: "after", startSeconds: 15, endSeconds: 16 },
  ];

  it("leaves every edit in place while uncommitted", () => {
    const { deps } = fakeDeps();
    const a = new TakeAudition(deps, makeInput({ otherEdits: unrelated }));
    expect(a.otherEdits()).toEqual(unrelated);
  });

  it("shifts edits after the selection by the delta while committed; edits before never move", async () => {
    const { deps } = fakeDeps();
    const a = new TakeAudition(deps, makeInput({ otherEdits: unrelated }));
    a.selectCandidate("take-b"); // delta +1.5
    await a.commit();
    expect(a.otherEdits()).toEqual([
      { id: "before", startSeconds: 2, endSeconds: 3 },
      { id: "touching", startSeconds: 13.5, endSeconds: 14.5 },
      { id: "after", startSeconds: 16.5, endSeconds: 17.5 },
    ]);
  });

  it("shifts earlier for a shorter take and back on undo", async () => {
    const { deps } = fakeDeps();
    const a = new TakeAudition(deps, makeInput({ otherEdits: unrelated }));
    a.selectCandidate("take-c"); // delta -1
    await a.commit();
    expect(a.otherEdits()).toEqual([
      { id: "before", startSeconds: 2, endSeconds: 3 },
      { id: "touching", startSeconds: 11, endSeconds: 12 },
      { id: "after", startSeconds: 14, endSeconds: 15 },
    ]);
    a.undo();
    expect(a.otherEdits()).toEqual(unrelated);
    a.redo();
    expect(a.otherEdits()[2]).toEqual({ id: "after", startSeconds: 14, endSeconds: 15 });
  });

  it("does not mutate the edits it was given", async () => {
    const { deps } = fakeDeps();
    const given = unrelated.map((edit) => ({ ...edit }));
    const a = new TakeAudition(deps, makeInput({ otherEdits: given }));
    a.selectCandidate("take-b");
    await a.commit();
    a.otherEdits();
    a.undo();
    a.otherEdits();
    expect(given).toEqual(unrelated);
  });
});

describe("serialize and deserialize", () => {
  it("round-trips the uncommitted state", () => {
    const { deps } = fakeDeps();
    const a = new TakeAudition(deps, makeInput());
    a.selectCandidate("take-c");
    a.seek(11.25);
    a.setMode("candidate");
    a.setLevels({ originalDb: -3, candidateDb: 2 });
    const restored = TakeAudition.deserialize(a.serialize(), deps);
    expect(restored.selectedCandidateId()).toBe("take-c");
    expect(restored.originalTimeSeconds()).toBe(11.25);
    expect(restored.snapshot().mode).toBe("candidate");
    expect(restored.snapshot().levels).toEqual({ originalDb: -3, candidateDb: 2 });
    expect(restored.snapshot().committed).toBeNull();
    expect(restored.waveformSelection()).toEqual({ startSeconds: 10, endSeconds: 12 });
  });

  it("keeps the committed edit so the original can be restored after a reload", async () => {
    const { deps } = fakeDeps();
    const a = new TakeAudition(deps, makeInput({ otherEdits: [{ id: "after", startSeconds: 15, endSeconds: 16 }] }));
    a.selectCandidate("take-b");
    const edit = await a.commit();
    a.seek(11);
    a.setMode("candidate");

    const restored = TakeAudition.deserialize(a.serialize(), deps);
    expect(restored.snapshot().committed).toEqual(edit);
    expect(restored.snapshot().mode).toBe("candidate");
    expect(restored.originalTimeSeconds()).toBe(11);
    expect(restored.selectedCandidateId()).toBe("take-b");
    expect(restored.otherEdits()).toEqual([{ id: "after", startSeconds: 16.5, endSeconds: 17.5 }]);

    restored.restoreOriginal();
    expect(restored.snapshot().committed).toBeNull();
    expect(restored.snapshot().mode).toBe("original");
    expect(restored.otherEdits()).toEqual([{ id: "after", startSeconds: 15, endSeconds: 16 }]);
  });

  it("keeps undo and redo working after a reload", async () => {
    const { deps } = fakeDeps();
    const a = new TakeAudition(deps, makeInput());
    const edit = await a.commit();

    const committed = TakeAudition.deserialize(a.serialize(), deps);
    expect(committed.snapshot().canUndo).toBe(true);
    committed.undo();
    expect(committed.snapshot().committed).toBeNull();
    expect(committed.snapshot().canRedo).toBe(true);
    committed.redo();
    expect(committed.snapshot().committed).toEqual(edit);

    a.undo(); // serialize while the commit is undone
    const undone = TakeAudition.deserialize(a.serialize(), deps);
    expect(undone.snapshot().committed).toBeNull();
    expect(undone.snapshot().canRedo).toBe(true);
    undone.redo();
    expect(undone.snapshot().committed).toEqual(edit);
  });

  it("does not serialize a save that is still pending", async () => {
    const { deps, resolve } = deferredDeps();
    const a = new TakeAudition(deps, makeInput());
    const pending = a.commit();
    const restored = TakeAudition.deserialize(a.serialize(), deps);
    expect(restored.snapshot().pending).toBe(false);
    expect(restored.snapshot().committed).toBeNull();
    resolve();
    await pending;
  });

  it("throws for invalid JSON, a missing selection and an unknown candidate id", () => {
    const { deps } = fakeDeps();
    expect(() => TakeAudition.deserialize("not json", deps)).toThrow();
    expect(() => TakeAudition.deserialize("{}", deps)).toThrow(/selection/);
    const a = new TakeAudition(deps, makeInput());
    const data = JSON.parse(a.serialize()) as { selectedCandidateId: string };
    data.selectedCandidateId = "ghost";
    expect(() => TakeAudition.deserialize(JSON.stringify(data), deps)).toThrow(/unknown candidate id/i);
  });
});

describe("snapshot", () => {
  it("returns copies, so mutating a snapshot changes nothing", async () => {
    const { deps } = fakeDeps();
    const a = new TakeAudition(deps, makeInput());
    await a.commit(); // take-a
    const snap = a.snapshot();
    snap.levels.originalDb = 99;
    snap.committed!.takeId = "mutated";
    snap.selection.startSeconds = 99;
    expect(a.snapshot().levels.originalDb).toBe(0);
    expect(a.snapshot().committed?.takeId).toBe("take-a");
    expect(a.waveformSelection().startSeconds).toBe(10);
  });
});
