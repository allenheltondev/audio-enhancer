import { describe, expect, it, vi } from "vitest";
import { PunchRehearsal, planRehearsal, selectionFromWords } from "./rehearsal";

const words = [{ text: "Hello", start: 1, end: 1.4 }, { text: "big", start: 1.5, end: 1.8 }, { text: "world", start: 2, end: 2.5 }];
const sel = (start: number, end = start + 1) => ({ start, end });

describe("selectionFromWords", () => {
  it("spans first start to last end", () => {
    expect(selectionFromWords(words, 0, 1)).toEqual({ ok: true, selection: { start: 1, end: 1.8, text: "Hello big" } });
  });
  it("refuses missing transcripts and bad indices", () => {
    for (const w of [null, undefined, []]) expect(selectionFromWords(w, 0, 0)).toMatchObject({ ok: false, code: "missing-transcript" });
    for (const [a, b] of [[-1, 1], [0, 3], [2, 1], [0.5, 1]]) expect(selectionFromWords(words, a!, b!)).toMatchObject({ ok: false, code: "invalid-range" });
  });
});

describe("planRehearsal", () => {
  it("uses five seconds of lead-in", () => {
    const p = planRehearsal({ selection: sel(20), duration: 60 });
    expect(p).toMatchObject({ ok: true, leadIn: { start: 15, end: 20, editedDurationSeconds: 5 }, countdownSeconds: 5 });
  });
  it("honours a shorter leadInSeconds and rounds the countdown up", () => {
    expect(planRehearsal({ selection: sel(20), duration: 60, leadInSeconds: 2.2 })).toMatchObject({ leadIn: { start: 17.8 }, countdownSeconds: 3 });
    expect(planRehearsal({ selection: sel(20), duration: 60, leadInSeconds: 99 })).toMatchObject({ leadIn: { start: 15 } });
  });
  it("is shorter at the start of the track", () => {
    expect(planRehearsal({ selection: sel(2), duration: 60 })).toMatchObject({ leadIn: { start: 0, end: 2, editedDurationSeconds: 2 }, countdownSeconds: 2 });
    expect(planRehearsal({ selection: sel(0), duration: 60 })).toMatchObject({ leadIn: { start: 0, end: 0, editedDurationSeconds: 0 }, countdownSeconds: 0 });
  });
  it("reaches further back across a cut", () => {
    const p = planRehearsal({ selection: sel(20), duration: 60, cuts: [{ start: 16, end: 18 }] });
    expect(p).toMatchObject({ ok: true, leadIn: { start: 13, end: 20, editedDurationSeconds: 5 } });
  });
  it("covers less source across an added pause", () => {
    const p = planRehearsal({ selection: sel(20), duration: 60, inserts: [{ at: 18, duration: 2 }] });
    expect(p).toMatchObject({ ok: true, leadIn: { start: 17, end: 20, editedDurationSeconds: 5 } });
  });
  it("ignores pauses inside cuts", () => {
    const p = planRehearsal({ selection: sel(20), duration: 60, cuts: [{ start: 16, end: 18 }], inserts: [{ at: 17, duration: 2 }] });
    expect(p).toMatchObject({ leadIn: { start: 13 } });
  });
  it("refuses invalid ranges", () => {
    for (const [s, e, d] of [[-1, 2, 10], [3, 3, 10], [4, 3, 10], [1, 11, 10], [NaN, 2, 10], [1, 2, Infinity]] as const)
      expect(planRehearsal({ selection: { start: s, end: e }, duration: d })).toMatchObject({ ok: false, code: "invalid-range" });
  });
});

function harness(playImpl?: (seg: any, ended: () => void, error: (e: unknown) => void) => void | Promise<void>) {
  const timers: { fn: () => void; ms: number; id: number; live: boolean }[] = [];
  let ended = () => {}, error = (_: unknown) => {};
  const play = vi.fn((seg: any, e: () => void, er: (e: unknown) => void) => { ended = e; error = er; return playImpl?.(seg, e, er); });
  const stop = vi.fn();
  const r = new PunchRehearsal({
    play, stop,
    setTimer: (fn, ms) => { const t = { fn, ms, id: timers.length, live: true }; timers.push(t); return t; },
    clearTimer: (h) => { (h as any).live = false; },
  });
  const tick = () => { const t = timers.filter((x) => x.live).pop(); if (t) { t.live = false; t.fn(); } };
  return { r, play, stop, tick, end: () => ended(), fail: (e: unknown) => error(e) };
}
const input = { selection: sel(20), duration: 60 };

describe("PunchRehearsal", () => {
  it("never plays on construction", () => {
    const h = harness();
    expect(h.r.snapshot()).toMatchObject({ state: "idle", countdownSeconds: 0 });
    expect(h.play).not.toHaveBeenCalled();
  });
  it("errors on invalid input without playing", async () => {
    const h = harness();
    expect(await h.r.start({ selection: sel(5, 4), duration: 10 })).toBe(false);
    expect(h.r.snapshot()).toMatchObject({ state: "error", problem: { code: "invalid-range" } });
    expect(h.play).not.toHaveBeenCalled();
    expect(await h.r.retry()).toBe(false);
  });
  it("plays the lead-in once, counts down, and becomes ready", async () => {
    const h = harness();
    expect(await h.r.start(input)).toBe(true);
    expect(await h.r.start(input)).toBe(true);
    expect(h.play).toHaveBeenCalledTimes(1);
    expect(h.play.mock.calls[0]![0]).toEqual({ from: 15, to: 20 });
    expect(h.r.snapshot()).toMatchObject({ state: "playing-lead-in", countdownSeconds: 5, target: { start: 20 } });
    h.tick(); h.tick();
    expect(h.r.snapshot().countdownSeconds).toBe(3);
    h.end();
    expect(h.r.snapshot()).toMatchObject({ state: "ready", countdownSeconds: 0 });
    h.tick();
    expect(h.r.snapshot().countdownSeconds).toBe(0);
  });
  it("is ready immediately with no lead-in", async () => {
    const h = harness();
    expect(await h.r.start({ selection: sel(0), duration: 10 })).toBe(true);
    expect(h.r.snapshot().state).toBe("ready");
    expect(h.play).not.toHaveBeenCalled();
  });
  it("cancels and retries", async () => {
    const h = harness();
    await h.r.start(input);
    h.r.cancel();
    expect(h.stop).toHaveBeenCalledTimes(1);
    expect(h.r.snapshot().state).toBe("cancelled");
    h.end();
    expect(h.r.snapshot().state).toBe("cancelled");
    expect(await h.r.retry()).toBe(true);
    expect(h.play).toHaveBeenCalledTimes(2);
    expect(h.r.snapshot()).toMatchObject({ state: "playing-lead-in", countdownSeconds: 5 });
  });
  it("reports a playback error and retries the same target", async () => {
    const h = harness();
    await h.r.start(input);
    h.fail(new Error("device lost"));
    const s = h.r.snapshot();
    expect(s.state).toBe("error");
    expect(s.problem?.message).toMatch(/interrupted/);
    expect(await h.r.retry()).toBe(true);
    expect(h.play).toHaveBeenCalledTimes(2);
    expect(h.play.mock.calls[1]![0]).toEqual({ from: 15, to: 20 });
  });
  it("treats a rejected play promise as an interruption", async () => {
    const h = harness(() => Promise.reject(new Error("blocked")));
    expect(await h.r.start(input)).toBe(false);
    expect(h.r.snapshot()).toMatchObject({ state: "error", problem: { code: "playback-failed" } });
  });
  it("retries after ready, and dispose is idempotent", async () => {
    const h = harness();
    await h.r.start(input); h.end();
    expect(await h.r.retry()).toBe(true);
    expect(h.play).toHaveBeenCalledTimes(2);
    h.r.dispose(); h.r.dispose();
    expect(h.stop).toHaveBeenCalledTimes(1);
    expect(await h.r.start(input)).toBe(false);
  });
});
