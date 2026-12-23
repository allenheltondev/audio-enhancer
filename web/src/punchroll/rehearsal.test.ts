import { describe, expect, it, vi } from "vitest";
import { PunchRehearsal, planRehearsal, selectionFromWords } from "./rehearsal";

const words = [
  { text: "Hello", start: 1, end: 1.5 },
  { text: "brave", start: 1.6, end: 2 },
  { text: "world", start: 2.1, end: 3 },
];

describe("selectionFromWords", () => {
  it("spans first start to last end with joined text", () => {
    expect(selectionFromWords(words, 0, 1)).toEqual({ ok: true, selection: { start: 1, end: 2, text: "Hello brave" } });
  });
  it("refuses missing transcripts and bad indices", () => {
    for (const w of [null, undefined, []]) expect(selectionFromWords(w, 0, 0)).toMatchObject({ ok: false, code: "missing-transcript" });
    for (const [a, b] of [[-1, 1], [0, 3], [2, 1], [0.5, 1]]) expect(selectionFromWords(words, a!, b!)).toMatchObject({ ok: false, code: "invalid-range" });
  });
});

describe("planRehearsal", () => {
  const sel = { start: 10, end: 12 };
  it("uses five seconds by default and a lower limit when asked", () => {
    const p = planRehearsal({ selection: sel, duration: 30 });
    expect(p).toMatchObject({ ok: true, leadIn: { start: 5, end: 10, editedDurationSeconds: 5 }, countdownSeconds: 5 });
    expect(planRehearsal({ selection: sel, duration: 30, leadInSeconds: 2.5 })).toMatchObject({ leadIn: { start: 7.5 }, countdownSeconds: 3 });
    expect(planRehearsal({ selection: sel, duration: 30, leadInSeconds: 9 })).toMatchObject({ leadIn: { start: 5 } });
  });
  it("is shorter or empty at the start of the track", () => {
    expect(planRehearsal({ selection: { start: 2, end: 3 }, duration: 30 })).toMatchObject({ leadIn: { start: 0, end: 2, editedDurationSeconds: 2 }, countdownSeconds: 2 });
    expect(planRehearsal({ selection: { start: 0, end: 3 }, duration: 30 })).toMatchObject({ leadIn: { start: 0, end: 0, editedDurationSeconds: 0 }, countdownSeconds: 0 });
  });
  it("spans more source across a cut", () => {
    const p = planRehearsal({ selection: sel, duration: 30, cuts: [{ start: 7, end: 9 }] });
    expect(p).toMatchObject({ ok: true, leadIn: { start: 3, end: 10, editedDurationSeconds: 5 } });
  });
  it("spans less source across an added pause", () => {
    const p = planRehearsal({ selection: sel, duration: 30, inserts: [{ at: 8, duration: 2 }] });
    expect(p).toMatchObject({ ok: true, leadIn: { start: 7, end: 10, editedDurationSeconds: 5 } });
  });
  it("ignores pauses inside cuts", () => {
    const p = planRehearsal({ selection: sel, duration: 30, cuts: [{ start: 7, end: 9 }], inserts: [{ at: 8, duration: 2 }] });
    expect(p).toMatchObject({ leadIn: { start: 3 } });
  });
  it("rejects invalid ranges", () => {
    for (const selection of [{ start: -1, end: 2 }, { start: 3, end: 3 }, { start: 4, end: 3 }, { start: 1, end: 31 }, { start: NaN, end: 3 }])
      expect(planRehearsal({ selection, duration: 30 })).toMatchObject({ ok: false, code: "invalid-range" });
    expect(planRehearsal({ selection: sel, duration: Infinity })).toMatchObject({ ok: false, code: "invalid-range" });
  });
});

function harness() {
  const timers = new Map<number, () => void>();
  let id = 0;
  let onEnded = () => {};
  let onError: (e: unknown) => void = () => {};
  const deps = {
    play: vi.fn((_s: { from: number; to: number }, e: () => void, f: (x: unknown) => void): void | Promise<void> => { onEnded = e; onError = f; }),
    stop: vi.fn(),
    setTimer: (fn: () => void) => { timers.set(++id, fn); return id; },
    clearTimer: (h: unknown) => { timers.delete(h as number); },
  };
  const tick = () => { const [k, fn] = [...timers][0]!; timers.delete(k); fn(); };
  return { deps, timers, tick, end: () => onEnded(), fail: (e: unknown) => onError(e), rehearsal: new PunchRehearsal(deps) };
}
const input = { selection: { start: 10, end: 12 }, duration: 30 };

describe("PunchRehearsal", () => {
  it("never plays on construction or snapshot", () => {
    const h = harness();
    expect(h.rehearsal.snapshot()).toEqual({ state: "idle", countdownSeconds: 0 });
    expect(h.deps.play).not.toHaveBeenCalled();
  });
  it("plays the lead-in once, counts down and becomes ready", async () => {
    const h = harness();
    expect(await h.rehearsal.start(input)).toBe(true);
    expect(await h.rehearsal.start(input)).toBe(true);
    expect(h.deps.play).toHaveBeenCalledTimes(1);
    expect(h.deps.play.mock.calls[0]![0]).toEqual({ from: 5, to: 10 });
    expect(h.rehearsal.snapshot()).toMatchObject({ state: "playing-lead-in", countdownSeconds: 5, target: { start: 10, end: 12 } });
    h.tick(); h.tick();
    expect(h.rehearsal.snapshot().countdownSeconds).toBe(3);
    h.end();
    expect(h.rehearsal.snapshot()).toMatchObject({ state: "ready", countdownSeconds: 0 });
    expect(h.timers.size).toBe(0);
  });
  it("is ready at once without playing when there is no lead-in", async () => {
    const h = harness();
    expect(await h.rehearsal.start({ selection: { start: 0, end: 2 }, duration: 30 })).toBe(true);
    expect(h.rehearsal.snapshot().state).toBe("ready");
    expect(h.deps.play).not.toHaveBeenCalled();
  });
  it("reports invalid input as an error without playing", async () => {
    const h = harness();
    expect(await h.rehearsal.start({ selection: { start: 5, end: 4 }, duration: 30 })).toBe(false);
    expect(h.rehearsal.snapshot()).toMatchObject({ state: "error", problem: { code: "invalid-range" } });
    expect(h.deps.play).not.toHaveBeenCalled();
    expect(await h.rehearsal.retry()).toBe(false);
  });
  it("cancels, stops playback and can retry", async () => {
    const h = harness();
    await h.rehearsal.start(input);
    h.rehearsal.cancel();
    expect(h.deps.stop).toHaveBeenCalledTimes(1);
    expect(h.rehearsal.snapshot().state).toBe("cancelled");
    h.end(); // late callback from the stopped playback is ignored
    expect(h.rehearsal.snapshot().state).toBe("cancelled");
    expect(await h.rehearsal.retry()).toBe(true);
    expect(h.deps.play).toHaveBeenCalledTimes(2);
    expect(h.rehearsal.snapshot().state).toBe("playing-lead-in");
  });
  it("handles playback errors and rejected promises, then retries the same target", async () => {
    const h = harness();
    await h.rehearsal.start(input);
    h.fail(new Error("device lost"));
    let s = h.rehearsal.snapshot();
    expect(s.state).toBe("error");
    expect(s.problem?.message).toContain("device lost");
    expect(h.timers.size).toBe(0);
    h.deps.play.mockImplementationOnce(() => Promise.reject(new Error("blocked")));
    expect(await h.rehearsal.retry()).toBe(false);
    expect(h.rehearsal.snapshot().state).toBe("error");
    expect(await h.rehearsal.retry()).toBe(true);
    expect(h.deps.play.mock.calls.at(-1)![0]).toEqual({ from: 5, to: 10 });
    h.end();
    expect(await h.rehearsal.retry()).toBe(true);
    s = h.rehearsal.snapshot();
    expect(s.state).toBe("playing-lead-in");
  });
  it("retry with nothing to retry resolves false", async () => {
    expect(await harness().rehearsal.retry()).toBe(false);
  });
  it("dispose is idempotent and stops playback", async () => {
    const h = harness();
    await h.rehearsal.start(input);
    h.rehearsal.dispose();
    h.rehearsal.dispose();
    expect(h.deps.stop).toHaveBeenCalledTimes(1);
    expect(h.timers.size).toBe(0);
    expect(await h.rehearsal.start(input)).toBe(false);
  });
});
