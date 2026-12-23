import { describe, expect, it, vi } from "vitest";
import { TakeAudition } from "./audition";

const make = (save = vi.fn().mockResolvedValue(undefined)) => {
  const a = new TakeAudition(
    { save },
    {
      selection: { startSeconds: 10, endSeconds: 14 },
      candidates: [
        { id: "short", durationSeconds: 2 },
        { id: "long", durationSeconds: 7 },
      ],
      otherEdits: [
        { id: "before", startSeconds: 1, endSeconds: 3 },
        { id: "after", startSeconds: 20, endSeconds: 22 },
      ],
    },
  );
  return { a, save };
};

describe("TakeAudition", () => {
  it("keeps the playhead in source time across modes and clamps candidate time", () => {
    const { a } = make();
    a.selectCandidate("short");
    a.seek(11);
    a.toggleMode();
    expect(a.snapshot().mode).toBe("candidate");
    expect(a.originalTimeSeconds()).toBe(11);
    expect(a.candidateTimeSeconds()).toBe(1);
    a.seek(13);
    expect(a.candidateTimeSeconds()).toBe(2);
    a.seek(5);
    expect(a.candidateTimeSeconds()).toBe(0);
    a.selectCandidate("long");
    a.seek(30);
    expect(a.candidateTimeSeconds()).toBe(7);
    expect(a.waveformSelection()).toEqual({ startSeconds: 10, endSeconds: 14 });
  });

  it("levels are independent", () => {
    const { a } = make();
    a.setLevels({ candidateDb: -6 });
    a.setLevels({ originalDb: 2 });
    expect(a.snapshot().levels).toEqual({ originalDb: 2, candidateDb: -6 });
  });

  it("throws on unknown candidates", () => {
    expect(() => make().a.selectCandidate("nope")).toThrow();
  });

  it("commits one edit, shifts later edits, undoes and redoes", async () => {
    const { a, save } = make();
    a.selectCandidate("long");
    a.setMode("candidate");
    const [r1, r2] = await Promise.all([a.commit(), a.commit()]);
    expect(save).toHaveBeenCalledTimes(1);
    expect(r1).toEqual(r2);
    expect(r1).toMatchObject({ type: "replace", takeId: "long", startSeconds: 10, endSeconds: 14, replacementDurationSeconds: 7, deltaSeconds: 3 });
    expect(a.otherEdits().map((e) => e.startSeconds)).toEqual([1, 23]);
    expect(await a.commit()).toBeNull();
    a.undo();
    expect(a.snapshot().mode).toBe("original");
    expect(a.otherEdits().map((e) => e.startSeconds)).toEqual([1, 20]);
    a.redo();
    expect(a.snapshot().committed).toBe(true);
    expect(a.otherEdits()[1]?.startSeconds).toBe(23);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("shifts back for shorter takes", async () => {
    const { a } = make();
    a.selectCandidate("short");
    await a.commit();
    expect(a.otherEdits()[1]?.startSeconds).toBe(18);
  });

  it("surfaces a failed save and retries", async () => {
    const save = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValue(undefined);
    const { a } = make(save);
    a.selectCandidate("short");
    expect(await a.commit()).toBeNull();
    expect(a.snapshot()).toMatchObject({ error: "boom", committed: false, saving: false });
    expect(await a.commit()).not.toBeNull();
    expect(a.snapshot()).toMatchObject({ error: null, committed: true });
  });

  it("restores the original after reload", async () => {
    const { a } = make();
    a.selectCandidate("long");
    await a.commit();
    const b = TakeAudition.deserialize(a.serialize(), { save: vi.fn() });
    expect(b.snapshot().committed).toBe(true);
    expect(b.otherEdits()[1]?.startSeconds).toBe(23);
    b.restoreOriginal();
    expect(b.snapshot()).toMatchObject({ committed: false, mode: "original", canRedo: true });
    expect(b.otherEdits()[1]?.startSeconds).toBe(20);
  });
});
