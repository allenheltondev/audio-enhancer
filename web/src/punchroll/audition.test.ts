import { describe, expect, it, vi } from "vitest";
import { TakeAudition, type AuditionInput, type ReplaceEdit } from "./audition";

// A passage of 4 s, with takes shorter than it, exactly as long, and longer.
const selection = { startSeconds: 10, endSeconds: 14 };
const candidates = [{ id: "short", durationSeconds: 2.5 }, { id: "same", durationSeconds: 4 }, { id: "long", durationSeconds: 7 }];
const otherEdits = [{ id: "before", startSeconds: 2, endSeconds: 3 }, { id: "after", startSeconds: 20, endSeconds: 21.5 }];

const saves = () => vi.fn(async (_edit: ReplaceEdit) => {});
const audition = (save: (edit: ReplaceEdit) => Promise<void> = saves(), input: Partial<AuditionInput> = {}) =>
  new TakeAudition({ save }, { selection, candidates, otherEdits, ...input });
/** An audition with this take already committed. */
async function committed(takeId: string, input: Partial<AuditionInput> = {}) {
  const a = audition(saves(), input);
  a.selectCandidate(takeId);
  expect(await a.commit()).not.toBeNull();
  return a;
}
/** A save that stays pending until the test settles it. */
function pendingSave() {
  let land = () => {};
  let fail: (error: unknown) => void = () => {};
  const save = vi.fn((_edit: ReplaceEdit) => new Promise<void>((resolve, reject) => { land = resolve; fail = reject; }));
  return { save, land: () => land(), fail: (error: unknown) => fail(error) };
}
const mode = (a: TakeAudition) => a.snapshot().mode;
const takeInForce = (a: TakeAudition) => a.snapshot().committed?.takeId ?? null;
const places = (a: TakeAudition) => Object.fromEntries(a.otherEdits().map((e) => [e.id, [e.startSeconds, e.endSeconds]]));
const reload = (a: TakeAudition, save: (edit: ReplaceEdit) => Promise<void> = saves()) => TakeAudition.deserialize(a.serialize(), { save });

describe("switching between the original and a take", () => {
  it("starts on the original, at the passage, with no take selected", () => {
    const a = audition();
    expect(a.snapshot()).toEqual({
      mode: "original", selectedCandidateId: null, candidates, playheadSeconds: 10, levels: { originalDb: 0, candidateDb: 0 },
      committed: null, saving: false, error: null, canUndo: false, canRedo: false,
    });
    expect(a.candidateTimeSeconds()).toBe(0);
  });

  it("never moves the playhead, in the passage or around it", () => {
    const a = audition();
    a.selectCandidate("short");
    for (const at of [0, 8, 10, 12.25, 14, 16.5, 300]) {
      a.seek(at);
      const heard = a.candidateTimeSeconds();
      a.setMode("candidate");
      expect([mode(a), a.originalTimeSeconds(), a.candidateTimeSeconds()]).toEqual(["candidate", at, heard]);
      a.toggleMode();
      expect([mode(a), a.originalTimeSeconds(), a.candidateTimeSeconds()]).toEqual(["original", at, heard]);
      a.toggleMode();
      expect(mode(a)).toBe("candidate");
      a.setMode("original");
    }
  });

  it("puts the playhead at the same distance into a take of any length, and holds it at the take's ends", () => {
    const a = audition();
    const times = (at: number) => { a.seek(at); return candidates.map(({ id }) => { a.selectCandidate(id); return a.candidateTimeSeconds(); }); };
    expect(times(5)).toEqual([0, 0, 0]);
    expect(times(10)).toEqual([0, 0, 0]);
    expect(times(12)).toEqual([2, 2, 2]);
    expect(times(13.5)).toEqual([2.5, 3.5, 3.5]);
    expect(times(16)).toEqual([2.5, 4, 6]); // past the passage, a longer take is still playing
    expect(times(60)).toEqual([2.5, 4, 7]);
    expect(a.originalTimeSeconds()).toBe(60);
  });

  it("seeks both sides together, whichever is heard, and never before the start of the recording", () => {
    const a = audition();
    a.selectCandidate("long");
    a.setMode("candidate");
    a.seek(11);
    expect([a.originalTimeSeconds(), a.candidateTimeSeconds()]).toEqual([11, 1]);
    for (const nowhere of [NaN, Infinity]) a.seek(nowhere);
    expect(a.originalTimeSeconds()).toBe(11);
    a.seek(-3);
    expect([a.originalTimeSeconds(), a.candidateTimeSeconds()]).toEqual([0, 0]);
  });

  it("marks the same passage of the original on the waveform, whatever is heard or committed", async () => {
    const a = audition();
    for (const { id } of candidates) {
      a.selectCandidate(id);
      a.setMode("candidate");
      a.seek(40);
      await a.commit();
      expect(a.waveformSelection()).toEqual(selection);
    }
    a.undo();
    expect(a.waveformSelection()).toEqual(selection);
  });

  it("keeps a level for each side, and leaves both out of the edit", async () => {
    const a = audition();
    a.setLevels({ originalDb: -6 });
    expect(a.snapshot().levels).toEqual({ originalDb: -6, candidateDb: 0 });
    a.setLevels({ candidateDb: 3.5 });
    a.toggleMode();
    expect(a.snapshot().levels).toEqual({ originalDb: -6, candidateDb: 3.5 });
    a.setLevels({ originalDb: NaN, candidateDb: undefined });
    a.setLevels({ candidateDb: -Infinity });
    expect(a.snapshot().levels).toEqual({ originalDb: -6, candidateDb: 3.5 });
    a.setLevels({ originalDb: 0 });
    expect(a.snapshot().levels).toEqual({ originalDb: 0, candidateDb: 3.5 });
    a.selectCandidate("same");
    expect(JSON.stringify(await a.commit())).not.toMatch(/db/i);
  });

  it("throws for a take that is not a candidate, and keeps the one selected", () => {
    const a = audition();
    expect(() => a.selectCandidate("nope")).toThrow("nope");
    expect(a.selectedCandidateId()).toBeNull();
    a.selectCandidate("long");
    expect(() => a.selectCandidate("")).toThrow();
    expect(a.selectedCandidateId()).toBe("long");
    expect(() => audition(saves(), { candidates: [] }).selectCandidate("long")).toThrow();
  });

  it("refuses a passage or a take without a usable length", () => {
    for (const [startSeconds, endSeconds] of [[14, 10], [10, 10], [-1, 4], [NaN, 4], [0, Infinity], [10, 10.0001]] as const) {
      expect(() => audition(saves(), { selection: { startSeconds, endSeconds } })).toThrow("passage");
    }
    for (const durationSeconds of [NaN, Infinity, -1]) {
      expect(() => audition(saves(), { candidates: [{ id: "unmeasured", durationSeconds }] })).toThrow("unmeasured");
    }
  });
});

describe("committing a take", () => {
  it("saves one edit, longer or shorter by the difference between the take and the passage", async () => {
    for (const [takeId, replacementDurationSeconds, deltaSeconds] of [["short", 2.5, -1.5], ["same", 4, 0], ["long", 7, 3]] as const) {
      const save = saves();
      const a = audition(save);
      a.selectCandidate(takeId);
      const edit = await a.commit();
      expect(edit).toEqual({
        id: expect.stringMatching(/./), type: "replace", takeId, startSeconds: 10, endSeconds: 14, replacementDurationSeconds, deltaSeconds,
      });
      expect(save.mock.calls).toEqual([[edit]]);
      expect(a.snapshot()).toMatchObject({ mode: "candidate", committed: edit, saving: false, error: null, canUndo: true, canRedo: false });
    }
  });

  it("saves whole milliseconds, without the noise of subtracting them", async () => {
    const save = saves();
    const a = audition(save, {
      selection: { startSeconds: 10.2, endSeconds: 14.30004 },
      candidates: [{ id: "same", durationSeconds: 4.1 }, { id: "decoded", durationSeconds: 5.4826666 }],
    });
    a.selectCandidate("same");
    // 4.1 - (14.3 - 10.2) is a hair under 0, which must not be saved as -0 either.
    expect(await a.commit()).toMatchObject({ startSeconds: 10.2, endSeconds: 14.3, replacementDurationSeconds: 4.1, deltaSeconds: 0 });
    a.selectCandidate("decoded");
    expect(await a.commit()).toMatchObject({ replacementDurationSeconds: 5.483, deltaSeconds: 1.383 });
  });

  it("saves nothing without a take, or when the take is already in force", async () => {
    const save = saves();
    const a = audition(save);
    a.setMode("candidate");
    expect(await a.commit()).toBeNull();
    expect(save).not.toHaveBeenCalled();
    a.selectCandidate("long");
    await a.commit();
    expect(await a.commit()).toBeNull();
    expect(save).toHaveBeenCalledTimes(1);
    a.undo();
    expect(a.snapshot().canUndo).toBe(false); // the second commit left no step of its own
  });

  it("does not commit twice while a save is pending, and stays uncommitted until it lands", async () => {
    const { save, land } = pendingSave();
    const a = audition(save);
    a.selectCandidate("long");
    const first = a.commit();
    expect(await a.commit()).toBeNull();
    a.selectCandidate("short");
    expect(await a.commit()).toBeNull(); // nor with another take
    a.selectCandidate("long");
    expect(a.snapshot()).toMatchObject({ mode: "original", committed: null, saving: true, canUndo: false });
    expect(places(a).after).toEqual([20, 21.5]);
    land();
    expect(await first).toMatchObject({ takeId: "long" });
    expect(save).toHaveBeenCalledTimes(1);
    expect(a.snapshot()).toMatchObject({ mode: "candidate", saving: false, canUndo: true });
    expect(places(a).after).toEqual([23, 24.5]);
    a.undo();
    expect(a.snapshot()).toMatchObject({ committed: null, canUndo: false });
  });

  it("holds undo, redo and restore while a save is pending, so a take is never applied twice", async () => {
    const { save, land } = pendingSave();
    const a = reload(await committed("short"), save);
    a.undo();
    a.selectCandidate("short");
    const again = a.commit();
    expect([a.undo(), a.redo(), a.restoreOriginal()]).toEqual([false, false, false]);
    expect(a.snapshot()).toMatchObject({ committed: null, canUndo: false, canRedo: false });
    land();
    await again;
    expect(takeInForce(a)).toBe("short");
    a.selectCandidate("long");
    const another = a.commit();
    expect(a.undo()).toBe(false);
    expect(a.snapshot()).toMatchObject({ committed: { takeId: "short" }, canUndo: false });
    land();
    await another;
    a.undo();
    a.undo();
    expect(a.snapshot()).toMatchObject({ committed: null, canUndo: false, canRedo: true });
  });

  it("leaves the listener where they went while it was saving", async () => {
    const other = pendingSave();
    const a = audition(other.save);
    a.selectCandidate("long");
    let commit = a.commit();
    a.selectCandidate("short");
    other.land();
    await commit;
    expect(a.snapshot()).toMatchObject({ mode: "original", selectedCandidateId: "short", committed: { takeId: "long" } });

    const original = pendingSave();
    const b = audition(original.save);
    b.selectCandidate("long");
    b.setMode("candidate");
    commit = b.commit();
    b.setMode("original");
    original.land();
    await commit;
    expect(b.snapshot()).toMatchObject({ mode: "original", committed: { takeId: "long" } });
  });

  it("reports a failed save, changes nothing, and can be tried again as the same edit", async () => {
    const save = saves();
    save.mockRejectedValueOnce(new Error("You are offline."));
    const a = audition(save);
    a.selectCandidate("short");
    expect(await a.commit()).toBeNull();
    expect(a.snapshot()).toMatchObject({ mode: "original", committed: null, saving: false, error: "You are offline.", canUndo: false });
    expect(a.otherEdits()).toEqual(otherEdits);

    const retry = a.commit();
    expect(a.snapshot()).toMatchObject({ saving: true, error: null });
    expect(await retry).toMatchObject({ takeId: "short", deltaSeconds: -1.5 });
    expect(a.snapshot()).toMatchObject({ error: null, canUndo: true });
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1]).toEqual(save.mock.calls[0]); // the first may have arrived after all
  });

  it("keeps the take in force, and its undo step, when saving another one fails", async () => {
    const { save, fail } = pendingSave();
    const a = reload(await committed("long"), save);
    a.selectCandidate("short");
    const commit = a.commit();
    expect(a.snapshot()).toMatchObject({ committed: { takeId: "long" }, saving: true, canUndo: false });
    fail("Full.");
    expect(await commit).toBeNull();
    expect(a.snapshot()).toMatchObject({ committed: { takeId: "long" }, saving: false, error: "Full.", canUndo: true, canRedo: false });
    expect(places(a).after).toEqual([23, 24.5]);
    a.undo();
    expect(a.snapshot()).toMatchObject({ committed: null, error: null });
  });

  it("always has something to say about a failure, and drops it when another take is picked", async () => {
    const failures: (() => Promise<void>)[] = [() => Promise.reject(), () => Promise.reject(new Error("")), () => { throw new Error("Not signed in."); }];
    const messages = [];
    for (const save of failures) {
      const a = audition(save);
      a.selectCandidate("short");
      expect(await a.commit()).toBeNull();
      messages.push(a.snapshot().error);
      a.selectCandidate("long");
      expect(a.snapshot()).toMatchObject({ error: null, saving: false });
    }
    expect(messages).toEqual(["The take could not be saved. Try again.", "The take could not be saved. Try again.", "Not signed in."]);
  });
});

describe("the other edits", () => {
  it("move with the end of the passage while a take is in force, and only those after it", async () => {
    const edits = [
      { id: "after", startSeconds: 20, endSeconds: 21.5 }, { id: "before", startSeconds: 2, endSeconds: 3 },
      { id: "up to it", startSeconds: 9, endSeconds: 10 }, { id: "right after it", startSeconds: 14, endSeconds: 14.5 },
      { id: "into it", startSeconds: 9, endSeconds: 11 }, { id: "out of it", startSeconds: 13, endSeconds: 15 }, { id: "around it", startSeconds: 9, endSeconds: 15 },
    ];
    const still = { before: [2, 3], "up to it": [9, 10], "into it": [9, 11], "out of it": [13, 15], "around it": [9, 15] };
    expect(places(await committed("short", { otherEdits: edits }))).toEqual({ ...still, "right after it": [12.5, 13], after: [18.5, 20] });
    expect(places(await committed("long", { otherEdits: edits }))).toEqual({ ...still, "right after it": [17, 17.5], after: [23, 24.5] });
    expect(places(await committed("same", { otherEdits: edits }))).toEqual({ ...still, "right after it": [14, 14.5], after: [20, 21.5] });
  });

  it("count as after the passage when they start at its end to the millisecond", async () => {
    const touching = [{ id: "a hair early", startSeconds: 13.9997, endSeconds: 15 }];
    expect(places(await committed("long", { otherEdits: touching }))).toEqual({ "a hair early": [17, 18] });
    const dragged = { startSeconds: 10, endSeconds: 14.0004 }; // as a pointer leaves it
    expect(places(await committed("long", { selection: dragged, otherEdits: [{ id: "cut", startSeconds: 14, endSeconds: 15 }] }))).toEqual({ cut: [17, 18] });
  });

  it("go back exactly where they were, however often a take is taken back", async () => {
    const drifting = [{ id: "cut", startSeconds: 14.7, endSeconds: 14.900049 }];
    const a = await committed("odd", { otherEdits: drifting, candidates: [{ id: "odd", durationSeconds: 4.1 }] });
    for (let n = 0; n < 50; n++) {
      expect(places(a)).toEqual({ cut: [14.8, 15] });
      a.undo();
      expect(a.otherEdits()).toEqual(drifting);
      a.redo();
    }
  });

  it("move from where they were at first when another take is committed, not from where the last one put them", async () => {
    const a = await committed("long");
    a.selectCandidate("short");
    await a.commit();
    expect(places(a)).toEqual({ before: [2, 3], after: [18.5, 20] });
  });

  it("are optional, and keep whatever else the page put on them", async () => {
    expect(new TakeAudition({ save: saves() }, { selection, candidates }).otherEdits()).toEqual([]);
    const cut = { id: "cut", startSeconds: 20, endSeconds: 21, type: "cut" };
    expect((await committed("long", { otherEdits: [cut] })).otherEdits()).toEqual([{ ...cut, startSeconds: 23, endSeconds: 24 }]);
  });
});

describe("undo, redo and restoring the original", () => {
  it("take the edit back and put it back, without saving again", async () => {
    const save = saves();
    const a = audition(save);
    a.selectCandidate("long");
    a.seek(12);
    const edit = await a.commit();
    expect(a.undo()).toBe(true);
    expect(a.snapshot()).toMatchObject({ mode: "original", committed: null, selectedCandidateId: "long", canUndo: false, canRedo: true });
    expect(a.otherEdits()).toEqual(otherEdits);
    a.selectCandidate("short");
    expect(a.redo()).toBe(true);
    expect(a.snapshot()).toMatchObject({ mode: "candidate", committed: edit, selectedCandidateId: "long", canUndo: true, canRedo: false });
    expect(places(a).after).toEqual([23, 24.5]);
    expect(a.originalTimeSeconds()).toBe(12);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("do nothing when there is nothing to take back or put back", async () => {
    const a = audition();
    a.selectCandidate("long");
    a.setMode("candidate");
    expect([a.undo(), a.redo()]).toEqual([false, false]);
    expect(mode(a)).toBe("candidate");
    const b = await committed("long");
    expect(b.redo()).toBe(false);
    expect(takeInForce(b)).toBe("long");
  });

  it("step through takes committed one after another, as one edit of the passage", async () => {
    const save = saves();
    const a = audition(save);
    for (const id of ["short", "long"]) { a.selectCandidate(id); await a.commit(); }
    const [[first], [second]] = save.mock.calls as [[ReplaceEdit], [ReplaceEdit]];
    expect(second.id).toBe(first.id); // stored under one id, so the passage never has two replacements
    a.undo();
    expect(a.snapshot()).toMatchObject({ mode: "candidate", committed: first, selectedCandidateId: "short" });
    a.undo();
    expect(a.snapshot()).toMatchObject({ mode: "original", committed: null });
    expect([a.redo(), a.redo(), a.redo()]).toEqual([true, true, false]);
    expect(a.snapshot()).toMatchObject({ committed: second, selectedCandidateId: "long" });
  });

  it("restores the original at once after several commits, and can still redo them", async () => {
    const a = await committed("short");
    a.selectCandidate("long");
    await a.commit();
    expect(a.restoreOriginal()).toBe(true);
    expect(a.snapshot()).toMatchObject({ mode: "original", committed: null, canUndo: false, canRedo: true });
    expect(a.otherEdits()).toEqual(otherEdits);
    a.redo();
    expect(takeInForce(a)).toBe("short");
  });

  it("switches to the original on restore even when no take was committed", () => {
    const a = audition();
    a.setMode("candidate");
    a.restoreOriginal();
    expect(a.snapshot()).toMatchObject({ mode: "original", canUndo: false, canRedo: false });
  });

  it("forgets what was undone once another take is committed, and saves a take again after an undo", async () => {
    const save = saves();
    const a = reload(await committed("short"), save);
    a.undo();
    a.selectCandidate("long");
    await a.commit();
    expect(a.redo()).toBe(false);
    a.undo();
    expect(a.snapshot().committed).toBeNull();
    a.selectCandidate("long");
    expect(await a.commit()).toMatchObject({ takeId: "long" });
    expect(save).toHaveBeenCalledTimes(2);
  });
});

describe("after a reload", () => {
  it("is where it was, and the original can be restored", async () => {
    const a = await committed("long", { candidates: [{ id: "long", durationSeconds: 7, status: "ready" }] });
    a.seek(12.345678);
    a.setLevels({ originalDb: -2, candidateDb: 1.5 });
    const b = reload(a);
    expect(b.snapshot()).toEqual(a.snapshot());
    expect(b.snapshot().candidates[0]?.status).toBe("ready");
    expect(b.waveformSelection()).toEqual(selection);
    expect(b.candidateTimeSeconds()).toBe(a.candidateTimeSeconds());
    expect(places(b).after).toEqual([23, 24.5]);

    expect(b.restoreOriginal()).toBe(true);
    expect(b.snapshot()).toMatchObject({ mode: "original", committed: null });
    expect(b.otherEdits()).toEqual(otherEdits);
    expect(takeInForce(a)).toBe("long"); // the two share nothing
  });

  it("still undoes, and still redoes what was undone before", async () => {
    const a = reload(await committed("short"));
    expect(a.undo()).toBe(true);
    const b = reload(a);
    expect(b.snapshot()).toMatchObject({ mode: "original", committed: null, canUndo: false, canRedo: true });
    expect(b.redo()).toBe(true);
    expect(places(b).after).toEqual([18.5, 20]);
  });

  it("commits through the save it is given then", async () => {
    const before = saves();
    const now = saves();
    const a = audition(before);
    a.selectCandidate("same");
    const b = reload(a, now);
    expect(await b.commit()).toMatchObject({ takeId: "same" });
    expect([before.mock.calls.length, now.mock.calls.length]).toEqual([0, 1]);
  });

  it("does not count a save that was still pending, and committing again sends the same edit", async () => {
    const { save, land } = pendingSave();
    const a = audition(save);
    a.selectCandidate("long");
    const pending = a.commit();
    const now = saves();
    const b = reload(a, now);
    expect(b.snapshot()).toMatchObject({ committed: null, saving: false, error: null });
    await b.commit();
    expect(now.mock.calls).toEqual(save.mock.calls);
    land();
    await pending;
  });

  it("refuses anything but a saved audition", () => {
    const deps = { save: saves() };
    for (const json of ["", "not json", "null", "[]", "{}", JSON.stringify({ ...JSON.parse(audition().serialize()), version: 2 }), '{"version":1}']) {
      expect(() => TakeAudition.deserialize(json, deps)).toThrow();
    }
  });
});

it("takes in and hands out copies", async () => {
  const input = structuredClone({ selection, candidates, otherEdits });
  const save = vi.fn(async (edit: ReplaceEdit) => { edit.deltaSeconds = 99; });
  const a = new TakeAudition({ save }, input);
  input.selection.endSeconds = 99;
  input.candidates[2]!.durationSeconds = 99;
  input.otherEdits.length = 0;
  a.selectCandidate("long");
  const edit = await a.commit();
  const expected = structuredClone(a.snapshot());
  expect(expected.committed).toMatchObject({ endSeconds: 14, replacementDurationSeconds: 7, deltaSeconds: 3 });

  edit!.takeId = "changed";
  a.waveformSelection().startSeconds = 99;
  a.otherEdits()[0]!.startSeconds = 99;
  const snapshot = a.snapshot();
  snapshot.committed!.takeId = "changed";
  snapshot.levels.originalDb = 99;
  snapshot.candidates.length = 0;
  expect(a.snapshot()).toEqual(expected);
  expect(a.waveformSelection()).toEqual(selection);
  expect(places(a)).toEqual({ before: [2, 3], after: [23, 24.5] });
});
