import { describe, expect, it, vi } from "vitest";
import { TakeAudition, type AuditionInput, type Edit } from "./audition";

// A 2 s selection, with takes shorter than it, as long, and longer.
const SELECTION = { startSeconds: 10, endSeconds: 12 };
const TAKES = [{ id: "short", durationSeconds: 1.25 }, { id: "same", durationSeconds: 2 }, { id: "long", durationSeconds: 5.5, status: "ready" }];
const OTHERS = [
  { id: "before", startSeconds: 2, endSeconds: 3 },
  { id: "touching its start", startSeconds: 8, endSeconds: 10 },
  { id: "touching its end", startSeconds: 12, endSeconds: 13 },
  { id: "after", startSeconds: 20, endSeconds: 21.5 },
];
const DELTAS = [["short", -0.75], ["same", 0], ["long", 3.5]] as const;

function make(input: Partial<AuditionInput> = {}, onSave: (edit: Edit) => Promise<void> = async () => {}) {
  const save = vi.fn(onSave);
  return { audition: new TakeAudition({ save }, { selection: SELECTION, candidates: TAKES, otherEdits: OTHERS, ...input }), save };
}

/** An audition with this take committed. */
async function committed(id: string, input?: Partial<AuditionInput>) {
  const made = make(input);
  made.audition.selectCandidate(id);
  const edit = await made.audition.commit();
  return { ...made, edit: edit! };
}

/** An audition whose saves land or fail when told to: settle the latest one. */
function held(input?: Partial<AuditionInput>) {
  let land!: () => void;
  let fail!: (error: unknown) => void;
  const made = make(input, () => new Promise<void>((resolve, reject) => { land = resolve; fail = reject; }));
  return { ...made, land: () => land(), fail: (error: unknown) => fail(error) };
}

/** What a page reload does: everything goes through JSON, with a new save. */
function reload(audition: TakeAudition) {
  const save = vi.fn(async (_edit: Edit) => {});
  return { audition: TakeAudition.deserialize(audition.serialize(), { save }), save };
}

const starts = (audition: TakeAudition) => audition.otherEdits().map((edit) => edit.startSeconds);

describe("switching and seeking", () => {
  it("starts on the original, at the start of the selection", () => {
    const { audition } = make();
    expect(audition.snapshot()).toMatchObject({ mode: "original", playheadSeconds: 10, committed: null, pending: false, error: null });
  });
  it("never moves the playhead by switching sides or takes", () => {
    const { audition } = make();
    audition.selectCandidate("long");
    audition.seek(11.5);
    const places = () => [audition.originalTimeSeconds(), audition.candidateTimeSeconds(), audition.snapshot().playheadSeconds];
    expect(places()).toEqual([11.5, 1.5, 11.5]);
    audition.setMode("candidate");
    expect(audition.snapshot().mode).toBe("candidate");
    expect(places()).toEqual([11.5, 1.5, 11.5]);
    audition.toggleMode();
    expect(audition.snapshot().mode).toBe("original");
    audition.toggleMode();
    expect(audition.snapshot().mode).toBe("candidate");
    expect(places()).toEqual([11.5, 1.5, 11.5]);
    // Past the end of a shorter take, and back again in a longer one.
    audition.selectCandidate("short");
    expect(places()).toEqual([11.5, 1.25, 11.5]);
    audition.selectCandidate("long");
    expect(places()).toEqual([11.5, 1.5, 11.5]);
  });
  it.each(TAKES)("keeps the place in the $id take ($durationSeconds s) between its start and its end", ({ id, durationSeconds }) => {
    const { audition } = make();
    audition.selectCandidate(id);
    const placeAt = (source: number) => { audition.seek(source); return audition.candidateTimeSeconds(); };
    expect(placeAt(4)).toBe(0);
    expect(placeAt(10)).toBe(0);
    expect(placeAt(10.5)).toBe(0.5);
    expect(placeAt(10 + durationSeconds)).toBe(durationSeconds);
    expect(placeAt(60)).toBe(durationSeconds);
    expect(audition.originalTimeSeconds()).toBe(60);
  });
  it("stays inside the recording, and ignores a place that is not a number", () => {
    const { audition } = make();
    audition.seek(-3);
    expect(audition.originalTimeSeconds()).toBe(0);
    audition.seek(11);
    audition.seek(NaN);
    audition.seek(Infinity);
    expect(audition.originalTimeSeconds()).toBe(11);
  });
  it.each(TAKES)("marks the same range of the source with the $id take, heard and committed", async ({ id }) => {
    const { audition } = make();
    expect(audition.waveformSelection()).toEqual(SELECTION);
    audition.selectCandidate(id);
    audition.setMode("candidate");
    audition.seek(15);
    expect(audition.waveformSelection()).toEqual(SELECTION);
    await audition.commit();
    expect(audition.waveformSelection()).toEqual(SELECTION);
    audition.undo();
    expect(audition.waveformSelection()).toEqual(SELECTION);
  });
});

describe("choosing a take", () => {
  it("has none selected at first, so there is nothing to hear or commit", async () => {
    const { audition, save } = make();
    expect(audition.selectedCandidateId()).toBeNull();
    audition.seek(11);
    expect(audition.candidateTimeSeconds()).toBe(0);
    expect(await audition.commit()).toBeNull();
    expect(save).not.toHaveBeenCalled();
    expect(audition.snapshot()).toMatchObject({ mode: "original", pending: false, error: null });
  });
  it("throws for an unknown id and keeps the one it had", () => {
    const { audition } = make();
    expect(() => audition.selectCandidate("nope")).toThrow("Unknown candidate: nope");
    expect(audition.selectedCandidateId()).toBeNull();
    audition.selectCandidate("same");
    expect(() => audition.selectCandidate("")).toThrow("Unknown candidate");
    expect(audition.selectedCandidateId()).toBe("same");
  });
  it("lists the takes with their status", () => {
    const { audition } = make();
    audition.selectCandidate("long");
    expect(audition.snapshot()).toMatchObject({ candidates: TAKES, selectedCandidateId: "long" });
  });
  it("refuses lengths and ranges that could only make a broken edit", () => {
    for (const durationSeconds of [NaN, Infinity, -1]) {
      const { audition } = make({ candidates: [{ id: "a", durationSeconds }] });
      expect(() => audition.selectCandidate("a")).toThrow(RangeError);
      expect(audition.selectedCandidateId()).toBeNull();
    }
    for (const [startSeconds, endSeconds] of [[12, 10], [-1, 2], [NaN, 2], [0, NaN], [0, Infinity]] as const) {
      expect(() => make({ selection: { startSeconds, endSeconds } })).toThrow(RangeError);
    }
  });
});

describe("levels", () => {
  it("are set one side at a time without touching the other", () => {
    const { audition } = make();
    expect(audition.snapshot().levels).toEqual({ originalDb: 0, candidateDb: 0 });
    audition.setLevels({ candidateDb: -6 });
    expect(audition.snapshot().levels).toEqual({ originalDb: 0, candidateDb: -6 });
    audition.setLevels({ originalDb: 3, candidateDb: undefined });
    expect(audition.snapshot().levels).toEqual({ originalDb: 3, candidateDb: -6 });
    audition.toggleMode();
    audition.setLevels({ candidateDb: 0 });
    expect(audition.snapshot().levels).toEqual({ originalDb: 3, candidateDb: 0 });
  });
});

describe("committing", () => {
  it.each(DELTAS)("saves exactly one edit for the %s take, with a delta of %s s", async (id, deltaSeconds) => {
    const { audition, save } = make();
    audition.selectCandidate(id);
    const edit = await audition.commit();
    expect(edit).toEqual({
      id: expect.stringMatching(/./), type: "replace", takeId: id, startSeconds: 10, endSeconds: 12,
      replacementDurationSeconds: TAKES.find((take) => take.id === id)!.durationSeconds, deltaSeconds,
    });
    expect(save.mock.calls).toEqual([[edit]]);
    expect(audition.snapshot()).toMatchObject({ committed: edit, pending: false, error: null, canUndo: true, canRedo: false });
  });
  it("switches to the take, without moving the playhead", async () => {
    const { audition } = make();
    audition.selectCandidate("long");
    audition.seek(11);
    await audition.commit();
    expect(audition.snapshot()).toMatchObject({ mode: "candidate", playheadSeconds: 11 });
  });
  it("saves nothing more until the committed take is undone, whichever is selected", async () => {
    const { audition, save, edit } = await committed("long");
    expect(await audition.commit()).toBeNull();
    audition.selectCandidate("short");
    expect(await audition.commit()).toBeNull();
    expect(save).toHaveBeenCalledTimes(1);
    expect(audition.snapshot().committed).toEqual(edit);
    audition.undo();
    expect(await audition.commit()).toMatchObject({ takeId: "short", deltaSeconds: -0.75 });
    expect(save).toHaveBeenCalledTimes(2);
  });
  it("gives takes and places edits of their own", async () => {
    const ids = [
      (await committed("long")).edit.id, (await committed("short")).edit.id,
      (await committed("long", { selection: { startSeconds: 10, endSeconds: 12.5 } })).edit.id,
      (await committed("long", { selection: { startSeconds: 9.5, endSeconds: 12 } })).edit.id,
    ];
    expect(new Set(ids).size).toBe(4);
  });
  it("is out of reach of what is done to anything passed in or handed out", async () => {
    const selection = { ...SELECTION };
    const candidates = TAKES.map((take) => ({ ...take }));
    const otherEdits = OTHERS.map((edit) => ({ ...edit }));
    const spoil = (record: object | null) => { for (const key of Object.keys(record!)) (record as Record<string, unknown>)[key] = 99; };
    const { audition } = make({ selection, candidates, otherEdits }, async (edit) => spoil(edit));
    [selection, ...candidates, ...otherEdits].forEach(spoil);
    audition.selectCandidate("long");
    const spoilAll = () => {
      const { levels, committed: edit, candidates: takes } = audition.snapshot();
      [levels, ...(edit ? [edit] : []), ...takes, ...audition.otherEdits(), audition.waveformSelection()].forEach(spoil);
    };
    spoilAll();
    spoil(await audition.commit());
    spoilAll();
    expect(audition.snapshot()).toMatchObject({
      candidates: TAKES, levels: { originalDb: 0, candidateDb: 0 }, committed: { takeId: "long", startSeconds: 10, endSeconds: 12, deltaSeconds: 3.5 },
    });
    expect(audition.waveformSelection()).toEqual(SELECTION);
    expect(starts(audition)).toEqual([2, 8, 15.5, 23.5]);
  });
});

describe("a pending save", () => {
  it("commits nothing until it lands", async () => {
    const { audition, land } = held();
    audition.selectCandidate("long");
    const commit = audition.commit();
    expect(audition.snapshot()).toMatchObject({ pending: true, committed: null, error: null, canUndo: false });
    expect(audition.otherEdits()).toEqual(OTHERS);
    land();
    const edit = await commit;
    expect(edit).toMatchObject({ takeId: "long" });
    expect(audition.snapshot()).toMatchObject({ pending: false, committed: edit, canUndo: true });
    expect(starts(audition)).toEqual([2, 8, 15.5, 23.5]);
  });
  it("cannot be doubled by committing again, with the same take or another", async () => {
    const { audition, save, land } = held();
    audition.selectCandidate("long");
    const commit = audition.commit();
    expect(await audition.commit()).toBeNull();
    audition.selectCandidate("short");
    expect(await audition.commit()).toBeNull();
    land();
    await commit;
    expect(save).toHaveBeenCalledTimes(1);
    expect(audition.snapshot().committed).toMatchObject({ takeId: "long" });
  });
  it("cannot be doubled by redoing an earlier take", async () => {
    const { audition, save, land } = held();
    audition.selectCandidate("short");
    const first = audition.commit();
    land();
    await first;
    audition.undo();
    audition.selectCandidate("long");
    const second = audition.commit();
    expect(audition.snapshot().canRedo).toBe(false);
    audition.redo();
    expect(audition.snapshot()).toMatchObject({ committed: null, selectedCandidateId: "long" });
    land();
    await second;
    expect(save).toHaveBeenCalledTimes(2);
    expect(audition.snapshot().committed).toMatchObject({ takeId: "long" });
  });
  it("commits the take it was for, and leaves alone what the listener does meanwhile", async () => {
    const { audition, land } = held();
    audition.selectCandidate("long");
    const commit = audition.commit();
    audition.selectCandidate("short");
    audition.setMode("original");
    audition.seek(11);
    land();
    expect(await commit).toMatchObject({ takeId: "long", deltaSeconds: 3.5 });
    expect(audition.snapshot()).toMatchObject({ mode: "original", selectedCandidateId: "short", playheadSeconds: 11 });
    expect(starts(audition)).toEqual([2, 8, 15.5, 23.5]);
  });
  it("leaves nothing to undo or restore until it lands", async () => {
    const { audition, land } = held();
    audition.selectCandidate("long");
    const commit = audition.commit();
    const before = audition.snapshot();
    audition.undo();
    audition.restoreOriginal();
    expect(audition.snapshot()).toEqual(before);
    land();
    const edit = await commit;
    expect(audition.snapshot().committed).toEqual(edit);
    audition.undo();
    expect(audition.snapshot().committed).toBeNull();
  });
});

describe("a failed save", () => {
  it("says why, commits nothing, and is retried as the same edit", async () => {
    const { audition, save, land, fail } = held();
    audition.selectCandidate("long");
    const first = audition.commit();
    fail(new Error("You're offline."));
    expect(await first).toBeNull();
    expect(audition.snapshot()).toMatchObject({ error: "You're offline.", pending: false, committed: null, canUndo: false });
    expect(audition.otherEdits()).toEqual(OTHERS);

    const second = audition.commit();
    expect(audition.snapshot()).toMatchObject({ error: null, pending: true });
    land();
    const edit = await second;
    expect(audition.snapshot()).toMatchObject({ error: null, pending: false, committed: edit });
    expect(starts(audition)).toEqual([2, 8, 15.5, 23.5]);
    expect(save.mock.calls).toEqual([[edit], [edit]]);
  });
  it("always has something to show, however it failed", async () => {
    const failures: [() => Promise<void>, string][] = [
      [() => { throw new Error("Thrown before it was sent."); }, "Thrown before it was sent."],
      [() => Promise.reject("just text"), "just text"],
      [() => Promise.reject(new Error("")), "The take could not be saved."],
      [() => Promise.reject(), "The take could not be saved."],
    ];
    for (const [save, error] of failures) {
      const { audition } = make({}, save);
      audition.selectCandidate("same");
      expect(await audition.commit()).toBeNull();
      expect(audition.snapshot()).toMatchObject({ error, pending: false, committed: null });
    }
  });
  it("leaves an earlier take to redo, which clears the error", async () => {
    const { audition, land, fail } = held();
    audition.selectCandidate("short");
    const first = audition.commit();
    land();
    const edit = await first;
    audition.undo();
    audition.selectCandidate("long");
    const second = audition.commit();
    fail(new Error("You're offline."));
    await second;
    expect(audition.snapshot()).toMatchObject({ error: "You're offline.", canRedo: true });
    audition.redo();
    expect(audition.snapshot()).toMatchObject({ error: null, committed: edit, selectedCandidateId: "short" });
  });
});

describe("unrelated edits", () => {
  it.each(DELTAS)("after the selection move by the %s take's delta (%s s) while it is committed; those before never do", async (id, delta) => {
    const { audition } = make();
    audition.selectCandidate(id);
    audition.setMode("candidate");
    expect(audition.otherEdits()).toEqual(OTHERS); // auditioning alone moves nothing
    await audition.commit();
    const moved = [OTHERS[0], OTHERS[1], { id: "touching its end", startSeconds: 12 + delta, endSeconds: 13 + delta }, { id: "after", startSeconds: 20 + delta, endSeconds: 21.5 + delta }];
    expect(audition.otherEdits()).toEqual(moved);
    audition.undo();
    expect(audition.otherEdits()).toEqual(OTHERS);
    audition.redo();
    expect(audition.otherEdits()).toEqual(moved);
  });
  it("get back exactly the times they had, not ones that went through arithmetic", async () => {
    const otherEdits = [{ id: "a", startSeconds: 20.7, endSeconds: 21.3 }, { id: "b", startSeconds: 33.333, endSeconds: 34.1 }];
    const { audition } = await committed("take", { selection: { startSeconds: 10.1, endSeconds: 12.4 }, candidates: [{ id: "take", durationSeconds: 3.4 }], otherEdits });
    expect(audition.otherEdits()[0]!.startSeconds).toBeCloseTo(21.8);
    for (let n = 0; n < 5; n++) { audition.undo(); audition.redo(); }
    expect(audition.otherEdits()[0]!.startSeconds).toBeCloseTo(21.8);
    audition.undo();
    expect(audition.otherEdits()).toEqual(otherEdits);
  });
  it("starting where the selection ends still move when only one of the two times was rounded", async () => {
    const { audition } = await committed("long", { selection: { startSeconds: 10, endSeconds: 12.0004 }, otherEdits: [{ id: "a", startSeconds: 12, endSeconds: 13 }] });
    expect(starts(audition)[0]).toBeCloseTo(15.5, 3);
  });
  it("that overlap the selection stay where they are", async () => {
    const otherEdits = [
      { id: "over its start", startSeconds: 9, endSeconds: 11 }, { id: "inside", startSeconds: 10.5, endSeconds: 11 },
      { id: "over its end", startSeconds: 11, endSeconds: 13 }, { id: "around it", startSeconds: 9, endSeconds: 13 },
    ];
    const { audition } = await committed("long", { otherEdits });
    expect(audition.otherEdits()).toEqual(otherEdits);
  });
  it("follow the take that is committed, not the one being auditioned", async () => {
    const { audition } = await committed("long");
    audition.selectCandidate("short");
    expect(starts(audition)).toEqual([2, 8, 15.5, 23.5]);
  });
  it("are optional", () => {
    expect(make({ otherEdits: undefined }).audition.otherEdits()).toEqual([]);
  });
});

describe("undo and redo", () => {
  it("restore the original and put the take back, saving nothing again", async () => {
    const { audition, save, edit } = await committed("long");
    audition.selectCandidate("short");
    audition.seek(11);
    audition.undo();
    expect(audition.snapshot()).toMatchObject({ mode: "original", committed: null, playheadSeconds: 11, canUndo: false, canRedo: true });
    audition.redo();
    // The take that is in force is the one selected and heard, whatever was auditioned since.
    expect(audition.snapshot()).toMatchObject({
      mode: "candidate", selectedCandidateId: "long", committed: edit, playheadSeconds: 11, canUndo: true, canRedo: false,
    });
    expect(save).toHaveBeenCalledTimes(1);
  });
  it("do nothing when there is nothing to undo or redo", async () => {
    const { audition } = make();
    audition.selectCandidate("long");
    audition.setMode("candidate");
    const before = audition.snapshot();
    audition.undo();
    audition.redo();
    expect(audition.snapshot()).toEqual(before);
    await audition.commit();
    const after = audition.snapshot();
    audition.redo();
    expect(audition.snapshot()).toEqual(after);
    audition.undo();
    const undone = audition.snapshot();
    audition.undo();
    expect(audition.snapshot()).toEqual(undone);
  });
  it("forget an undone take once another is committed", async () => {
    const { audition } = await committed("long");
    audition.undo();
    audition.selectCandidate("short");
    await audition.commit();
    expect(audition.snapshot().canRedo).toBe(false);
    audition.undo();
    audition.redo();
    expect(audition.snapshot().committed).toMatchObject({ takeId: "short" });
  });
});

describe("restoring the original", () => {
  it.each(DELTAS)("works after a reload with the %s take committed", async (id, delta) => {
    const { audition: before, edit } = await committed(id);
    const { audition, save } = reload(before);
    expect(audition.snapshot()).toEqual(before.snapshot());
    expect(audition.snapshot()).toMatchObject({ committed: edit, canUndo: true });
    expect(starts(audition)).toEqual([2, 8, 12 + delta, 20 + delta]);

    audition.restoreOriginal();
    expect(audition.snapshot()).toMatchObject({ mode: "original", committed: null });
    expect(audition.otherEdits()).toEqual(OTHERS);
    expect(audition.waveformSelection()).toEqual(SELECTION);
    // And it stays restored after another reload, with the take there to redo.
    const again = reload(audition).audition;
    expect(again.snapshot()).toMatchObject({ mode: "original", committed: null, canRedo: true });
    expect(again.otherEdits()).toEqual(OTHERS);
    again.redo();
    expect(again.snapshot()).toMatchObject({ mode: "candidate", committed: edit });
    expect(starts(again)).toEqual([2, 8, 12 + delta, 20 + delta]);
    expect(save).not.toHaveBeenCalled();
  });
  it("undoes after a reload too", async () => {
    const { audition } = reload((await committed("long")).audition);
    audition.undo();
    expect(audition.snapshot()).toMatchObject({ mode: "original", committed: null, canRedo: true });
    expect(audition.otherEdits()).toEqual(OTHERS);
  });
  it("keeps the take to redo when it was taken back already", async () => {
    const { audition, edit } = await committed("long");
    audition.undo();
    audition.setMode("candidate");
    audition.restoreOriginal();
    audition.restoreOriginal();
    expect(audition.snapshot()).toMatchObject({ mode: "original", committed: null, canRedo: true });
    audition.redo();
    expect(audition.snapshot().committed).toEqual(edit);
  });
  it("without a commit only goes back to the original, leaving a failed save behind", async () => {
    const { audition, fail } = held();
    audition.selectCandidate("long");
    const commit = audition.commit();
    fail(new Error("You're offline."));
    await commit;
    audition.restoreOriginal();
    expect(audition.snapshot()).toMatchObject({ mode: "original", error: null, committed: null, canRedo: false, selectedCandidateId: "long" });
  });
});

describe("a reload", () => {
  it("picks up where the audition was", () => {
    const { audition } = make();
    audition.selectCandidate("short");
    audition.setMode("candidate");
    audition.seek(10.75);
    audition.setLevels({ originalDb: -2, candidateDb: 1.5 });
    const { audition: after } = reload(audition);
    expect(after.snapshot()).toEqual(audition.snapshot());
    expect(after.candidateTimeSeconds()).toBe(0.75);
    expect(reload(make().audition).audition.selectedCandidateId()).toBeNull();
  });
  it("during a save comes back uncommitted, and committing again saves the same edit", async () => {
    const { audition: before, save: sent } = held();
    before.selectCandidate("long");
    void before.commit();
    const { audition, save } = reload(before);
    expect(audition.snapshot()).toMatchObject({ pending: false, committed: null, error: null, selectedCandidateId: "long" });
    expect(audition.otherEdits()).toEqual(OTHERS);
    await audition.commit();
    expect(save.mock.calls).toEqual(sent.mock.calls);
  });
});
