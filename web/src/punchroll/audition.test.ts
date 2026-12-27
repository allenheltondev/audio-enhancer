import { describe, expect, it, vi } from "vitest";
import { TakeAudition, type AuditionInput, type AuditionMode, type Edit } from "./audition";

// A 4 s passage, takes shorter than it, as long and longer, and edits on either side, two of them touching it.
const input: AuditionInput = {
  selection: { startSeconds: 10, endSeconds: 14 },
  candidates: [
    { id: "short", durationSeconds: 2.5, status: "ready" },
    { id: "same", durationSeconds: 4 },
    { id: "long", durationSeconds: 7 },
  ],
  otherEdits: [
    { id: "after", startSeconds: 20, endSeconds: 21 },
    { id: "before", startSeconds: 2, endSeconds: 3 },
    { id: "up to it", startSeconds: 9, endSeconds: 10 },
    { id: "right after it", startSeconds: 14, endSeconds: 14.5 },
  ],
};
const TAKES = [
  { take: "short", duration: 2.5, delta: -1.5 },
  { take: "same", duration: 4, delta: 0 },
  { take: "long", duration: 7, delta: 3 },
];
/** Where the other edits start with a take in place that makes the recording `delta` longer. */
const shifted = (delta: number) => ({ after: 20 + delta, before: 2, "up to it": 9, "right after it": 14 + delta });
const starts = (audition: TakeAudition) => Object.fromEntries(audition.otherEdits().map((edit) => [edit.id, edit.startSeconds]));

const saving = () => vi.fn(async (_edit: Edit) => {});
/** A save that stays in flight until the test says how it went. */
function heldSave() {
  const held: { resolve(): void; reject(error: unknown): void }[] = [];
  const save = vi.fn((_edit: Edit) => new Promise<void>((resolve, reject) => { held.push({ resolve, reject }); }));
  return { save, land: () => held.at(-1)!.resolve(), fail: (error: unknown) => held.at(-1)!.reject(error) };
}

/** An audition with this take selected, if one is named. */
function open(take?: string, save: (edit: Edit) => Promise<void> = saving(), from = input) {
  const audition = new TakeAudition({ save }, from);
  if (take) audition.selectCandidate(take);
  return audition;
}
/** An audition with this take listened to and committed. */
async function committed(take: string, save = saving(), from = input) {
  const audition = open(take, save, from);
  audition.setMode("candidate");
  await audition.commit();
  return audition;
}
/** What a reload sees. */
const reload = (audition: TakeAudition, save = saving()) => TakeAudition.deserialize(audition.serialize(), { save });

describe("listening", () => {
  it("switches sides without moving the playhead", () => {
    const audition = open("short");
    const hears = (mode: AuditionMode, at: number, take: number) => {
      expect(audition.snapshot()).toMatchObject({ mode, playheadSeconds: at });
      expect([audition.originalTimeSeconds(), audition.candidateTimeSeconds()]).toEqual([at, take]);
    };
    for (const [at, take] of [[0, 0], [9.5, 0], [10, 0], [11.25, 1.25], [13.5, 2.5], [30, 2.5]] as const) {
      audition.seek(at);
      hears("original", at, take);
      audition.toggleMode();
      hears("candidate", at, take);
      audition.toggleMode();
      hears("original", at, take);
      audition.setMode("candidate");
      hears("candidate", at, take);
      audition.setMode("original");
      hears("original", at, take);
    }
  });

  it.each(TAKES)("plays the $take take from the start of the selection, and holds it at either end", ({ take, duration }) => {
    const audition = open(take);
    const at = (seconds: number) => { audition.seek(seconds); return audition.candidateTimeSeconds(); };
    expect([at(0), at(9.99), at(10)]).toEqual([0, 0, 0]);
    expect(at(11.25)).toBe(1.25);
    expect([at(10 + duration), at(10 + duration + 0.5), at(500)]).toEqual([duration, duration, duration]);
  });

  it("follows the take that is selected, and is at 0 with none", () => {
    const audition = open();
    audition.seek(16);
    expect([audition.selectedCandidateId(), audition.candidateTimeSeconds()]).toEqual([null, 0]);
    audition.selectCandidate("short");
    expect([audition.selectedCandidateId(), audition.candidateTimeSeconds()]).toEqual(["short", 2.5]);
    audition.selectCandidate("long");
    expect([audition.selectedCandidateId(), audition.candidateTimeSeconds()]).toEqual(["long", 6]);
  });

  it("refuses a take it was not given, and keeps the one selected", () => {
    const audition = open("same");
    expect(() => audition.selectCandidate("nope")).toThrow("Unknown candidate: nope");
    expect(audition.selectedCandidateId()).toBe("same");
  });

  it("marks the same source passage on the waveform whatever is heard or in place", async () => {
    const audition = open("long");
    const marked = [audition.waveformSelection()];
    audition.setMode("candidate");
    audition.seek(12);
    marked.push(audition.waveformSelection());
    await audition.commit();
    marked.push(audition.waveformSelection());
    audition.undo();
    marked.push(audition.waveformSelection());
    expect(marked).toEqual(Array(4).fill({ startSeconds: 10, endSeconds: 14 }));
  });

  it("sets the level of each side on its own", () => {
    const audition = open();
    const levels = () => audition.snapshot().levels;
    expect(levels()).toEqual({ originalDb: 0, candidateDb: 0 });
    audition.setLevels({ candidateDb: -3 });
    expect(levels()).toEqual({ originalDb: 0, candidateDb: -3 });
    audition.setLevels({ originalDb: 2, candidateDb: undefined });
    audition.toggleMode();
    expect(levels()).toEqual({ originalDb: 2, candidateDb: -3 });
    audition.setLevels({ originalDb: 0, candidateDb: 1.5 });
    expect(levels()).toEqual({ originalDb: 0, candidateDb: 1.5 });
  });

  it("starts at the selection, never goes before the recording and ignores what is not a number", () => {
    const audition = open();
    expect(audition.originalTimeSeconds()).toBe(10);
    audition.seek(-4);
    expect(audition.originalTimeSeconds()).toBe(0);
    audition.seek(12);
    audition.seek(NaN);
    expect(audition.originalTimeSeconds()).toBe(12);
    audition.setLevels({ originalDb: NaN, candidateDb: 4 });
    expect(audition.snapshot().levels).toEqual({ originalDb: 0, candidateDb: 4 });
  });
});

describe("committing", () => {
  it.each(TAKES)("saves exactly one edit for the $take take", async ({ take, duration, delta }) => {
    const save = saving();
    const audition = open(take, save);
    const edit = await audition.commit();
    expect(edit).toEqual({
      id: expect.stringMatching(/./), type: "replace", takeId: take, startSeconds: 10, endSeconds: 14,
      replacementDurationSeconds: duration, deltaSeconds: delta,
    });
    expect(save.mock.calls).toEqual([[edit]]);
    expect(audition.snapshot()).toMatchObject({ committed: true, edit, pending: false, error: null, canUndo: true, canRedo: false });
    expect(starts(audition)).toEqual(shifted(delta));
  });

  it("puts the take in place only when the save lands, and saves it once however often it is asked to", async () => {
    const { save, land } = heldSave();
    const audition = open("long", save);
    const first = audition.commit();
    expect(audition.snapshot()).toMatchObject({ pending: true, committed: false, edit: null });
    expect(starts(audition)).toEqual(shifted(0));
    expect(await audition.commit()).toBeNull();
    audition.selectCandidate("short");
    expect(await audition.commit()).toBeNull();
    land();
    expect(await first).toMatchObject({ takeId: "long" });
    expect(audition.snapshot()).toMatchObject({ pending: false, committed: true });
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("commits the take it was asked to, and leaves alone what is picked while that is saved", async () => {
    const { save, land } = heldSave();
    const audition = open("long", save);
    audition.setMode("candidate");
    const saved = audition.commit();
    audition.selectCandidate("short");
    audition.setMode("original");
    audition.seek(17);
    land();
    await saved;
    expect(audition.snapshot()).toMatchObject({ edit: { takeId: "long", deltaSeconds: 3 }, selectedCandidateId: "short", mode: "original", playheadSeconds: 17 });
    expect(starts(audition)).toEqual(shifted(3));
  });

  it("commits nothing with no take selected, or with the selected one in place already", async () => {
    const save = saving();
    const audition = open(undefined, save);
    expect(await audition.commit()).toBeNull();
    expect(save).not.toHaveBeenCalled();
    audition.selectCandidate("long");
    await audition.commit();
    expect(await audition.commit()).toBeNull();
    expect(save).toHaveBeenCalledTimes(1);
    expect(audition.snapshot().committed).toBe(true);
  });

  it("surfaces a failed save, stays uncommitted and can be retried", async () => {
    const save = saving().mockRejectedValueOnce(new Error("You're offline."));
    const audition = open("long", save);
    expect(await audition.commit()).toBeNull();
    expect(audition.snapshot()).toMatchObject({ error: "You're offline.", committed: false, edit: null, pending: false, canUndo: false, canRedo: false });
    expect(starts(audition)).toEqual(shifted(0));

    const retry = audition.commit();
    expect(audition.snapshot()).toMatchObject({ error: null, pending: true });
    expect(await retry).toMatchObject({ takeId: "long" });
    expect(audition.snapshot()).toMatchObject({ error: null, committed: true });
    // The first save may have got through before it failed: the retry has to overwrite it, not add to it.
    expect(save.mock.calls[1]).toEqual(save.mock.calls[0]);
  });

  it("has an error to show however the save fails", async () => {
    const errorOf = async (save: () => Promise<void>) => {
      const audition = open("same", save);
      expect(await audition.commit()).toBeNull();
      return audition.snapshot().error;
    };
    expect(await errorOf(() => { throw new Error("Not signed in."); })).toBe("Not signed in.");
    expect(await errorOf(() => Promise.reject("refused"))).toBe("refused");
    expect(await errorOf(() => Promise.reject())).toBe("The take could not be saved.");
    expect(await errorOf(() => Promise.reject(new Error()))).toBe("The take could not be saved.");
  });

  it("replaces the take in place with another one, as the same edit", async () => {
    const save = saving();
    const audition = await committed("long", save);
    audition.selectCandidate("short");
    expect(starts(audition)).toEqual(shifted(3)); // selecting is not committing
    expect(await audition.commit()).toMatchObject({ takeId: "short", deltaSeconds: -1.5 });
    expect(starts(audition)).toEqual(shifted(-1.5)); // from the original, not on top of the first take
    expect(save.mock.calls[1]![0].id).toBe(save.mock.calls[0]![0].id);
    audition.undo();
    expect(audition.snapshot()).toMatchObject({ mode: "original", committed: false });
    expect(starts(audition)).toEqual(shifted(0));
  });

  it("keeps the take in place when saving another one fails", async () => {
    const save = saving();
    const audition = await committed("long", save);
    save.mockRejectedValueOnce(new Error("offline"));
    audition.selectCandidate("short");
    expect(await audition.commit()).toBeNull();
    expect(audition.snapshot()).toMatchObject({ error: "offline", committed: true, edit: { takeId: "long" }, canUndo: true });
    expect(starts(audition)).toEqual(shifted(3));
  });
});

describe("other edits", () => {
  it("keep their order, length and anything else they carry", async () => {
    const pause = { id: "pause", startSeconds: 30, endSeconds: 30, label: "Added pause" };
    const audition = await committed("long", saving(), { ...input, otherEdits: [...input.otherEdits!, pause] });
    expect(audition.otherEdits()).toEqual([
      { id: "after", startSeconds: 23, endSeconds: 24 }, { id: "before", startSeconds: 2, endSeconds: 3 },
      { id: "up to it", startSeconds: 9, endSeconds: 10 }, { id: "right after it", startSeconds: 17, endSeconds: 17.5 },
      { ...pause, startSeconds: 33, endSeconds: 33 },
    ]);
    expect((await committed("long", saving(), { ...input, otherEdits: undefined })).otherEdits()).toEqual([]);
  });

  it("stay where they are when they overlap the selection", async () => {
    const otherEdits = [
      { id: "inside", startSeconds: 11, endSeconds: 12 }, { id: "over its start", startSeconds: 8, endSeconds: 11 },
      { id: "over its end", startSeconds: 13, endSeconds: 16 }, { id: "around it", startSeconds: 5, endSeconds: 20 },
    ];
    expect((await committed("long", saving(), { ...input, otherEdits })).otherEdits()).toEqual(otherEdits);
  });

  it("are after the selection when only rounding puts their start inside it", async () => {
    const at = 10.1 + 0.2;
    expect(at).toBeLessThan(10.3);
    const audition = await committed("same", saving(), {
      ...input, selection: { startSeconds: 10, endSeconds: 10.3 }, otherEdits: [{ id: "next", startSeconds: at, endSeconds: 11 }],
    });
    expect(audition.otherEdits()[0]!.startSeconds).toBeCloseTo(14);
  });

  it("come back to exactly where they were, however often a take goes in and out", async () => {
    const otherEdits = Array.from({ length: 50 }, (_, i) => ({ id: `e${i}`, startSeconds: 14.7 + i * 0.1, endSeconds: 14.77 + i * 0.1 }));
    const audition = open(undefined, saving(), {
      selection: { startSeconds: 10.1, endSeconds: 14.7 }, candidates: [{ id: "a", durationSeconds: 5.37 }, { id: "b", durationSeconds: 1.13 }], otherEdits,
    });
    for (const take of ["a", "b", "a"]) {
      audition.selectCandidate(take);
      await audition.commit();
      expect(audition.otherEdits()).not.toEqual(otherEdits);
      audition.undo();
      audition.redo();
      audition.undo();
      expect(audition.otherEdits()).toEqual(otherEdits);
    }
  });
});

describe("undo, redo and restoring the original", () => {
  it.each(TAKES)("takes the $take take out and puts it back, without saving or moving the playhead", async ({ take, delta }) => {
    const save = saving();
    const audition = await committed(take, save);
    const { edit } = audition.snapshot();
    audition.seek(12.5);
    audition.undo();
    expect(audition.snapshot()).toMatchObject({ mode: "original", committed: false, edit: null, canUndo: false, canRedo: true, playheadSeconds: 12.5 });
    expect(starts(audition)).toEqual(shifted(0));
    audition.redo();
    expect(audition.snapshot()).toMatchObject({ mode: "candidate", committed: true, edit, canUndo: true, canRedo: false, playheadSeconds: 12.5 });
    expect(starts(audition)).toEqual(shifted(delta));
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("changes nothing when there is nothing to undo or redo", async () => {
    const audition = open("long");
    audition.setMode("candidate");
    const before = audition.snapshot();
    audition.undo();
    audition.redo();
    expect(audition.snapshot()).toEqual(before);
    await audition.commit();
    const after = audition.snapshot();
    audition.redo();
    expect(audition.snapshot()).toEqual(after);
  });

  it("redoes the take that was undone, even with another one selected since", async () => {
    const audition = await committed("long");
    audition.undo();
    audition.selectCandidate("short");
    audition.redo();
    expect(audition.snapshot()).toMatchObject({ edit: { takeId: "long" }, selectedCandidateId: "long", mode: "candidate" });
    expect(starts(audition)).toEqual(shifted(3));
  });

  it("forgets the take that was undone once another one is committed, not before", async () => {
    const save = saving();
    const audition = await committed("long", save);
    audition.undo();
    audition.selectCandidate("short");
    save.mockRejectedValueOnce(new Error("offline"));
    await audition.commit();
    expect(audition.snapshot().canRedo).toBe(true);
    await audition.commit();
    expect(audition.snapshot()).toMatchObject({ edit: { takeId: "short" }, canRedo: false });
    audition.undo();
    audition.redo();
    expect(audition.snapshot().edit).toMatchObject({ takeId: "short" });
  });

  it.each(["in place", "undone"])("waits for a save in flight, with another take %s", async (other) => {
    const { save, land } = heldSave();
    const audition = open("long", save);
    let saved = audition.commit();
    land();
    await saved;
    if (other === "undone") audition.undo();
    audition.selectCandidate("short");
    audition.setMode("candidate");
    saved = audition.commit();
    const before = audition.snapshot();
    expect(before).toMatchObject({ pending: true, committed: other === "in place", canUndo: false, canRedo: false });
    audition.undo();
    audition.redo();
    audition.restoreOriginal();
    expect(audition.snapshot()).toEqual(before);
    land();
    await saved;
    expect(audition.snapshot()).toMatchObject({ committed: true, edit: { takeId: "short" }, canUndo: true, canRedo: false });
  });

  it("restores the original whether or not a take is in place, and redo puts back one that was", async () => {
    const audition = await committed("long");
    audition.restoreOriginal();
    expect(audition.snapshot()).toMatchObject({ mode: "original", committed: false, edit: null });
    expect(starts(audition)).toEqual(shifted(0));
    audition.setMode("candidate");
    audition.restoreOriginal();
    expect(audition.snapshot()).toMatchObject({ mode: "original", committed: false, canRedo: true });
    audition.redo();
    expect(starts(audition)).toEqual(shifted(3));
  });
});

describe("after a reload", () => {
  it.each(TAKES)("the $take take is still in place, and the original can be restored", async ({ take, delta }) => {
    const audition = await committed(take);
    audition.seek(11.5);
    audition.setLevels({ originalDb: -2, candidateDb: 1 });
    for (const back of ["restoreOriginal", "undo"] as const) {
      const save = saving();
      const again = reload(reload(audition), save);
      expect(again.snapshot()).toEqual(audition.snapshot());
      expect(again.waveformSelection()).toEqual({ startSeconds: 10, endSeconds: 14 });
      expect(starts(again)).toEqual(shifted(delta)); // once, not again on every reload
      again[back]();
      expect(again.snapshot()).toMatchObject({ mode: "original", committed: false, edit: null });
      expect(again.otherEdits()).toEqual(input.otherEdits);
      again.redo();
      expect(again.snapshot().edit).toEqual(audition.snapshot().edit);
      expect(starts(again)).toEqual(shifted(delta));
      expect(save).not.toHaveBeenCalled();
    }
  });

  it("an undone take can still be redone", async () => {
    const audition = await committed("long");
    audition.undo();
    const again = reload(audition);
    expect(again.snapshot()).toEqual(audition.snapshot());
    again.redo();
    expect(again.snapshot().edit).toMatchObject({ takeId: "long", deltaSeconds: 3 });
  });

  it("an audition with nothing committed carries on", async () => {
    const save = saving();
    const again = reload(open(), save);
    expect(again.snapshot()).toEqual(open().snapshot());
    expect(again.snapshot().candidates).toEqual(input.candidates);
    again.selectCandidate("short");
    expect(await again.commit()).toMatchObject({ takeId: "short" });
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("a save that was in flight or had failed is not committed, and can be made again", async () => {
    const { save, land, fail } = heldSave();
    const audition = open("long", save);
    const first = audition.commit();
    const inFlight = audition.serialize();
    fail(new Error("offline"));
    await first;
    for (const json of [inFlight, audition.serialize()]) {
      const again = TakeAudition.deserialize(json, { save });
      expect(again.snapshot()).toMatchObject({ pending: false, committed: false, error: null, selectedCandidateId: "long" });
      expect(starts(again)).toEqual(shifted(0));
      const saved = again.commit();
      land();
      expect(await saved).toMatchObject({ takeId: "long" });
    }
    expect(new Set(save.mock.calls.map(([edit]) => edit.id)).size).toBe(1);
  });

  it("refuses what is not a saved audition", () => {
    const deps = { save: saving() };
    expect(() => TakeAudition.deserialize("{", deps)).toThrow(SyntaxError);
    const gone = JSON.stringify({ ...JSON.parse(open().serialize()), selectedCandidateId: "gone" });
    expect(() => TakeAudition.deserialize(gone, deps)).toThrow("Unknown candidate: gone");
  });
});

it("refuses a selection or a take with no usable length", () => {
  for (const [startSeconds, endSeconds] of [[14, 10], [10, 10], [-1, 4], [NaN, 4], [0, Infinity]] as const) {
    expect(() => open(undefined, saving(), { ...input, selection: { startSeconds, endSeconds } })).toThrow(RangeError);
  }
  for (const durationSeconds of [NaN, Infinity, -1]) {
    const candidates = [...input.candidates, { id: "loading", durationSeconds }];
    expect(() => open(undefined, saving(), { ...input, candidates })).toThrow("Take loading has no usable duration");
  }
});

it("hands out and takes in copies", async () => {
  const given = {
    selection: { ...input.selection }, candidates: input.candidates.map((take) => ({ ...take })), otherEdits: input.otherEdits!.map((edit) => ({ ...edit })),
  };
  const audition = open("long", async (edit) => { edit.deltaSeconds = 99; }, given);
  given.selection.startSeconds = 99;
  given.candidates[2]!.durationSeconds = 99;
  given.otherEdits[0]!.startSeconds = 99;
  (await audition.commit())!.deltaSeconds = 99;
  const before = audition.serialize();
  const snapshot = audition.snapshot();
  snapshot.edit!.deltaSeconds = 99;
  snapshot.levels.originalDb = 99;
  snapshot.candidates[0]!.durationSeconds = 99;
  audition.waveformSelection().startSeconds = 99;
  audition.otherEdits()[0]!.startSeconds = 99;
  expect(audition.serialize()).toBe(before);
  expect(audition.snapshot().edit).toMatchObject({ startSeconds: 10, deltaSeconds: 3 });
  expect(starts(audition)).toEqual(shifted(3));
});
