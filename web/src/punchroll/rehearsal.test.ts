import { describe, expect, it, vi } from "vitest";
import { PunchRehearsal, planRehearsal, selectionFromWords } from "./rehearsal";

const words = [
  { text: "Hello", start: 1, end: 1.5 },
  { text: "brave", start: 1.6, end: 2 },
  { text: "world", start: 2.1, end: 2.8 },
];

describe("selectionFromWords", () => {
  it("spans the first start to the last end", () => {
    expect(selectionFromWords(words, 0, 1)).toEqual({ ok: true, selection: { start: 1, end: 2, text: "Hello brave" } });
  });
  it("refuses a missing transcript and bad indices", () => {
    for (const w of [null, undefined, []]) expect(selectionFromWords(w, 0, 0)).toMatchObject({ ok: false, code: "missing-transcript" });
    for (const [a, b] of [[-1, 1], [0, 3], [2, 1], [0.5, 1]]) expect(selectionFromWords(words, a!, b!)).toMatchObject({ ok: false, code: "invalid-range" });
  });
});

describe("planRehearsal", () => {
  it("takes five seconds of lead-in before the target", () => {
    const plan = planRehearsal({ selection: { start: 20, end: 22 }, duration: 60 });
    expect(plan).toMatchObject({ ok: true, leadIn: { start: 15, end: 20, editedDurationSeconds: 5 }, countdownSeconds: 5 });
  });
  it("is shorter at the start of the track, and empty at zero", () => {
    expect(planRehearsal({ selection: { start: 2.2, end: 3 }, duration: 10 })).toMatchObject({ ok: true, leadIn: { start: 0, end: 2.2 }, countdownSeconds: 3 });
    expect(planRehearsal({ selection: { start: 0, end: 3 }, duration: 10 })).toMatchObject({ ok: true, leadIn: { start: 0, end: 0, editedDurationSeconds: 0 }, countdownSeconds: 0 });
  });
  it("counts edited time: a cut stretches the source span, an insert shortens it", () => {
    const cut = planRehearsal({ selection: { start: 20, end: 22 }, duration: 60, cuts: [{ start: 16, end: 18 }] });
    expect(cut).toMatchObject({ ok: true, leadIn: { start: 13, end: 20, editedDurationSeconds: 5 } });
    const ins = planRehearsal({ selection: { start: 20, end: 22 }, duration: 60, inserts: [{ at: 18, duration: 2 }] });
    expect(ins).toMatchObject({ ok: true, leadIn: { start: 17, end: 20, editedDurationSeconds: 5 } });
  });
  it("lets leadInSeconds lower but not raise the length", () => {
    expect(planRehearsal({ selection: { start: 20, end: 22 }, duration: 60, leadInSeconds: 2 })).toMatchObject({ ok: true, leadIn: { start: 18 }, countdownSeconds: 2 });
    expect(planRehearsal({ selection: { start: 20, end: 22 }, duration: 60, leadInSeconds: 9 })).toMatchObject({ ok: true, leadIn: { start: 15 } });
    expect(planRehearsal({ selection: { start: 20, end: 22 }, duration: 60, leadInSeconds: 2.2 })).toMatchObject({ ok: true, countdownSeconds: 3 });
  });
  it("refuses invalid ranges", () => {
    for (const [start, end, duration] of [[-1, 2, 10], [3, 3, 10], [4, 3, 10], [1, 11, 10], [NaN, 2, 10], [1, 2, Infinity]])
      expect(planRehearsal({ selection: { start: start!, end: end! }, duration: duration! })).toMatchObject({ ok: false, code: "invalid-range" });
  });
});

function setup() {
  const timers: { fn: () => void; ms: number; id: number; live: boolean }[] = [];
  const calls: { from: number; to: number; end: () => void; error: (e: unknown) => void }[] = [];
  let playResult: () => void | Promise<void> = () => undefined;
  const deps = {
    play: vi.fn((segment: { from: number; to: number }, end: () => void, error: (e: unknown) => void) => {
      calls.push({ ...segment, end, error });
      return playResult();
    }),
    stop: vi.fn(),
    setTimer: (fn: () => void, ms: number) => { const t = { fn, ms, id: timers.length, live: true }; timers.push(t); return t; },
    clearTimer: (h: unknown) => { (h as { live: boolean }).live = false; },
  };
  const tick = () => { const t = timers.filter((x) => x.live).pop(); if (t) { t.live = false; t.fn(); } };
  return { deps, calls, tick, setPlay: (f: () => void | Promise<void>) => { playResult = f; } };
}
const input = { selection: { start: 20, end: 22 }, duration: 60 };

describe("PunchRehearsal", () => {
  it("does not play on construction", () => {
    const { deps } = setup();
    const r = new PunchRehearsal(deps);
    expect(r.snapshot()).toEqual({ state: "idle", countdownSeconds: 0 });
    expect(deps.play).not.toHaveBeenCalled();
  });
  it("plays the lead-in once, counts down and becomes ready", async () => {
    const { deps, calls, tick } = setup();
    const r = new PunchRehearsal(deps);
    expect(await r.start(input)).toBe(true);
    expect(await r.start(input)).toBe(true);
    expect(deps.play).toHaveBeenCalledTimes(1);
    expect(calls[0]).toMatchObject({ from: 15, to: 20 });
    expect(r.snapshot()).toMatchObject({ state: "playing-lead-in", countdownSeconds: 5, target: { start: 20, end: 22 }, leadIn: { start: 15, end: 20 } });
    tick(); tick();
    expect(r.snapshot().countdownSeconds).toBe(3);
    calls[0]!.end();
    expect(r.snapshot()).toMatchObject({ state: "ready", countdownSeconds: 0 });
    tick();
    expect(r.snapshot().countdownSeconds).toBe(0);
  });
  it("is ready at once with no lead-in", async () => {
    const { deps } = setup();
    const r = new PunchRehearsal(deps);
    expect(await r.start({ selection: { start: 0, end: 2 }, duration: 10 })).toBe(true);
    expect(r.snapshot().state).toBe("ready");
    expect(deps.play).not.toHaveBeenCalled();
  });
  it("reports invalid input without playing, and has nothing to retry", async () => {
    const { deps } = setup();
    const r = new PunchRehearsal(deps);
    expect(await r.start({ selection: { start: 5, end: 4 }, duration: 10 })).toBe(false);
    expect(r.snapshot()).toMatchObject({ state: "error", problem: { code: "invalid-range" } });
    expect(deps.play).not.toHaveBeenCalled();
    expect(await r.retry()).toBe(false);
  });
  it("cancels playback and retries the same target", async () => {
    const { deps, calls } = setup();
    const r = new PunchRehearsal(deps);
    await r.start(input);
    r.cancel();
    expect(deps.stop).toHaveBeenCalledTimes(1);
    expect(r.snapshot().state).toBe("cancelled");
    calls[0]!.end(); // a late event from the cancelled run changes nothing
    expect(r.snapshot().state).toBe("cancelled");
    expect(await r.retry()).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ from: 15, to: 20 });
    calls[1]!.end();
    expect(await r.retry()).toBe(true);
    expect(deps.play).toHaveBeenCalledTimes(3);
  });
  it("turns an interruption into a readable error, from the callback or a rejected promise", async () => {
    const a = setup();
    const r = new PunchRehearsal(a.deps);
    await r.start(input);
    a.calls[0]!.error(new Error("device lost"));
    expect(r.snapshot()).toMatchObject({ state: "error", problem: { code: "playback-failed" }, target: { start: 20 } });
    expect(r.snapshot().problem!.message).toContain("device lost");
    expect(await r.retry()).toBe(true);
    expect(r.snapshot().state).toBe("playing-lead-in");

    const b = setup();
    b.setPlay(() => Promise.reject(new Error("blocked")));
    const q = new PunchRehearsal(b.deps);
    expect(await q.start(input)).toBe(false);
    expect(q.snapshot().state).toBe("error");
    b.setPlay(() => undefined);
    expect(await q.retry()).toBe(true);
  });
  it("dispose stops playback once", async () => {
    const { deps, calls } = setup();
    const r = new PunchRehearsal(deps);
    await r.start(input);
    r.dispose(); r.dispose();
    expect(deps.stop).toHaveBeenCalledTimes(1);
    calls[0]!.end();
    expect(r.snapshot().state).not.toBe("ready");
    expect(await r.start(input)).toBe(false);
  });
});
