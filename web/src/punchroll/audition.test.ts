import { describe, expect, it } from "vitest";
import {
  TakeAudition, type AuditionDeps, type OtherEdit, type ReplaceEdit, type TakeCandidate,
} from "./audition";

// A selection from 10s to 14s (4s long) on the source timeline.
const SELECTION = { startSeconds: 10, endSeconds: 14 };

const take = (id: string, durationSeconds: number, status?: string): TakeCandidate =>
  status === undefined ? { id, durationSeconds } : { id, durationSeconds, status };

/** Deps whose save resolves, recording every edit it was given. */
const saving = (behavior?: (edit: ReplaceEdit) => Promise<void>) => {
  const saved: ReplaceEdit[] = [];
  const deps: AuditionDeps = {
    save: async (edit) => {
      saved.push(edit);
      if (behavior) await behavior(edit);
    },
  };
  return { deps, saved };
};

/** Deps whose save never resolves until released, to test a save in flight. */
const pending = () => {
  const saved: ReplaceEdit[] = [];
  let release: () => void = () => {};
  let fail: (err: Error) => void = () => {};
  const deps: AuditionDeps = {
    save: (edit) => {
      saved.push(edit);
      return new Promise<void>((resolve, reject) => {
        release = resolve;
        fail = reject;
      });
    },
  };
  return { deps, saved, release: () => release(), fail: (err: Error) => fail(err) };
};

const newAudition = (deps: AuditionDeps, overrides: {
  candidates?: TakeCandidate[];
  otherEdits?: OtherEdit[];
} = {}) =>
  new TakeAudition(deps, {
    selection: SELECTION,
    candidates: overrides.candidates ?? [take("a", 4), take("b", 2.5), take("c", 6)],
    otherEdits: overrides.otherEdits,
  });

describe("candidate selection", () => {
  it("starts with nothing selected, in original mode", () => {
    const { deps } = saving();
    const a = newAudition(deps);
    expect(a.selectedCandidateId()).toBeNull();
    expect(a.snapshot().mode).toBe("original");
  });

  it("selects a candidate by id", () => {
    const { deps } = saving();
    const a = newAudition(deps);
    a.selectCandidate("b");
    expect(a.selectedCandidateId()).toBe("b");
  });

  it("throws on an unknown candidate id", () => {
    const { deps } = saving();
    const a = newAudition(deps);
    expect(() => a.selectCandidate("nope")).toThrow(/unknown candidate/i);
  });

  it("cannot switch to candidate mode with no take selected", () => {
    const { deps } = saving();
    const a = newAudition(deps);
    expect(() => a.setMode("candidate")).toThrow(/no candidate/i);
    a.toggleMode(); // a no-op, not a throw
    expect(a.snapshot().mode).toBe("original");
  });
});

describe("mode switching and the playhead", () => {
  it("never moves the playhead when the mode changes", () => {
    const { deps } = saving();
    const a = newAudition(deps);
    a.selectCandidate("a");
    a.seek(12);
    a.setMode("candidate");
    expect(a.snapshot().playheadSeconds).toBe(12);
    a.toggleMode();
    expect(a.snapshot().playheadSeconds).toBe(12);
    a.toggleMode();
    expect(a.snapshot().playheadSeconds).toBe(12);
  });

  it("toggles between original and candidate", () => {
    const { deps } = saving();
    const a = newAudition(deps);
    a.selectCandidate("a");
    expect(a.snapshot().mode).toBe("original");
    a.toggleMode();
    expect(a.snapshot().mode).toBe("candidate");
    a.toggleMode();
    expect(a.snapshot().mode).toBe("original");
    a.setMode("candidate");
    expect(a.snapshot().mode).toBe("candidate");
  });

  it("seeks in source time", () => {
    const { deps } = saving();
    const a = newAudition(deps);
    a.seek(3.5);
    expect(a.snapshot().playheadSeconds).toBe(3.5);
    expect(a.originalTimeSeconds()).toBe(3.5);
    a.seek(-1); // clamped at 0
    expect(a.originalTimeSeconds()).toBe(0);
  });
});

describe("candidateTimeSeconds", () => {
  it("is the playhead minus the selection start, clamped to the take's duration", () => {
    const { deps } = saving();
    const a = newAudition(deps);
    a.selectCandidate("a"); // 4s take over a 4s selection
    a.seek(10);
    expect(a.candidateTimeSeconds()).toBe(0);
    a.seek(12);
    expect(a.candidateTimeSeconds()).toBe(2);
    a.seek(14);
    expect(a.candidateTimeSeconds()).toBe(4);
  });

  it("clamps at 0 before the selection and at the duration past the take's end", () => {
    const { deps } = saving();
    const a = newAudition(deps);
    a.selectCandidate("b"); // 2.5s take over a 4s selection: shorter
    a.seek(5);
    expect(a.candidateTimeSeconds()).toBe(0);
    a.seek(11);
    expect(a.candidateTimeSeconds()).toBe(1);
    a.seek(13); // past the take's end (10 + 2.5 = 12.5)
    expect(a.candidateTimeSeconds()).toBe(2.5);
    a.seek(100);
    expect(a.candidateTimeSeconds()).toBe(2.5);
  });

  it("clamps at the duration for a take longer than the selection", () => {
    const { deps } = saving();
    const a = newAudition(deps);
    a.selectCandidate("c"); // 6s take over a 4s selection: longer
    a.seek(14); // the selection's end, but only 4s into the 6s take
    expect(a.candidateTimeSeconds()).toBe(4);
    a.seek(16);
    expect(a.candidateTimeSeconds()).toBe(6);
    a.seek(20);
    expect(a.candidateTimeSeconds()).toBe(6);
  });

  it("is 0 with no take selected", () => {
    const { deps } = saving();
    const a = newAudition(deps);
    a.seek(12);
    expect(a.candidateTimeSeconds()).toBe(0);
  });

  it("is independent of the mode", () => {
    const { deps } = saving();
    const a = newAudition(deps);
    a.selectCandidate("a");
    a.seek(12);
    const inOriginal = a.candidateTimeSeconds();
    a.setMode("candidate");
    expect(a.candidateTimeSeconds()).toBe(inOriginal);
  });
});

describe("waveformSelection", () => {
  it("always returns the source-time selection, in every mode", () => {
    const { deps } = saving();
    const a = newAudition(deps);
    a.selectCandidate("a");
    expect(a.waveformSelection()).toEqual(SELECTION);
    a.setMode("candidate");
    expect(a.waveformSelection()).toEqual(SELECTION);
    a.seek(12);
    expect(a.waveformSelection()).toEqual(SELECTION);
  });
});

describe("levels", () => {
  it("are independent per side", () => {
    const { deps } = saving();
    const a = newAudition(deps);
    expect(a.snapshot().levels).toEqual({ originalDb: 0, candidateDb: 0 });
    a.setLevels({ originalDb: -3 });
    expect(a.snapshot().levels).toEqual({ originalDb: -3, candidateDb: 0 });
    a.setLevels({ candidateDb: 6 });
    expect(a.snapshot().levels).toEqual({ originalDb: -3, candidateDb: 6 });
    a.setLevels({ originalDb: 0, candidateDb: 0 });
    expect(a.snapshot().levels).toEqual({ originalDb: 0, candidateDb: 0 });
  });

  it("leaves levels alone when a side is not given", () => {
    const { deps } = saving();
    const a = newAudition(deps);
    a.setLevels({ originalDb: -6, candidateDb: -6 });
    a.setLevels({ candidateDb: 3 });
    expect(a.snapshot().levels).toEqual({ originalDb: -6, candidateDb: 3 });
  });
});

describe("commit", () => {
  it("saves exactly one replace edit with the delta from the take's length", async () => {
    const { deps, saved } = saving();
    const a = newAudition(deps);
    a.selectCandidate("b"); // 2.5s take over a 4s selection
    const edit = await a.commit();
    expect(saved).toHaveLength(1);
    expect(edit).toEqual({
      id: edit!.id,
      type: "replace",
      takeId: "b",
      startSeconds: 10,
      endSeconds: 14,
      replacementDurationSeconds: 2.5,
      deltaSeconds: -1.5,
    });
    expect(saved[0]).toEqual(edit);
    expect(a.snapshot().committed).toBe(true);
  });

  it("computes a positive delta for a take longer than the selection", async () => {
    const { deps } = saving();
    const a = newAudition(deps);
    a.selectCandidate("c"); // 6s over 4s
    const edit = await a.commit();
    expect(edit!.deltaSeconds).toBe(2);
  });

  it("computes a zero delta for a take the selection's length", async () => {
    const { deps } = saving();
    const a = newAudition(deps);
    a.selectCandidate("a"); // 4s over 4s
    const edit = await a.commit();
    expect(edit!.deltaSeconds).toBe(0);
  });

  it("returns null with no take selected, and saves nothing", async () => {
    const { deps, saved } = saving();
    const a = newAudition(deps);
    expect(await a.commit()).toBeNull();
    expect(saved).toHaveLength(0);
    expect(a.snapshot().committed).toBe(false);
  });

  it("returns null when already committed", async () => {
    const { deps, saved } = saving();
    const a = newAudition(deps);
    a.selectCandidate("a");
    await a.commit();
    expect(await a.commit()).toBeNull();
    expect(saved).toHaveLength(1);
  });

  it("a pending save cannot double-commit", async () => {
    const { deps, saved, release } = pending();
    const a = newAudition(deps);
    a.selectCandidate("a");
    const first = a.commit();
    expect(a.snapshot().pendingSave).toBe(true);
    expect(await a.commit()).toBeNull(); // second call while the first is in flight
    expect(saved).toHaveLength(1);
    release();
    await first;
    expect(a.snapshot().pendingSave).toBe(false);
    expect(a.snapshot().committed).toBe(true);
    expect(saved).toHaveLength(1);
  });

  it("a failed save surfaces snapshot().error, stays uncommitted and can retry", async () => {
    let attempts = 0;
    const { deps, saved } = saving(() => {
      attempts++;
      return attempts === 1 ? Promise.reject(new Error("network down")) : Promise.resolve();
    });
    const a = newAudition(deps);
    a.selectCandidate("a");

    expect(await a.commit()).toBeNull();
    expect(a.snapshot().error).toBe("network down");
    expect(a.snapshot().committed).toBe(false);
    expect(a.snapshot().pendingSave).toBe(false);

    const edit = await a.commit(); // retry
    expect(edit).not.toBeNull();
    expect(a.snapshot().error).toBeNull();
    expect(a.snapshot().committed).toBe(true);
    expect(saved).toHaveLength(2);
  });

  it("surfaces a non-Error rejection as a string", async () => {
    const { deps } = saving(() => Promise.reject("nope"));
    const a = newAudition(deps);
    a.selectCandidate("a");
    await a.commit();
    expect(a.snapshot().error).toBe("nope");
  });
});

describe("unrelated edits shift by the delta", () => {
  const otherEdits: OtherEdit[] = [
    { id: "before", startSeconds: 2, endSeconds: 4 }, // before the selection: never moves
    { id: "after", startSeconds: 20, endSeconds: 22 }, // after the selection: shifts
    { id: "edge", startSeconds: 14, endSeconds: 16 }, // starting at the selection's end: shifts
  ];

  it("shift after the selection while committed and shift back on undo", async () => {
    const { deps } = saving();
    const a = newAudition(deps, { otherEdits });
    a.selectCandidate("b"); // delta -1.5
    expect(a.otherEdits()).toEqual(otherEdits); // uncommitted: original positions

    await a.commit();
    expect(a.otherEdits()).toEqual([
      { id: "before", startSeconds: 2, endSeconds: 4 },
      { id: "after", startSeconds: 18.5, endSeconds: 20.5 },
      { id: "edge", startSeconds: 12.5, endSeconds: 14.5 },
    ]);

    a.undo();
    expect(a.otherEdits()).toEqual(otherEdits);

    a.redo();
    expect(a.otherEdits()).toEqual([
      { id: "before", startSeconds: 2, endSeconds: 4 },
      { id: "after", startSeconds: 18.5, endSeconds: 20.5 },
      { id: "edge", startSeconds: 12.5, endSeconds: 14.5 },
    ]);
  });

  it("shift by a positive delta for a longer take", async () => {
    const { deps } = saving();
    const a = newAudition(deps, { otherEdits });
    a.selectCandidate("c"); // delta +2
    await a.commit();
    expect(a.otherEdits()).toEqual([
      { id: "before", startSeconds: 2, endSeconds: 4 },
      { id: "after", startSeconds: 22, endSeconds: 24 },
      { id: "edge", startSeconds: 16, endSeconds: 18 },
    ]);
  });

  it("leave edits before the selection untouched, whatever the delta", async () => {
    const { deps } = saving();
    const a = newAudition(deps, { otherEdits: [{ id: "before", startSeconds: 2, endSeconds: 4 }] });
    a.selectCandidate("c");
    await a.commit();
    expect(a.otherEdits()).toEqual([{ id: "before", startSeconds: 2, endSeconds: 4 }]);
  });

  it("are empty when none were given", () => {
    const { deps } = saving();
    const a = newAudition(deps);
    expect(a.otherEdits()).toEqual([]);
  });
});

describe("undo and redo", () => {
  it("undo restores the original (mode original), redo reapplies", async () => {
    const { deps } = saving();
    const a = newAudition(deps);
    a.selectCandidate("a");
    a.setMode("candidate");
    await a.commit();
    expect(a.snapshot().committed).toBe(true);
    expect(a.snapshot().canUndo).toBe(true);
    expect(a.snapshot().canRedo).toBe(false);

    a.undo();
    expect(a.snapshot().committed).toBe(false);
    expect(a.snapshot().mode).toBe("original");
    expect(a.snapshot().canUndo).toBe(false);
    expect(a.snapshot().canRedo).toBe(true);

    a.redo();
    expect(a.snapshot().committed).toBe(true);
    expect(a.snapshot().canRedo).toBe(false);
  });

  it("undo and redo are no-ops when there is nothing to undo or redo", () => {
    const { deps } = saving();
    const a = newAudition(deps);
    a.undo();
    expect(a.snapshot().committed).toBe(false);
    a.redo();
    expect(a.snapshot().committed).toBe(false);
  });

  it("a fresh commit clears the redo", async () => {
    const { deps } = saving();
    const a = newAudition(deps);
    a.selectCandidate("a");
    await a.commit();
    a.undo();
    expect(a.snapshot().canRedo).toBe(true);
    a.restoreOriginal();
    expect(a.snapshot().canRedo).toBe(false);
  });
});

describe("restoreOriginal", () => {
  it("drops the committed take and returns to the original", async () => {
    const { deps } = saving();
    const a = newAudition(deps, { otherEdits: [{ id: "after", startSeconds: 20, endSeconds: 22 }] });
    a.selectCandidate("b");
    await a.commit();
    expect(a.snapshot().committed).toBe(true);

    a.restoreOriginal();
    expect(a.snapshot().committed).toBe(false);
    expect(a.snapshot().mode).toBe("original");
    expect(a.snapshot().canUndo).toBe(false);
    expect(a.snapshot().canRedo).toBe(false);
    expect(a.otherEdits()).toEqual([{ id: "after", startSeconds: 20, endSeconds: 22 }]);
  });
});

describe("serialize and deserialize", () => {
  it("round-trips the audition state through JSON", async () => {
    const { deps } = saving();
    const a = newAudition(deps, { otherEdits: [{ id: "after", startSeconds: 20, endSeconds: 22 }] });
    a.selectCandidate("b");
    a.setMode("candidate");
    a.seek(12);
    a.setLevels({ originalDb: -3, candidateDb: 6 });
    await a.commit();

    const restored = TakeAudition.deserialize(JSON.parse(JSON.stringify(a.serialize())), deps);
    expect(restored.snapshot()).toEqual(a.snapshot());
    expect(restored.selectedCandidateId()).toBe("b");
    expect(restored.candidateTimeSeconds()).toBe(a.candidateTimeSeconds());
    expect(restored.otherEdits()).toEqual(a.otherEdits());
  });

  it("accepts a JSON string as well as the parsed object", () => {
    const { deps } = saving();
    const a = newAudition(deps);
    a.selectCandidate("a");
    const restored = TakeAudition.deserialize(a.serialize() && JSON.stringify(a.serialize()), deps);
    expect(restored.selectedCandidateId()).toBe("a");
  });

  it("keeps the committed state so the original can be restored after reload", async () => {
    const { deps } = saving();
    const a = newAudition(deps, { otherEdits: [{ id: "after", startSeconds: 20, endSeconds: 22 }] });
    a.selectCandidate("b"); // delta -1.5
    await a.commit();

    // Reload: the committed take and its shifted edits come back.
    const restored = TakeAudition.deserialize(JSON.parse(JSON.stringify(a.serialize())), deps);
    expect(restored.snapshot().committed).toBe(true);
    expect(restored.otherEdits()).toEqual([{ id: "after", startSeconds: 18.5, endSeconds: 20.5 }]);

    // The original can still be restored.
    restored.restoreOriginal();
    expect(restored.snapshot().committed).toBe(false);
    expect(restored.otherEdits()).toEqual([{ id: "after", startSeconds: 20, endSeconds: 22 }]);
  });

  it("keeps an undone commit redoable across a reload", async () => {
    const { deps } = saving();
    const a = newAudition(deps);
    a.selectCandidate("a");
    await a.commit();
    a.undo();

    const restored = TakeAudition.deserialize(JSON.parse(JSON.stringify(a.serialize())), deps);
    expect(restored.snapshot().committed).toBe(false);
    expect(restored.snapshot().canRedo).toBe(true);
    restored.redo();
    expect(restored.snapshot().committed).toBe(true);
  });

  it("a restored audition can still commit and save through the new deps", async () => {
    const first = saving();
    const a = newAudition(first.deps);
    a.selectCandidate("a");
    const json = JSON.stringify(a.serialize());

    const second = saving();
    const restored = TakeAudition.deserialize(JSON.parse(json), second.deps);
    await restored.commit();
    expect(second.saved).toHaveLength(1);
    expect(first.saved).toHaveLength(0);
  });
});

describe("snapshot", () => {
  it("reports the whole state in one view", async () => {
    const { deps } = saving();
    const a = newAudition(deps, { otherEdits: [{ id: "after", startSeconds: 20, endSeconds: 22 }] });
    a.selectCandidate("b");
    a.setMode("candidate");
    a.seek(12);
    a.setLevels({ candidateDb: -6 });
    await a.commit();

    expect(a.snapshot()).toEqual({
      mode: "candidate",
      selectedCandidateId: "b",
      playheadSeconds: 12,
      candidateTimeSeconds: 2,
      originalTimeSeconds: 12,
      levels: { originalDb: 0, candidateDb: -6 },
      committed: true,
      pendingSave: false,
      error: null,
      canUndo: true,
      canRedo: false,
      otherEdits: [{ id: "after", startSeconds: 18.5, endSeconds: 20.5 }],
      waveformSelection: SELECTION,
    });
  });
});
