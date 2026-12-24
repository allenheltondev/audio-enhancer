import { describe, expect, it, vi } from "vitest";
import {
  PunchRehearsal, leadInSteps, planRehearsal, selectionFromWords, textInRange, type RehearsalDeps, type RehearsalInput,
} from "./rehearsal";

const words = [
  { text: "One", start: 0, end: 0.4 }, { text: "two", start: 6, end: 6.4 },
  { text: "three", start: 10, end: 10.5 }, { text: "four.", start: 11, end: 11.6 },
];
const input: RehearsalInput = { selection: { start: 10, end: 11.6, text: "three four." }, duration: 30 };

const plan = (patch: Partial<RehearsalInput> = {}) => {
  const result = planRehearsal({ ...input, ...patch });
  if (!result.ok) throw new Error(result.message);
  return result;
};

describe("selectionFromWords", () => {
  it("spans the first word's start to the last word's end", () => {
    expect(selectionFromWords(words, 2, 3)).toEqual({ ok: true, selection: { start: 10, end: 11.6, text: "three four." } });
  });
  it("needs a transcript", () => {
    for (const none of [null, undefined, []]) expect(selectionFromWords(none, 0, 0)).toMatchObject({ ok: false, code: "missing-transcript" });
  });
  it("refuses indices outside the transcript or the wrong way round", () => {
    for (const [first, last] of [[-1, 1], [0, 4], [2, 1], [0.5, 1], [NaN, 1]] as const) {
      expect(selectionFromWords(words, first, last)).toMatchObject({ ok: false, code: "invalid-range" });
    }
  });
  it("gives the words under a waveform selection", () => {
    expect(textInRange(words, 6.2, 10.1)).toBe("two three");
    expect(textInRange(words, 7, 8)).toBeUndefined();
    expect(textInRange(undefined, 0, 1)).toBeUndefined();
  });
});

describe("planRehearsal", () => {
  it("leads in with the five seconds before the target", () => {
    expect(plan()).toEqual({ ok: true, target: input.selection, leadIn: { start: 5, end: 10, editedDurationSeconds: 5 }, countdownSeconds: 5 });
  });
  it("may be shortened but never lengthened", () => {
    expect(plan({ leadInSeconds: 2.5 })).toMatchObject({ leadIn: { start: 7.5, editedDurationSeconds: 2.5 }, countdownSeconds: 3 });
    expect(plan({ leadInSeconds: 60 }).leadIn.editedDurationSeconds).toBe(5);
    expect(plan({ leadInSeconds: NaN }).leadIn.editedDurationSeconds).toBe(5);
    expect(plan({ leadInSeconds: -1 }).leadIn).toEqual({ start: 10, end: 10, editedDurationSeconds: 0 });
  });
  it("is shorter, or empty, at the start of the track", () => {
    expect(plan({ selection: { start: 1.2, end: 2 } })).toMatchObject({ leadIn: { start: 0, end: 1.2, editedDurationSeconds: 1.2 }, countdownSeconds: 2 });
    expect(plan({ selection: { start: 0, end: 2 } })).toMatchObject({ leadIn: { start: 0, end: 0, editedDurationSeconds: 0 }, countdownSeconds: 0 });
  });
  it("reaches further back across a cut", () => {
    expect(plan({ cuts: [{ start: 3, end: 6 }] }).leadIn).toEqual({ start: 2, end: 10, editedDurationSeconds: 5 });
    // The count ends at the cut: nothing before it is needed.
    expect(plan({ cuts: [{ start: 3, end: 6 }], leadInSeconds: 4 }).leadIn.start).toBe(6);
    // Unsorted, overlapping cuts count once, and one reaching into the target removes only what is before it.
    expect(plan({ cuts: [{ start: 9, end: 11 }, { start: 4, end: 6 }, { start: 3, end: 5 }] }).leadIn).toEqual({ start: 1, end: 10, editedDurationSeconds: 5 });
  });
  it("has no lead-in when everything before the target is cut", () => {
    expect(plan({ cuts: [{ start: 0, end: 10 }] }).leadIn).toEqual({ start: 10, end: 10, editedDurationSeconds: 0 });
  });
  it("reaches less far back across an added pause", () => {
    expect(plan({ inserts: [{ at: 8, duration: 1 }] }).leadIn).toEqual({ start: 6, end: 10, editedDurationSeconds: 5 });
    // At the target it comes before the first word; at the very start of the lead-in it still plays.
    expect(plan({ inserts: [{ at: 10, duration: 2 }] }).leadIn.start).toBe(7);
    expect(plan({ inserts: [{ at: 7, duration: 2 }] }).leadIn).toEqual({ start: 7, end: 10, editedDurationSeconds: 5 });
  });
  it("leaves out an added pause that does not fit whole, one inside a cut and one after the target", () => {
    expect(plan({ inserts: [{ at: 8, duration: 4 }] }).leadIn).toEqual({ start: 8, end: 10, editedDurationSeconds: 2 });
    expect(plan({ cuts: [{ start: 7, end: 9 }], inserts: [{ at: 8, duration: 4 }] }).leadIn).toEqual({ start: 3, end: 10, editedDurationSeconds: 5 });
    expect(plan({ inserts: [{ at: 11, duration: 4 }] }).leadIn.start).toBe(5);
  });
  it("counts from whole milliseconds, not floating point error", () => {
    expect(plan({ selection: { start: 9.3, end: 10 }, cuts: [{ start: 6.1, end: 7.2 }] }).countdownSeconds).toBe(5);
  });
  it("refuses a range that is not inside the recording", () => {
    const bad: [number, number, number?][] = [[-1, 2], [3, 3], [4, 3], [29, 31], [NaN, 2], [1, Infinity], [1, 2, NaN], [1, 2, Infinity], [1, 2, 0]];
    for (const [start, end, duration = 30] of bad) {
      expect(planRehearsal({ selection: { start, end }, duration })).toMatchObject({ ok: false, code: "invalid-range" });
    }
  });
});

describe("leadInSteps", () => {
  it("plays the audio around cuts, with the added pauses in their places", () => {
    const cuts = [{ start: 6, end: 7 }];
    const inserts = [{ at: 7, duration: 0.5 }, { at: 10, duration: 1 }];
    const { leadIn } = plan({ cuts, inserts });
    expect(leadInSteps(leadIn, cuts, inserts)).toEqual([
      { kind: "audio", from: 5.5, to: 6 }, { kind: "pause", seconds: 0.5 }, { kind: "audio", from: 7, to: 10 }, { kind: "pause", seconds: 1 },
    ]);
  });
  it("agrees with the plan about a pause at its start", () => {
    const fits = [{ at: 7, duration: 2 }];
    expect(leadInSteps(plan({ inserts: fits }).leadIn, [], fits)[0]).toEqual({ kind: "pause", seconds: 2 });
    const tooLong = [{ at: 8, duration: 4 }];
    expect(leadInSteps(plan({ inserts: tooLong }).leadIn, [], tooLong)).toEqual([{ kind: "audio", from: 8, to: 10 }]);
  });
});

/** A controller with playback and timers driven by hand. */
function harness(play?: RehearsalDeps["play"]) {
  const timers = new Map<number, () => void>();
  let next = 0;
  let ended = () => {};
  let failed: (error: unknown) => void = () => {};
  const playSpy = vi.fn<RehearsalDeps["play"]>((segment, onEnded, onError) => {
    ended = onEnded;
    failed = onError;
    return play?.(segment, onEnded, onError);
  });
  const stop = vi.fn();
  const rehearsal = new PunchRehearsal({
    play: playSpy, stop,
    setTimer: (fn, delay) => { expect(delay).toBe(1000); timers.set(++next, fn); return next; },
    clearTimer: (handle) => { timers.delete(handle as number); },
  });
  return {
    rehearsal, play: playSpy, stop, timers,
    second() { const due = [...timers]; timers.clear(); for (const [, fn] of due) fn(); },
    end: () => ended(),
    fail: () => failed(new Error("device lost")),
  };
}

describe("PunchRehearsal", () => {
  it("does nothing until started", () => {
    const h = harness();
    expect(h.rehearsal.snapshot()).toEqual({ state: "idle", countdownSeconds: 0 });
    expect(h.play).not.toHaveBeenCalled();
  });

  it("plays the lead-in once, counting down, and is ready when it ends", async () => {
    const h = harness();
    expect(await h.rehearsal.start(input)).toBe(true);
    expect(await h.rehearsal.start(input)).toBe(true);
    expect(await h.rehearsal.retry()).toBe(true);
    expect(h.play).toHaveBeenCalledTimes(1);
    expect(h.play.mock.calls[0]![0]).toEqual({ from: 5, to: 10 });
    expect(h.rehearsal.snapshot()).toMatchObject({ state: "playing-lead-in", target: input.selection, leadIn: { start: 5, end: 10 }, countdownSeconds: 5 });
    for (const left of [4, 3, 2, 1, 0]) {
      h.second();
      expect(h.rehearsal.snapshot().countdownSeconds).toBe(left);
    }
    expect(h.timers.size).toBe(0);
    h.end();
    expect(h.rehearsal.snapshot()).toMatchObject({ state: "ready", countdownSeconds: 0 });
  });

  it("switches to another passage when asked while playing", async () => {
    const h = harness();
    await h.rehearsal.start(input);
    await h.rehearsal.start({ ...input, selection: { start: 20, end: 21 } });
    expect(h.stop).toHaveBeenCalledTimes(1);
    expect(h.play).toHaveBeenCalledTimes(2);
    expect(h.timers.size).toBe(1);
  });

  it("is ready at once without a lead-in", async () => {
    const h = harness();
    expect(await h.rehearsal.start({ ...input, selection: { start: 0, end: 1 } })).toBe(true);
    expect(h.rehearsal.snapshot()).toMatchObject({ state: "ready", countdownSeconds: 0 });
    expect(h.play).not.toHaveBeenCalled();
  });

  it("reports invalid input without playing, and has nothing to retry", async () => {
    const h = harness();
    expect(await h.rehearsal.start({ ...input, selection: { start: 4, end: 2 } })).toBe(false);
    expect(h.rehearsal.snapshot()).toMatchObject({ state: "error", problem: { code: "invalid-range" } });
    expect(await h.rehearsal.retry()).toBe(false);
    expect(h.play).not.toHaveBeenCalled();
  });

  it("cancels, ignores what arrives late, and retries the same passage", async () => {
    const h = harness();
    await h.rehearsal.start(input);
    h.rehearsal.cancel();
    expect(h.stop).toHaveBeenCalledTimes(1);
    expect(h.timers.size).toBe(0);
    h.end();
    h.fail();
    expect(h.rehearsal.snapshot()).toMatchObject({ state: "cancelled", countdownSeconds: 0, target: input.selection });
    expect(await h.rehearsal.retry()).toBe(true);
    expect(h.play).toHaveBeenCalledTimes(2);
    h.end();
    expect(await h.rehearsal.retry()).toBe(true); // and again once ready
    expect(h.play).toHaveBeenCalledTimes(3);
    expect(h.rehearsal.snapshot()).toMatchObject({ state: "playing-lead-in", countdownSeconds: 5 });
  });

  it("turns an interruption into an error that can be retried", async () => {
    const h = harness();
    await h.rehearsal.start(input);
    h.fail();
    const { state, problem, countdownSeconds } = h.rehearsal.snapshot();
    expect([state, problem?.code, countdownSeconds]).toEqual(["error", "playback-interrupted", 0]);
    expect(problem!.message).toMatch(/interrupted/);
    expect(h.stop).toHaveBeenCalled();
    expect(h.timers.size).toBe(0);
    expect(await h.rehearsal.retry()).toBe(true);
    expect(h.play.mock.calls[1]![0]).toEqual({ from: 5, to: 10 });
    expect(h.rehearsal.snapshot().problem).toBeUndefined();
  });

  it("treats a rejected or thrown play the same way", async () => {
    for (const play of [() => Promise.reject(new Error("NotAllowedError")), () => { throw new Error("no device"); }]) {
      const h = harness(play);
      expect(await h.rehearsal.start(input)).toBe(false);
      expect(h.rehearsal.snapshot()).toMatchObject({ state: "error", problem: { code: "playback-interrupted" } });
      expect(h.timers.size).toBe(0);
    }
  });

  it("ignores a play that rejects after being canceled", async () => {
    let reject = (_: Error) => {};
    const h = harness(() => new Promise<void>((_, r) => { reject = r; }));
    const started = h.rehearsal.start(input);
    h.rehearsal.cancel();
    reject(new Error("AbortError"));
    expect(await started).toBe(false);
    expect(h.rehearsal.snapshot().state).toBe("cancelled");
  });

  it("stops playback once when disposed, and stays disposed", async () => {
    const h = harness();
    await h.rehearsal.start(input);
    h.rehearsal.dispose();
    h.rehearsal.dispose();
    expect(h.stop).toHaveBeenCalledTimes(1);
    expect(h.timers.size).toBe(0);
    expect(await h.rehearsal.start(input)).toBe(false);
    expect(await h.rehearsal.retry()).toBe(false);
    expect(h.play).toHaveBeenCalledTimes(1);
  });
});
