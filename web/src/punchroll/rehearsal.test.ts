import { describe, expect, it, vi } from "vitest";
import { PunchRehearsal, planRehearsal, selectionFromWords, type RehearsalDeps, type RehearsalInput } from "./rehearsal";

const words = [{ text: "one", start: 0, end: 0.4 }, { text: "two", start: 0.5, end: 1 }, { text: "three", start: 8, end: 9 }];
const at = (start: number, extra: Partial<RehearsalInput> = {}): RehearsalInput => ({ selection: { start, end: start + 1 }, duration: 30, ...extra });
const leadIn = (input: RehearsalInput) => {
  const plan = planRehearsal(input);
  if (!plan.ok) throw new Error(plan.message);
  return [plan.leadIn.start, plan.leadIn.editedDurationSeconds, plan.countdownSeconds];
};

describe("selectionFromWords", () => {
  it("spans the first word's start to the last word's end", () => {
    expect(selectionFromWords(words, 0, 1)).toEqual({ ok: true, selection: { start: 0, end: 1, text: "one two" } });
  });
  it("refuses a missing transcript", () => {
    for (const missing of [null, undefined, []]) expect(selectionFromWords(missing, 0, 0)).toMatchObject({ ok: false, code: "missing-transcript" });
  });
  it("refuses reversed, out-of-bounds and fractional indices", () => {
    for (const [first, last] of [[1, 0], [-1, 0], [0, 3], [0.5, 1], [0, Number.NaN]] as const) {
      expect(selectionFromWords(words, first, last)).toMatchObject({ ok: false, code: "invalid-range" });
    }
  });
});

describe("planRehearsal", () => {
  it("leads in with five seconds ending at the target", () => {
    expect(planRehearsal(at(10))).toEqual({ ok: true, target: { start: 10, end: 11 }, leadIn: { start: 5, end: 10, editedDurationSeconds: 5 }, countdownSeconds: 5 });
  });
  it("takes what there is at the start of the track", () => {
    expect(leadIn(at(2.3))).toEqual([0, 2.3, 3]);
    expect(leadIn(at(0))).toEqual([0, 0, 0]);
  });
  it("shortens the lead-in but never lengthens it", () => {
    expect(leadIn(at(10, { leadInSeconds: 2 }))).toEqual([8, 2, 2]);
    expect(leadIn(at(10, { leadInSeconds: 60 }))).toEqual([5, 5, 5]);
  });
  it("reaches further back across a cut, without counting it", () => {
    expect(leadIn(at(10, { cuts: [{ start: 6, end: 8 }] }))).toEqual([3, 5, 5]);
    expect(leadIn(at(10, { cuts: [{ start: 0, end: 8 }] }))).toEqual([8, 2, 2]);
    expect(leadIn(at(10, { cuts: [{ start: 2, end: 10 }] }))).toEqual([0, 2, 2]);
  });
  it("counts added pauses, including one right before the target", () => {
    expect(leadIn(at(10, { inserts: [{ at: 8, duration: 2 }] }))).toEqual([7, 5, 5]);
    expect(leadIn(at(10, { inserts: [{ at: 10, duration: 2 }] }))).toEqual([7, 5, 5]);
    expect(leadIn(at(10, { inserts: [{ at: 12, duration: 2 }] }))).toEqual([5, 5, 5]);
  });
  it("counts only the part of a pause that fits", () => {
    expect(leadIn(at(10, { inserts: [{ at: 9, duration: 5 }] }))).toEqual([9, 5, 5]);
  });
  it("ignores a pause inside a cut", () => {
    expect(leadIn(at(10, { cuts: [{ start: 6, end: 8 }], inserts: [{ at: 7, duration: 2 }] }))).toEqual([3, 5, 5]);
  });
  it("refuses ranges outside the recording", () => {
    const bad = [[-1, 2], [3, 3], [4, 2], [29, 31], [Number.NaN, 2], [1, Number.POSITIVE_INFINITY]];
    for (const [start, end] of bad) {
      expect(planRehearsal({ selection: { start: start!, end: end! }, duration: 30 })).toMatchObject({ ok: false, code: "invalid-range" });
    }
    expect(planRehearsal({ selection: { start: 1, end: 2 }, duration: Number.NaN })).toMatchObject({ ok: false, code: "invalid-range" });
  });
});

function setup(play?: RehearsalDeps["play"]) {
  let timers: { fn(): void; id: number }[] = [];
  let id = 0;
  let onEnded = () => {};
  let onError = (_: unknown) => {};
  const deps = {
    play: vi.fn<RehearsalDeps["play"]>((segment, ended, error) => {
      onEnded = ended;
      onError = error;
      return play?.(segment, ended, error);
    }),
    stop: vi.fn(),
    setTimer: (fn: () => void) => { timers.push({ fn, id: ++id }); return id; },
    clearTimer: (handle: unknown) => { timers = timers.filter((t) => t.id !== handle); },
  };
  return {
    deps,
    rehearsal: new PunchRehearsal(deps),
    second: () => { const due = timers; timers = []; for (const t of due) t.fn(); },
    pending: () => timers.length,
    end: () => onEnded(),
    fail: () => onError(new Error("boom")),
  };
}

describe("PunchRehearsal", () => {
  it("does not play until asked", () => {
    const { rehearsal, deps } = setup();
    expect(rehearsal.snapshot()).toEqual({ state: "idle", countdownSeconds: 0 });
    expect(deps.play).not.toHaveBeenCalled();
  });

  it("plays the lead-in once, counts down and is ready when it ends", async () => {
    const t = setup();
    expect(await t.rehearsal.start(at(10))).toBe(true);
    expect(await t.rehearsal.start(at(10))).toBe(true);
    expect(t.deps.play).toHaveBeenCalledTimes(1);
    expect(t.deps.play.mock.calls[0]![0]).toEqual({ from: 5, to: 10 });
    expect(t.rehearsal.snapshot()).toMatchObject({ state: "playing-lead-in", countdownSeconds: 5, target: { start: 10, end: 11 } });
    t.second();
    t.second();
    expect(t.rehearsal.snapshot().countdownSeconds).toBe(3);
    t.end();
    expect(t.rehearsal.snapshot()).toMatchObject({ state: "ready", countdownSeconds: 0 });
    expect(t.pending()).toBe(0);
  });

  it("is ready at once at the start of the track, without playing", async () => {
    const t = setup();
    expect(await t.rehearsal.start(at(0))).toBe(true);
    expect(t.rehearsal.snapshot()).toMatchObject({ state: "ready", countdownSeconds: 0 });
    expect(t.deps.play).not.toHaveBeenCalled();
  });

  it("reports an invalid range without playing, leaving nothing to retry", async () => {
    const t = setup();
    expect(await t.rehearsal.start(at(40))).toBe(false);
    expect(t.rehearsal.snapshot()).toMatchObject({ state: "error", problem: { code: "invalid-range" } });
    expect(await t.rehearsal.retry()).toBe(false);
    expect(t.deps.play).not.toHaveBeenCalled();
  });

  it("cancels and retries the same target, ignoring the cancelled playback", async () => {
    const t = setup();
    await t.rehearsal.start(at(10));
    const staleEnd = t.deps.play.mock.calls[0]![1];
    t.rehearsal.cancel();
    expect(t.rehearsal.snapshot()).toMatchObject({ state: "cancelled", countdownSeconds: 0 });
    expect(t.deps.stop).toHaveBeenCalledTimes(1);
    expect(t.pending()).toBe(0);
    expect(await t.rehearsal.retry()).toBe(true);
    staleEnd();
    expect(t.rehearsal.snapshot()).toMatchObject({ state: "playing-lead-in", countdownSeconds: 5 });
    expect(t.deps.play).toHaveBeenCalledTimes(2);
  });

  it("stops the old lead-in when another passage is started", async () => {
    const t = setup();
    await t.rehearsal.start(at(10));
    await t.rehearsal.start(at(20));
    expect(t.deps.stop).toHaveBeenCalledTimes(1);
    expect(t.deps.play.mock.calls[1]![0]).toEqual({ from: 15, to: 20 });
  });

  it("reports an interruption and retries", async () => {
    const t = setup();
    await t.rehearsal.start(at(10));
    t.fail();
    expect(t.rehearsal.snapshot()).toMatchObject({ state: "error", countdownSeconds: 0, problem: { code: "playback-interrupted" } });
    expect(t.rehearsal.snapshot().problem!.message).toMatch(/interrupted/);
    expect(await t.rehearsal.retry()).toBe(true);
    expect(t.rehearsal.snapshot().problem).toBeUndefined();
    expect(t.deps.play.mock.calls[1]![0]).toEqual({ from: 5, to: 10 });
  });

  it("reports a refused or throwing play", async () => {
    for (const play of [() => Promise.reject(new Error("NotAllowedError")), () => { throw new Error("no audio"); }]) {
      const t = setup(play);
      expect(await t.rehearsal.start(at(10))).toBe(false);
      expect(t.rehearsal.snapshot()).toMatchObject({ state: "error", problem: { code: "playback-interrupted" } });
      expect(t.pending()).toBe(0);
    }
  });

  it("stops once when disposed and does nothing afterwards", async () => {
    const t = setup();
    await t.rehearsal.start(at(10));
    t.rehearsal.dispose();
    t.rehearsal.dispose();
    expect(t.deps.stop).toHaveBeenCalledTimes(1);
    expect(t.pending()).toBe(0);
    expect(await t.rehearsal.start(at(10))).toBe(false);
    expect(await t.rehearsal.retry()).toBe(false);
    expect(t.deps.play).toHaveBeenCalledTimes(1);
  });
});
