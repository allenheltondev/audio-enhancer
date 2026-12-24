import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PunchRehearsal, leadingSilence, planRehearsal, selectionFromWords, textBetween, type RehearsalDeps, type RehearsalInput,
} from "./rehearsal";

const words = [{ text: "one", start: 1, end: 1.5 }, { text: "two", start: 2, end: 2.5 }, { text: "three", start: 3, end: 3.5 }];
const input = (start: number, extra: Partial<RehearsalInput> = {}): RehearsalInput =>
  ({ selection: { start, end: start + 1 }, duration: 20, ...extra });

describe("selectionFromWords", () => {
  it("spans the first word through the last, with their text", () => {
    expect(selectionFromWords(words, 0, 1)).toEqual({ ok: true, selection: { start: 1, end: 2.5, text: "one two" } });
  });

  it("refuses a missing transcript", () => {
    for (const none of [null, undefined, []]) expect(selectionFromWords(none, 0, 0)).toMatchObject({ ok: false, code: "missing-transcript" });
  });

  it("refuses indices out of bounds, reversed or not whole", () => {
    for (const [first, last] of [[-1, 0], [0, 3], [2, 1], [0.5, 1], [NaN, 1]] as const) {
      expect(selectionFromWords(words, first, last)).toMatchObject({ ok: false, code: "invalid-range" });
    }
  });

  it("finds the words under a waveform selection", () => {
    expect(textBetween(words, 1.2, 2.2)).toBe("one two");
    expect(textBetween(words, 1.6, 1.9)).toBeUndefined();
    expect(textBetween(undefined, 0, 1)).toBeUndefined();
  });
});

describe("planRehearsal", () => {
  const leadIn = (value: RehearsalInput) => {
    const plan = planRehearsal(value);
    if (!plan.ok) throw new Error(plan.message);
    return plan.leadIn;
  };

  it("leads in with the five seconds before the target", () => {
    expect(planRehearsal(input(10))).toEqual({ ok: true, target: { start: 10, end: 11 },
      leadIn: { start: 5, end: 10, editedDurationSeconds: 5 }, countdownSeconds: 5 });
  });

  it("is shorter or empty at the start of the track", () => {
    expect(planRehearsal(input(2.4))).toMatchObject({ leadIn: { start: 0, end: 2.4, editedDurationSeconds: 2.4 }, countdownSeconds: 3 });
    expect(planRehearsal(input(0))).toMatchObject({ leadIn: { start: 0, end: 0, editedDurationSeconds: 0 }, countdownSeconds: 0 });
    // Everything before the target is cut.
    expect(leadIn(input(4, { cuts: [{ start: 0, end: 4 }] }))).toEqual({ start: 4, end: 4, editedDurationSeconds: 0 });
    expect(leadIn(input(6, { cuts: [{ start: 0, end: 4 }] }))).toEqual({ start: 4, end: 6, editedDurationSeconds: 2 });
  });

  it("reaches further back across a cut", () => {
    expect(leadIn(input(10, { cuts: [{ start: 4, end: 7 }] }))).toEqual({ start: 2, end: 10, editedDurationSeconds: 5 });
    // A cut running up to the target, and one covering it.
    expect(leadIn(input(10, { cuts: [{ start: 8, end: 10 }] }))).toEqual({ start: 3, end: 10, editedDurationSeconds: 5 });
    expect(leadIn(input(10, { cuts: [{ start: 9, end: 11 }] }))).toEqual({ start: 4, end: 10, editedDurationSeconds: 5 });
    // The budget ends exactly where a cut does: start after it.
    expect(leadIn(input(10, { cuts: [{ start: 2, end: 5 }] }))).toEqual({ start: 5, end: 10, editedDurationSeconds: 5 });
  });

  it("counts added pauses, including one right before the target", () => {
    expect(leadIn(input(10, { inserts: [{ at: 8, duration: 2 }] }))).toEqual({ start: 7, end: 10, editedDurationSeconds: 5 });
    expect(leadIn(input(10, { inserts: [{ at: 10, duration: 1 }] }))).toEqual({ start: 6, end: 10, editedDurationSeconds: 5 });
    // A pause inside a cut never plays; one after the target is not part of the lead-in.
    expect(leadIn(input(10, { cuts: [{ start: 6, end: 8 }], inserts: [{ at: 7, duration: 3 }, { at: 10.5, duration: 3 }] })))
      .toEqual({ start: 3, end: 10, editedDurationSeconds: 5 });
  });

  it("starts at a pause that only partly fits, and knows how much of it to play", () => {
    const inserts = [{ at: 6, duration: 2 }];
    const plan = leadIn(input(10, { inserts }));
    expect(plan).toEqual({ start: 6, end: 10, editedDurationSeconds: 5 });
    expect(leadingSilence(plan, [], inserts)).toBe(1);
    expect(leadingSilence(leadIn(input(10, { inserts: [{ at: 8, duration: 2 }] })), [], [{ at: 8, duration: 2 }])).toBe(0);
    const long = [{ at: 10, duration: 5 }];
    const silent = leadIn(input(10, { inserts: long, leadInSeconds: 2 }));
    expect(silent).toEqual({ start: 10, end: 10, editedDurationSeconds: 2 });
    expect(leadingSilence(silent, [], long)).toBe(2);
  });

  it("lets the lead-in be shortened but not lengthened", () => {
    expect(leadIn(input(10, { leadInSeconds: 2 })).start).toBe(8);
    expect(leadIn(input(10, { leadInSeconds: 30 })).start).toBe(5);
    expect(leadIn(input(10, { leadInSeconds: NaN })).start).toBe(5);
    expect(leadIn(input(10, { leadInSeconds: -1 })).editedDurationSeconds).toBe(0);
  });

  it("refuses ranges outside the recording", () => {
    for (const [start, end, duration] of [[-1, 2, 10], [2, 2, 10], [3, 2, 10], [9, 11, 10], [NaN, 2, 10], [1, Infinity, 10], [1, 2, NaN]] as const) {
      expect(planRehearsal({ selection: { start, end }, duration })).toMatchObject({ ok: false, code: "invalid-range" });
    }
  });
});

describe("PunchRehearsal", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  function setup(play?: RehearsalDeps["play"]) {
    let ended = () => {};
    let failed: (error: unknown) => void = () => {};
    const deps = {
      play: vi.fn<RehearsalDeps["play"]>((segment, onEnded, onError) => { ended = onEnded; failed = onError; return play?.(segment, onEnded, onError); }),
      stop: vi.fn(),
    };
    return { rehearsal: new PunchRehearsal(deps), deps, end: () => ended(), fail: (error: unknown) => failed(error) };
  }

  it("does not play until asked", () => {
    const { rehearsal, deps } = setup();
    expect(rehearsal.snapshot()).toEqual({ state: "idle", countdownSeconds: 0 });
    expect(deps.play).not.toHaveBeenCalled();
  });

  it("plays the lead-in once, counts down and becomes ready when it ends", async () => {
    const { rehearsal, deps, end } = setup();
    expect(await rehearsal.start(input(10))).toBe(true);
    expect(await rehearsal.start(input(10))).toBe(true);
    expect(deps.play).toHaveBeenCalledTimes(1);
    expect(deps.play.mock.calls[0]![0]).toEqual({ from: 5, to: 10 });
    expect(rehearsal.snapshot()).toEqual({ state: "playing-lead-in", target: { start: 10, end: 11 },
      leadIn: { start: 5, end: 10, editedDurationSeconds: 5 }, countdownSeconds: 5 });
    vi.advanceTimersByTime(2000);
    expect(rehearsal.snapshot().countdownSeconds).toBe(3);
    end();
    expect(rehearsal.snapshot()).toMatchObject({ state: "ready", countdownSeconds: 0 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("starts over for a different passage", async () => {
    const { rehearsal, deps } = setup();
    await rehearsal.start(input(10));
    await rehearsal.start(input(15));
    expect(deps.stop).toHaveBeenCalledTimes(1);
    expect(deps.play.mock.calls[1]![0]).toEqual({ from: 10, to: 15 });
  });

  it("is ready at once when there is no lead-in", async () => {
    const { rehearsal, deps } = setup();
    expect(await rehearsal.start(input(0))).toBe(true);
    expect(rehearsal.snapshot()).toMatchObject({ state: "ready", countdownSeconds: 0 });
    expect(deps.play).not.toHaveBeenCalled();
  });

  it("reports an invalid range without playing, with nothing to retry", async () => {
    const { rehearsal, deps } = setup();
    expect(await rehearsal.start(input(30))).toBe(false);
    expect(rehearsal.snapshot()).toMatchObject({ state: "error", problem: { code: "invalid-range" } });
    expect(await rehearsal.retry()).toBe(false);
    expect(deps.play).not.toHaveBeenCalled();
  });

  it("cancels, ignores the late end, and retries", async () => {
    const { rehearsal, deps, end } = setup();
    await rehearsal.start(input(10));
    const late = deps.play.mock.calls[0]![1];
    rehearsal.cancel();
    expect(deps.stop).toHaveBeenCalledTimes(1);
    late();
    expect(rehearsal.snapshot()).toMatchObject({ state: "cancelled", countdownSeconds: 0 });
    expect(await rehearsal.retry()).toBe(true);
    end();
    expect(rehearsal.snapshot().state).toBe("ready");
    expect(await rehearsal.retry()).toBe(true);
    expect(deps.play).toHaveBeenCalledTimes(3);
  });

  it("turns an interruption into an error that can be retried", async () => {
    const { rehearsal, deps, fail } = setup();
    await rehearsal.start(input(10));
    fail(new Error("paused"));
    expect(rehearsal.snapshot()).toMatchObject({ state: "error", countdownSeconds: 0, problem: { code: "playback-interrupted" } });
    expect(deps.stop).toHaveBeenCalledTimes(1);
    expect(await rehearsal.retry()).toBe(true);
    expect(rehearsal.snapshot()).toMatchObject({ state: "playing-lead-in", target: { start: 10, end: 11 } });
    expect(rehearsal.snapshot().problem).toBeUndefined();
  });

  it("reports a refused or throwing play", async () => {
    const refused = setup(() => Promise.reject(Object.assign(new Error("no"), { name: "NotAllowedError" })));
    expect(await refused.rehearsal.start(input(10))).toBe(false);
    expect(refused.rehearsal.snapshot().problem?.message).toMatch(/blocked/);
    const thrown = setup(() => { throw new Error("no audio"); });
    expect(await thrown.rehearsal.start(input(10))).toBe(false);
    expect(thrown.rehearsal.snapshot().state).toBe("error");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores a play that is refused after being cancelled", async () => {
    let reject = (_: unknown) => {};
    const { rehearsal } = setup(() => new Promise<void>((_, no) => { reject = no; }));
    const started = rehearsal.start(input(10));
    rehearsal.cancel();
    reject(new Error("aborted"));
    expect(await started).toBe(false);
    expect(rehearsal.snapshot().state).toBe("cancelled");
  });

  it("stops playback when disposed, once", async () => {
    const { rehearsal, deps } = setup();
    await rehearsal.start(input(10));
    rehearsal.dispose();
    rehearsal.dispose();
    expect(deps.stop).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(await rehearsal.start(input(10))).toBe(false);
    expect(await rehearsal.retry()).toBe(false);
  });
});
