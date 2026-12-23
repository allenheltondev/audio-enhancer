import { describe, expect, it, vi } from "vitest";
import { LEAD_IN_DEFAULT, PunchRehearsal, planRehearsal, selectionFromWords, type PlanInput, type RehearsalDeps, type Selection } from "./rehearsal";

const w = (text: string, start: number, end: number) => ({ text, start, end });
const words = [w("a", 0.5, 1.0), w("b", 1.2, 1.6), w("c", 1.7, 2.0), w("d", 3.0, 3.5), w("e", 3.6, 4.0)];

describe("selectionFromWords", () => {
  it("refuses a missing transcript", () => {
    for (const input of [null, undefined, []] as const) {
      const r = selectionFromWords(input, 0, 0);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe("missing-transcript");
    }
  });

  it("refuses out-of-bounds and reversed indices", () => {
    for (const [first, last] of [[-1, 0], [0, 5], [3, 2], [0, 100], [1.5, 2]] as const) {
      const r = selectionFromWords(words, first, last);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe("invalid-range");
    }
  });

  it("spans the first word's start to the last word's end with joined text", () => {
    const r = selectionFromWords(words, 1, 3);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.selection.start).toBe(1.2);
      expect(r.selection.end).toBe(3.5);
      expect(r.selection.text).toBe("b c d");
    }
  });

  it("handles a single word", () => {
    const r = selectionFromWords(words, 0, 0);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.selection).toEqual({ start: 0.5, end: 1.0, text: "a" });
    }
  });
});

describe("planRehearsal", () => {
  const sel: Selection = { start: 10, end: 12 };

  it("refuses ranges outside the recording or reversed", () => {
    const cases: PlanInput[] = [
      { selection: { start: -1, end: 5 }, duration: 20 },
      { selection: { start: 5, end: 5 }, duration: 20 },
      { selection: { start: 5, end: 4 }, duration: 20 },
      { selection: { start: 5, end: 21 }, duration: 20 },
      { selection: { start: Number.NaN, end: 5 }, duration: 20 },
      { selection: { start: 5, end: Number.POSITIVE_INFINITY }, duration: 20 },
      { selection: sel, duration: Number.NaN },
    ];
    for (const input of cases) {
      const r = planRehearsal(input);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe("invalid-range");
    }
  });

  it("gives a 5 edited-second lead-in by default, ending at the target start", () => {
    const r = planRehearsal({ selection: sel, duration: 20 });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.leadIn.start).toBe(5);
      expect(r.leadIn.end).toBe(10);
      expect(r.leadIn.editedDurationSeconds).toBe(5);
      expect(r.countdownSeconds).toBe(5);
      expect(r.target).toEqual(sel);
    }
  });

  it("is as long as available at the start of the track", () => {
    const r = planRehearsal({ selection: { start: 2, end: 4 }, duration: 20 });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.leadIn.start).toBe(0);
      expect(r.leadIn.end).toBe(2);
      expect(r.leadIn.editedDurationSeconds).toBe(2);
      expect(r.countdownSeconds).toBe(2);
    }
  });

  it("is zero at the very start of the track", () => {
    const r = planRehearsal({ selection: { start: 0, end: 2 }, duration: 20 });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.leadIn.start).toBe(0);
      expect(r.leadIn.end).toBe(0);
      expect(r.leadIn.editedDurationSeconds).toBe(0);
      expect(r.countdownSeconds).toBe(0);
    }
  });

  it("lets leadInSeconds lower the lead-in, capped at the default", () => {
    const short = planRehearsal({ selection: sel, duration: 20, leadInSeconds: 2 });
    expect(short.ok).toBe(true);
    if (short.ok) {
      expect(short.leadIn.start).toBe(8);
      expect(short.leadIn.editedDurationSeconds).toBe(2);
      expect(short.countdownSeconds).toBe(2);
    }
    const long = planRehearsal({ selection: sel, duration: 20, leadInSeconds: 99 });
    expect(long.ok).toBe(true);
    if (long.ok) expect(long.leadIn.editedDurationSeconds).toBe(LEAD_IN_DEFAULT);
    const zero = planRehearsal({ selection: sel, duration: 20, leadInSeconds: 0 });
    expect(zero.ok).toBe(true);
    if (zero.ok) expect(zero.leadIn.editedDurationSeconds).toBe(0);
  });

  it("stretches the source span across a cut before the target", () => {
    // A 3-second cut from 6 to 9: 5 edited seconds before 10 reach back to source time 2.
    const r = planRehearsal({ selection: sel, duration: 20, cuts: [{ start: 6, end: 9 }] });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.leadIn.start).toBe(2);
      expect(r.leadIn.end).toBe(10);
      expect(r.leadIn.end - r.leadIn.start).toBe(8); // source span exceeds 5s
      expect(r.leadIn.editedDurationSeconds).toBe(5);
      expect(r.countdownSeconds).toBe(5);
    }
  });

  it("shortens the source span across an added pause before the target", () => {
    // A 2-second pause added at 7: 5 edited seconds before 10 reach back to source time 7.
    const r = planRehearsal({ selection: sel, duration: 20, inserts: [{ at: 7, duration: 2 }] });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.leadIn.end - r.leadIn.start).toBeLessThan(5); // source span is shorter
      expect(r.leadIn.editedDurationSeconds).toBeLessThanOrEqual(5);
      expect(r.leadIn.end).toBe(10);
    }
  });

  it("rounds the countdown up from the edited lead-in duration", () => {
    const r = planRehearsal({ selection: { start: 10.4, end: 12 }, duration: 20, leadInSeconds: 3 });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.leadIn.editedDurationSeconds).toBeCloseTo(3, 5);
      expect(r.countdownSeconds).toBe(3);
    }
    const fractional = planRehearsal({ selection: { start: 10, end: 12 }, duration: 20, leadInSeconds: 2.5 });
    expect(fractional.ok).toBe(true);
    if (fractional.ok) expect(fractional.countdownSeconds).toBe(3); // ceil(2.5)
  });
});

// ---- PunchRehearsal controller ----

function makeDeps(overrides: Partial<RehearsalDeps> = {}) {
  const calls = { play: [] as { from: number; to: number }[], stop: 0 };
  const timers = new Map<unknown, () => void>();
  let nextHandle = 1;
  const { play: overridePlay, stop: overrideStop, ...rest } = overrides;
  const deps: RehearsalDeps = {
    play: vi.fn((segment: { from: number; to: number }, onEnded: () => void, onError: (e: unknown) => void) => {
      calls.play.push(segment);
      return overridePlay?.(segment, onEnded, onError);
    }),
    stop: vi.fn(() => { calls.stop++; overrideStop?.(); }),
    setTimer: vi.fn((fn: () => void, _ms: number) => {
      const handle = nextHandle++;
      timers.set(handle, fn);
      return handle;
    }),
    clearTimer: vi.fn((handle: unknown) => { timers.delete(handle); }),
    ...rest,
  };
  return { deps, calls, timers };
}

const input: PlanInput = { selection: { start: 10, end: 12 }, duration: 20 };

describe("PunchRehearsal", () => {
  it("never plays on construction or snapshot", () => {
    const { deps, calls } = makeDeps();
    const r = new PunchRehearsal(deps);
    expect(r.snapshot().state).toBe("idle");
    expect(r.snapshot().countdownSeconds).toBe(0);
    r.snapshot();
    expect(calls.play).toHaveLength(0);
    expect(deps.play).not.toHaveBeenCalled();
  });

  it("resolves false with state error on invalid input and never plays", async () => {
    const { deps, calls } = makeDeps();
    const r = new PunchRehearsal(deps);
    const ok = await r.start({ selection: { start: 5, end: 4 }, duration: 20 });
    expect(ok).toBe(false);
    const snap = r.snapshot();
    expect(snap.state).toBe("error");
    expect(snap.problem?.code).toBe("invalid-range");
    expect(snap.problem?.message).toBeTruthy();
    expect(calls.play).toHaveLength(0);
  });

  it("plays exactly the lead-in segment once; repeated start does not replay", async () => {
    const { deps, calls } = makeDeps();
    const r = new PunchRehearsal(deps);
    expect(await r.start(input)).toBe(true);
    expect(calls.play).toEqual([{ from: 5, to: 10 }]);
    const snap = r.snapshot();
    expect(snap.state).toBe("playing-lead-in");
    expect(snap.target).toEqual(input.selection);
    expect(snap.leadIn).toEqual({ start: 5, end: 10, editedDurationSeconds: 5 });
    expect(snap.countdownSeconds).toBe(5);
    // A repeated start while playing does not replay.
    expect(await r.start(input)).toBe(true);
    expect(calls.play).toHaveLength(1);
  });

  it("ticks the countdown down each second via the injected timer", async () => {
    const { deps, timers } = makeDeps();
    const r = new PunchRehearsal(deps);
    await r.start(input);
    expect(r.snapshot().countdownSeconds).toBe(5);
    // Fire the timer five times; the countdown ticks down and stops at 0.
    for (let i = 0; i < 6; i++) {
      const entries = [...timers.entries()];
      if (entries.length === 0) break;
      const [, fn] = entries[0]!;
      timers.clear();
      fn();
    }
    expect(r.snapshot().countdownSeconds).toBe(0);
    expect(r.snapshot().state).toBe("playing-lead-in"); // still playing until onEnded
  });

  it("goes to ready with countdown 0 when playback ends", async () => {
    let onEnded: (() => void) | undefined;
    const { deps } = makeDeps({
      play: (segment, ended) => { onEnded = ended; },
    });
    const r = new PunchRehearsal(deps);
    await r.start(input);
    expect(r.snapshot().state).toBe("playing-lead-in");
    onEnded!();
    const snap = r.snapshot();
    expect(snap.state).toBe("ready");
    expect(snap.countdownSeconds).toBe(0);
  });

  it("is ready immediately without playing when the lead-in is zero", async () => {
    const { deps, calls } = makeDeps();
    const r = new PunchRehearsal(deps);
    const ok = await r.start({ selection: { start: 0, end: 2 }, duration: 20 });
    expect(ok).toBe(true);
    expect(calls.play).toHaveLength(0);
    const snap = r.snapshot();
    expect(snap.state).toBe("ready");
    expect(snap.countdownSeconds).toBe(0);
  });

  it("cancel during lead-in stops playback and goes to cancelled", async () => {
    const { deps, calls } = makeDeps();
    const r = new PunchRehearsal(deps);
    await r.start(input);
    expect(r.snapshot().state).toBe("playing-lead-in");
    r.cancel();
    const snap = r.snapshot();
    expect(snap.state).toBe("cancelled");
    expect(snap.countdownSeconds).toBe(0);
    expect(calls.stop).toBe(1);
  });

  it("cancel outside lead-in does nothing", async () => {
    const { deps, calls } = makeDeps();
    const r = new PunchRehearsal(deps);
    r.cancel();
    expect(r.snapshot().state).toBe("idle");
    expect(calls.stop).toBe(0);
  });

  it("goes to error with a human-readable problem when playback errors", async () => {
    let onError: ((e: unknown) => void) | undefined;
    const { deps } = makeDeps({
      play: (_segment, _ended, error) => { onError = error; },
    });
    const r = new PunchRehearsal(deps);
    await r.start(input);
    onError!(new Error("Audio element failed"));
    const snap = r.snapshot();
    expect(snap.state).toBe("error");
    expect(snap.problem?.message).toBe("Audio element failed");
  });

  it("goes to error when the play promise rejects", async () => {
    const { deps } = makeDeps({
      play: () => Promise.reject(new Error("Not allowed to play")),
    });
    const r = new PunchRehearsal(deps);
    const ok = await r.start(input);
    expect(ok).toBe(false);
    const snap = r.snapshot();
    expect(snap.state).toBe("error");
    expect(snap.problem?.message).toBe("Not allowed to play");
  });

  it("retry restarts the same target after an error", async () => {
    let fail = true;
    const { deps, calls } = makeDeps({
      play: () => (fail ? Promise.reject(new Error("boom")) : undefined),
    });
    const r = new PunchRehearsal(deps);
    await r.start(input);
    expect(r.snapshot().state).toBe("error");
    fail = false; // playback works now
    expect(await r.retry()).toBe(true);
    expect(r.snapshot().state).toBe("playing-lead-in");
    expect(calls.play).toHaveLength(2);
    expect(calls.play[1]).toEqual({ from: 5, to: 10 });
  });

  it("retry restarts after cancel and after ready", async () => {
    let onEnded: (() => void) | undefined;
    const { deps, calls } = makeDeps({
      play: (_segment, ended) => { onEnded = ended; },
    });
    const r = new PunchRehearsal(deps);
    await r.start(input);
    r.cancel();
    expect(r.snapshot().state).toBe("cancelled");
    expect(await r.retry()).toBe(true);
    expect(r.snapshot().state).toBe("playing-lead-in");
    expect(calls.play).toHaveLength(2);
    // Finish, then retry from ready.
    onEnded!();
    expect(r.snapshot().state).toBe("ready");
    expect(await r.retry()).toBe(true);
    expect(calls.play).toHaveLength(3);
  });

  it("retry with nothing to retry resolves false", async () => {
    const { deps } = makeDeps();
    const r = new PunchRehearsal(deps);
    expect(await r.retry()).toBe(false);
    expect(r.snapshot().state).toBe("idle");
  });

  it("dispose is idempotent and stops active playback", async () => {
    const { deps, calls } = makeDeps();
    const r = new PunchRehearsal(deps);
    await r.start(input);
    r.dispose();
    expect(calls.stop).toBe(1);
    r.dispose();
    expect(calls.stop).toBe(1); // second call does nothing
    // Start after dispose resolves false and does not play.
    expect(await r.start(input)).toBe(false);
    expect(calls.play).toHaveLength(1);
    expect(await r.retry()).toBe(false);
  });

  it("works without an injected timer (countdown holds until playback ends)", async () => {
    let onEnded: (() => void) | undefined;
    const { deps, calls } = makeDeps({
      play: (_segment, ended) => { onEnded = ended; },
      setTimer: undefined,
      clearTimer: undefined,
    });
    const r = new PunchRehearsal(deps);
    await r.start(input);
    expect(r.snapshot().countdownSeconds).toBe(5);
    expect(calls.play).toHaveLength(1);
    onEnded!();
    expect(r.snapshot().state).toBe("ready");
    expect(r.snapshot().countdownSeconds).toBe(0);
  });

  it("a late onEnded after cancel does not change the state", async () => {
    let onEnded: (() => void) | undefined;
    const { deps } = makeDeps({
      play: (_segment, ended) => { onEnded = ended; },
    });
    const r = new PunchRehearsal(deps);
    await r.start(input);
    r.cancel();
    expect(r.snapshot().state).toBe("cancelled");
    onEnded!(); // the audio element fires ended after stop in some browsers
    expect(r.snapshot().state).toBe("cancelled");
  });
});
