import { describe, expect, it, vi } from "vitest";
import { TakeAudition } from "./audition";

const make = (dur = 5, save = vi.fn().mockResolvedValue(undefined)) => {
  const a = new TakeAudition({ save }, {
    selection: { startSeconds: 10, endSeconds: 14 },
    candidates: [{ id: "t1", durationSeconds: dur }, { id: "t2", durationSeconds: 2 }],
    otherEdits: [{ id: "b", startSeconds: 1, endSeconds: 2 }, { id: "a", startSeconds: 20, endSeconds: 22 }],
  });
  return { a, save };
};

describe("TakeAudition", () => {
  it("keeps the source-time playhead across modes", () => {
    const { a } = make();
    a.seek(12);
    a.setMode("candidate");
    expect(a.originalTimeSeconds()).toBe(12);
    expect(a.candidateTimeSeconds()).toBe(2);
    a.toggleMode();
    expect(a.snapshot().mode).toBe("original");
    expect(a.originalTimeSeconds()).toBe(12);
    expect(a.waveformSelection()).toEqual({ startSeconds: 10, endSeconds: 14 });
  });
  it("clamps candidate time for short and long takes", () => {
    const { a } = make(5);
    a.seek(30);
    expect(a.candidateTimeSeconds()).toBe(5);
    a.seek(3);
    expect(a.candidateTimeSeconds()).toBe(0);
    a.selectCandidate("t2");
    a.seek(13);
    expect(a.candidateTimeSeconds()).toBe(2);
  });
  it("keeps levels independent and rejects unknown ids", () => {
    const { a } = make();
    a.setLevels({ candidateDb: -3 });
    a.setLevels({ originalDb: 2 });
    expect(a.snapshot().levels).toEqual({ originalDb: 2, candidateDb: -3 });
    expect(() => a.selectCandidate("nope")).toThrow();
  });
  it("commits one edit, shifts later edits, and undoes/redoes", async () => {
    const { a, save } = make(5);
    a.setMode("candidate");
    const edit = await a.commit();
    expect(edit).toMatchObject({ type: "replace", takeId: "t1", startSeconds: 10, endSeconds: 14, replacementDurationSeconds: 5, deltaSeconds: 1 });
    expect(save).toHaveBeenCalledTimes(1);
    expect(a.otherEdits().map((e) => e.startSeconds)).toEqual([1, 21]);
    a.undo();
    expect(a.snapshot().mode).toBe("original");
    expect(a.otherEdits().map((e) => e.startSeconds)).toEqual([1, 20]);
    a.redo();
    expect(a.snapshot().committed).toBe(true);
    expect(a.otherEdits()[1]!.endSeconds).toBe(23);
    expect(save).toHaveBeenCalledTimes(1);
  });
  it("shifts negatively for shorter takes", async () => {
    const { a } = make();
    a.selectCandidate("t2");
    await a.commit();
    expect(a.otherEdits()[1]!.startSeconds).toBe(18);
  });
  it("does not double-commit while a save is pending", async () => {
    let release!: () => void;
    const save = vi.fn(() => new Promise<void>((r) => (release = r)));
    const { a } = make(5, save);
    const first = a.commit();
    expect(await a.commit()).toBeNull();
    release();
    expect(await first).not.toBeNull();
    expect(save).toHaveBeenCalledTimes(1);
  });
  it("surfaces a failed save and retries", async () => {
    const save = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
    const { a } = make(5, save);
    expect(await a.commit()).toBeNull();
    expect(a.snapshot()).toMatchObject({ error: "offline", committed: false, pending: false });
    expect(a.otherEdits()[1]!.startSeconds).toBe(20);
    expect(await a.commit()).not.toBeNull();
    expect(a.snapshot().error).toBeNull();
  });
  it("restores the original after reload", async () => {
    const { a } = make(5);
    await a.commit();
    const b = TakeAudition.deserialize(a.serialize(), { save: vi.fn() });
    expect(b.snapshot().committed).toBe(true);
    expect(b.otherEdits()[1]!.startSeconds).toBe(21);
    b.restoreOriginal();
    expect(b.snapshot()).toMatchObject({ committed: false, mode: "original" });
    expect(b.otherEdits()[1]!.startSeconds).toBe(20);
    b.redo();
    expect(b.snapshot().committed).toBe(true);
  });
});
