import { describe, expect, it, vi } from "vitest";
import { TakeAudition } from "./audition";

const make = (save = vi.fn().mockResolvedValue(undefined), dur = 6) => {
  const a = new TakeAudition(
    { save },
    {
      selection: { startSeconds: 10, endSeconds: 14 },
      candidates: [{ id: "t1", durationSeconds: dur }, { id: "t2", durationSeconds: 2 }],
      otherEdits: [{ id: "b", startSeconds: 2, endSeconds: 3 }, { id: "a", startSeconds: 20, endSeconds: 22 }],
    },
  );
  return { a, save };
};

describe("TakeAudition", () => {
  it("keeps the playhead in source time across mode switches", () => {
    const { a } = make();
    a.selectCandidate("t1");
    a.seek(12);
    a.toggleMode();
    expect(a.snapshot().mode).toBe("candidate");
    expect(a.originalTimeSeconds()).toBe(12);
    expect(a.candidateTimeSeconds()).toBe(2);
    expect(a.waveformSelection()).toEqual({ startSeconds: 10, endSeconds: 14 });
  });

  it("clamps candidate time for short and long takes", () => {
    const { a } = make();
    a.selectCandidate("t2");
    a.seek(13);
    expect(a.candidateTimeSeconds()).toBe(2);
    a.seek(5);
    expect(a.candidateTimeSeconds()).toBe(0);
    a.selectCandidate("t1");
    a.seek(100);
    expect(a.candidateTimeSeconds()).toBe(6);
  });

  it("keeps levels independent", () => {
    const { a } = make();
    a.setLevels({ candidateDb: -3 });
    a.setLevels({ originalDb: 2 });
    expect(a.snapshot().levels).toEqual({ originalDb: 2, candidateDb: -3 });
  });

  it("rejects unknown candidates", () => {
    expect(() => make().a.selectCandidate("nope")).toThrow();
  });

  it("commits one edit, shifts later edits, and undoes/redoes", async () => {
    const { a, save } = make();
    a.selectCandidate("t1");
    a.setMode("candidate");
    const [first, second] = await Promise.all([a.commit(), a.commit()]);
    expect(save).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
    expect(first).toMatchObject({ type: "replace", takeId: "t1", startSeconds: 10, endSeconds: 14, replacementDurationSeconds: 6, deltaSeconds: 2 });
    expect(a.otherEdits().map((e) => e.startSeconds)).toEqual([2, 22]);
    expect(await a.commit()).toBeNull();
    a.undo();
    expect(a.snapshot().mode).toBe("original");
    expect(a.otherEdits().map((e) => e.startSeconds)).toEqual([2, 20]);
    a.redo();
    expect(a.snapshot().committed).toBe(true);
    expect(a.otherEdits()[1]?.startSeconds).toBe(22);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("shifts back for shorter takes", async () => {
    const { a } = make();
    a.selectCandidate("t2");
    await a.commit();
    expect(a.otherEdits()[1]?.startSeconds).toBe(18);
  });

  it("surfaces a failed save and retries", async () => {
    const save = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValue(undefined);
    const { a } = make(save);
    a.selectCandidate("t1");
    expect(await a.commit()).toBeNull();
    expect(a.snapshot()).toMatchObject({ error: "boom", committed: false });
    expect(await a.commit()).not.toBeNull();
    expect(a.snapshot()).toMatchObject({ error: null, committed: true });
  });

  it("restores the original after reload", async () => {
    const { a } = make();
    a.selectCandidate("t1");
    await a.commit();
    const b = TakeAudition.deserialize(a.serialize(), { save: vi.fn() });
    expect(b.snapshot().committed).toBe(true);
    expect(b.otherEdits()[1]?.startSeconds).toBe(22);
    b.restoreOriginal();
    expect(b.snapshot()).toMatchObject({ committed: false, mode: "original" });
    expect(b.otherEdits()[1]?.startSeconds).toBe(20);
  });
});
