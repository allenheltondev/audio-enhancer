import { describe, expect, it, vi } from "vitest";
import { PunchRehearsal, planRehearsal, selectionFromWords, type Selection } from "./rehearsal";

const w = (text: string, start: number, end: number) => ({ text, start, end });
const words = [w("a", 0.5, 1.0), w("b", 1.2, 1.6), w("c", 1.7, 2.0), w("d", 3.0, 3.5), w("e", 3.6, 4.0)];

describe("selectionFromWords", () => {
  it("refuses a missing transcript", () => {
    expect(selectionFromWords(null, 0, 0)).toEqual({ ok: false, code: "missing-transcript", message: expect.any(String) });
    expect(selectionFromWords(undefined, 0, 0)).toEqual({ ok: false, code: "missing-transcript", message: expect.any(String) });
    expect(selectionFromWords([], 0, 0)).toEqual({ ok: false, code: "missing-transcript", message: expect.any(String) });
  });

  it("refuses out-of-bounds and reversed indices", () => {
    expect(selectionFromWords(words, -1, 2).ok).toBe(false);
    expect(selectionFromWords(words, 0, 5).ok).toBe(false);
    expect(selectionFromWords(words, 3, 1).ok).toBe(false);
    expect(selectionFromWords(words, 0, 0.5).ok).toBe(false);
    const r = selectionFromWords(words, -1, 2);
    expect(r.ok ? "" : r.code).toBe("invalid-range");
  });

  it("spans the first word's start to the last word's end, with joined text", () => {
    const r = selectionFromWords(words, 1, 3);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.selection.start).toBe(1.2);
      expect(r.selection.end).toBe(3.5);
      expect(r.selection.text).toBe("b c d");
    }
    const single = selectionFromWords(words, 0, 0);
    expect(single.ok).toBe(true);
    if (single.ok) expect(single.selection).toEqual({ start: 0.5, end: 1.0, text: "a" });
  });
});

describe("planRehearsal", () => {
  const sel: Selection = { start: 10, end: 12, text: "hello world" };

  it("refuses ranges outside the recording", () => {
    const cases: Selection[] = [
      { start: -1, end: 2 },
      { start: 5, end: 5 },
      { start: 5, end: 4 },
      { start: 0, end: 101 },
      { start: Number.NaN, end: 2 },
      { start: 0, end: Number.POSITIVE_INFINITY },
    ];
    for (const selection of cases) {
      const r = planRehearsal({ selection, duration: 100 });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe("invalid-range");
    }
    expect(planRehearsal({ selection: sel, duration: Number.NaN }).ok).toBe(false);
  });

  it("gives a five-second lead-in by default, ending at the target start", () => {
    const r = planRehearsal({ selection: sel, duration: 100 });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.leadIn.start).toBe(5);
      expect(r.leadIn.end).toBe(10);
      expect(r.leadIn.editedDurationSeconds).toBe(5);
      expect(r.countdownSeconds).toBe(5);
      expect(r.target).toEqual(sel);
    }
  });

  it("shortens the lead-in at the start of the track", () => {
    const r = planRehearsal({ selection: { start: 2, end: 4 }, duration: 100 });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.leadIn.start).toBe(0);
      expect(r.leadIn.end).toBe(2);
      expect(r.leadIn.editedDurationSeconds).toBe(2);
      expect(r.countdownSeconds).toBe(2);
    }
  });

  it("gives a zero lead-in when the target starts at zero", () => {
    const r = planRehearsal({ selection: { start: 0, end: 4 }, duration: 100 });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.leadIn.editedDurationSeconds).toBe(0);
      expect(r.countdownSeconds).toBe(0);
    }
  });

  it("lets leadInSeconds lower the cap but not raise it", () => {
    const lower = planRehearsal({ selection: sel, duration: 100, leadInSeconds: 2 });
    expect(lower.ok).toBe(true);
    if (lower.ok) expect(lower.leadIn.editedDurationSeconds).toBe(2);
    const higher = planRehearsal({ selection: sel, duration: 100, leadInSeconds: 30 });
    expect(higher.ok).toBe(true);
    if (higher.ok) expect(higher.leadIn.editedDurationSeconds).toBe(5);
  });

  it("extends the source span across a cut (edited time, not source time, is capped)", () => {
    // A 3-second cut inside the lead-in region: 5 edited seconds reach 8 source seconds back.
    const r = planRehearsal({ selection: sel, duration: 100, cuts: [{ start: 6, end: 9 }] });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.leadIn.end).toBe(10);
      expect(r.leadIn.start).toBe(2);
      expect(r.leadIn.editedDurationSeconds).toBeCloseTo(5);
      expect(r.leadIn.end - r.leadIn.start).toBe(8);
    }
  });

  it("shortens the source span across an inserted pause", () => {
    // A 2-second insert before the target: 5 edited seconds reach only 3 source seconds back.
    const r = planRehearsal({ selection: sel, duration: 100, inserts: [{ at: 8, duration: 2 }] });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.leadIn.end).toBe(10);
      expect(r.leadIn.start).toBe(7);
      expect(r.leadIn.editedDurationSeconds).toBeCloseTo(5);
      expect(r.leadIn.end - r.leadIn.start).toBe(3);
    }
  });

  it("rounds the countdown up from the edited lead-in duration", () => {
    const r = planRehearsal({ selection: { start: 10.4, end: 12 }, duration: 100 });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.leadIn.editedDurationSeconds).toBeCloseTo(5);
      expect(r.countdownSeconds).toBe(5);
    }
    const short = planRehearsal({ selection: { start: 2.2, end: 4 }, duration: 100 });
    expect(short.ok).toBe(true);
    if (short.ok) expect(short.countdownSeconds).toBe(3); // ceil(2.2)
  });
});

// ---- PunchRehearsal controller ----

function makeDeps(overrides: Partial<{
  play: (segment: { from: number; to: number }, onEnded: () => void, onError: (e: unknown) => void) => void | Promise<void>;
  stop: () => void;
}> = {}) {
  const calls = { play: [] as { from: number; to: number }[], stop: 0 };
  let ended: (() => void) | undefined;
  let failed: ((e: unknown) => void) | undefined;
  const deps = {
    play: vi.fn((segment: { from: number; to: number }, onEnded: () => void, onError: (e: unknown) => void) => {
      calls.play.push(segment);
      ended = onEnded;
      failed = onError;
      return overrides.play ? overrides.play(segment, onEnded, onError) : undefined;
    }),
    stop: vi.fn(() => { calls.stop++; overrides.stop?.(); }),
  };
  return { deps, calls, fireEnded: () => ended?.(), fireError: (e: unknown) => failed?.(e) };
}

function makeTimers() {
  const timers = new Map<unknown, () => void>();
  let next = 0;
  return {
    setTimer: (fn: () => void, _ms: number) => { const h = ++next; timers.set(h, fn); return h; },
    clearTimer: (h: unknown) => { timers.delete(h); },
    // Fire the oldest pending timer once, like a real timeout: it is done afterwards.
    tick: () => {
      const entry = timers.entries().next().value as [unknown, () => void] | undefined;
      if (!entry) return;
      timers.delete(entry[0]);
      entry[1]();
    },
    pending: () => timers.size,
  };
}

const input = { selection: { start: 10, end: 12, text: "hi" }, duration: 100 };

describe("PunchRehearsal", () => {
  it("never plays on construction or snapshot", () => {
    const { deps, calls } = makeDeps();
    const r = new PunchRehearsal(deps);
    expect(r.snapshot().state).toBe("idle");
    expect(r.snapshot().countdownSeconds).toBe(0);
    expect(calls.play.length).toBe(0);
  });

  it("resolves false and shows the problem on invalid input, without playing", async () => {
    const { deps, calls } = makeDeps();
    const r = new PunchRehearsal(deps);
    const ok = await r.start({ selection: { start: 5, end: 2 }, duration: 100 });
    expect(ok).toBe(false);
    expect(calls.play.length).toBe(0);
    const s = r.snapshot();
    expect(s.state).toBe("error");
    expect(s.problem?.code).toBe("invalid-range");
    expect(s.problem?.message).toBeTruthy();
  });

  it("plays the lead-in once and shows target and lead-in in the snapshot", async () => {
    const { deps, calls } = makeDeps();
    const r = new PunchRehearsal(deps);
    const ok = await r.start(input);
    expect(ok).toBe(true);
    expect(calls.play).toEqual([{ from: 5, to: 10 }]);
    const s = r.snapshot();
    expect(s.state).toBe("playing-lead-in");
    expect(s.target).toEqual(input.selection);
    expect(s.leadIn).toEqual({ start: 5, end: 10, editedDurationSeconds: 5 });
    expect(s.countdownSeconds).toBe(5);
  });

  it("does not replay when start is called again while playing", async () => {
    const { deps, calls } = makeDeps();
    const r = new PunchRehearsal(deps);
    await r.start(input);
    await r.start(input);
    expect(calls.play.length).toBe(1);
  });

  it("ticks the countdown down each second via the injected timer", async () => {
    const { deps } = makeDeps();
    const timers = makeTimers();
    const r = new PunchRehearsal({ ...deps, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    await r.start(input);
    expect(r.snapshot().countdownSeconds).toBe(5);
    timers.tick();
    expect(r.snapshot().countdownSeconds).toBe(4);
    timers.tick();
    expect(r.snapshot().countdownSeconds).toBe(3);
  });

  it("becomes ready with countdown 0 when playback ends", async () => {
    const { deps, fireEnded } = makeDeps();
    const r = new PunchRehearsal(deps);
    await r.start(input);
    fireEnded();
    const s = r.snapshot();
    expect(s.state).toBe("ready");
    expect(s.countdownSeconds).toBe(0);
  });

  it("is ready immediately without playing when the lead-in is zero", async () => {
    const { deps, calls } = makeDeps();
    const r = new PunchRehearsal(deps);
    const ok = await r.start({ selection: { start: 0, end: 4 }, duration: 100 });
    expect(ok).toBe(true);
    expect(calls.play.length).toBe(0);
    expect(r.snapshot().state).toBe("ready");
    expect(r.snapshot().countdownSeconds).toBe(0);
  });

  it("cancels during the lead-in: stops playback and shows cancelled", async () => {
    const { deps, calls } = makeDeps();
    const r = new PunchRehearsal(deps);
    await r.start(input);
    r.cancel();
    expect(calls.stop).toBe(1);
    expect(r.snapshot().state).toBe("cancelled");
  });

  it("shows a human-readable problem when playback errors, and retry restarts", async () => {
    const { deps, fireError, calls } = makeDeps();
    const r = new PunchRehearsal(deps);
    await r.start(input);
    fireError(new Error("device busy"));
    const s = r.snapshot();
    expect(s.state).toBe("error");
    expect(s.problem?.code).toBe("playback");
    expect(s.problem?.message).toContain("device busy");

    const ok = await r.retry();
    expect(ok).toBe(true);
    expect(calls.play.length).toBe(2);
    expect(r.snapshot().state).toBe("playing-lead-in");
  });

  it("shows an error when the play promise rejects", async () => {
    const { deps } = makeDeps({
      play: () => Promise.reject(new Error("no source")),
    });
    const r = new PunchRehearsal(deps);
    await r.start(input);
    // Let the rejection land.
    await Promise.resolve();
    await Promise.resolve();
    const s = r.snapshot();
    expect(s.state).toBe("error");
    expect(s.problem?.message).toContain("no source");
  });

  it("retry restarts after cancel and after ready", async () => {
    const { deps, calls, fireEnded } = makeDeps();
    const r = new PunchRehearsal(deps);
    await r.start(input);
    r.cancel();
    expect(await r.retry()).toBe(true);
    expect(calls.play.length).toBe(2);
    fireEnded();
    expect(r.snapshot().state).toBe("ready");
    expect(await r.retry()).toBe(true);
    expect(calls.play.length).toBe(3);
  });

  it("retry with nothing to retry resolves false", async () => {
    const { deps, calls } = makeDeps();
    const r = new PunchRehearsal(deps);
    expect(await r.retry()).toBe(false);
    expect(calls.play.length).toBe(0);
  });

  it("dispose is idempotent and stops active playback", async () => {
    const { deps, calls } = makeDeps();
    const r = new PunchRehearsal(deps);
    await r.start(input);
    r.dispose();
    expect(calls.stop).toBe(1);
    r.dispose();
    expect(calls.stop).toBe(1);
    expect(await r.start(input)).toBe(false);
    expect(calls.play.length).toBe(1);
  });

  it("stops the countdown timer when playback ends or is cancelled", async () => {
    const { deps, fireEnded } = makeDeps();
    const timers = makeTimers();
    const r = new PunchRehearsal({ ...deps, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    await r.start(input);
    expect(timers.pending()).toBe(1);
    fireEnded();
    expect(timers.pending()).toBe(0);

    await r.start(input);
    expect(timers.pending()).toBe(1);
    r.cancel();
    expect(timers.pending()).toBe(0);
  });
});
