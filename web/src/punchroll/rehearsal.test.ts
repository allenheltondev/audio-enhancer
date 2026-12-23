import { describe, expect, it, vi } from "vitest";
import { PunchRehearsal, planRehearsal, selectionFromWords } from "./rehearsal";

const w = (text: string, start: number, end: number) => ({ text, start, end });
const words = [w("a", 0.5, 1.0), w("b", 1.2, 1.6), w("c", 1.7, 2.0), w("d", 3.0, 3.5), w("e", 3.6, 4.0)];

describe("selectionFromWords", () => {
  it("spans the first word's start to the last word's end with joined text", () => {
    const r = selectionFromWords(words, 1, 3);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.selection.start).toBe(1.2);
      expect(r.selection.end).toBe(3.5);
      expect(r.selection.text).toBe("b c d");
    }
  });

  it("refuses with missing-transcript for null or empty words", () => {
    expect(selectionFromWords(null, 0, 0)).toEqual({ ok: false, code: "missing-transcript", message: expect.any(String) });
    expect(selectionFromWords(undefined, 0, 0)).toEqual({ ok: false, code: "missing-transcript", message: expect.any(String) });
    expect(selectionFromWords([], 0, 0)).toEqual({ ok: false, code: "missing-transcript", message: expect.any(String) });
  });

  it("refuses with invalid-range for out-of-bounds or reversed indices", () => {
    expect(selectionFromWords(words, -1, 2).ok).toBe(false);
    expect(selectionFromWords(words, 0, 5).ok).toBe(false);
    expect(selectionFromWords(words, 3, 1).ok).toBe(false);
    expect(selectionFromWords(words, 0, 4.5).ok).toBe(false);
    const r = selectionFromWords(words, 3, 1);
    expect(r.ok ? "" : r.code).toBe("invalid-range");
  });
});

describe("planRehearsal", () => {
  it("refuses invalid ranges", () => {
    expect(planRehearsal({ selection: { start: -1, end: 2 }, duration: 10 }).ok).toBe(false);
    expect(planRehearsal({ selection: { start: 5, end: 5 }, duration: 10 }).ok).toBe(false);
    expect(planRehearsal({ selection: { start: 5, end: 4 }, duration: 10 }).ok).toBe(false);
    expect(planRehearsal({ selection: { start: 0, end: 11 }, duration: 10 }).ok).toBe(false);
    expect(planRehearsal({ selection: { start: 0, end: Infinity }, duration: 10 }).ok).toBe(false);
    expect(planRehearsal({ selection: { start: 0, end: 5 }, duration: NaN }).ok).toBe(false);
    const r = planRehearsal({ selection: { start: 5, end: 4 }, duration: 10 });
    expect(r.ok ? "" : r.code).toBe("invalid-range");
  });

  it("gives a lead-in of at most 5 edited seconds ending at the target start", () => {
    const r = planRehearsal({ selection: { start: 10, end: 12 }, duration: 20 });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.leadIn.end).toBe(10);
      expect(r.leadIn.start).toBe(5);
      expect(r.leadIn.editedDurationSeconds).toBe(5);
      expect(r.countdownSeconds).toBe(5);
    }
  });

  it("is shorter near the start of the track", () => {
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
      expect(r.leadIn.editedDurationSeconds).toBe(0);
      expect(r.countdownSeconds).toBe(0);
    }
  });

  it("stretches the source span across a cut", () => {
    // Cut [6, 8) removes 2s, so 5 edited seconds before t=10 reach back to source t=3.
    const r = planRehearsal({ selection: { start: 10, end: 12 }, duration: 20, cuts: [{ start: 6, end: 8 }] });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.leadIn.end).toBe(10);
      expect(r.leadIn.start).toBe(3);
      expect(r.leadIn.editedDurationSeconds).toBe(5);
    }
  });

  it("shortens the source span across an insert", () => {
    // A 2s pause inserted at t=7 means 5 edited seconds before t=10 only reach back to source t=7.
    const r = planRehearsal({ selection: { start: 10, end: 12 }, duration: 20, inserts: [{ at: 7, duration: 2 }] });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.leadIn.end).toBe(10);
      expect(r.leadIn.start).toBe(7);
      expect(r.leadIn.editedDurationSeconds).toBe(5);
    }
  });

  it("honours a lower leadInSeconds", () => {
    const r = planRehearsal({ selection: { start: 10, end: 12 }, duration: 20, leadInSeconds: 3 });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.leadIn.start).toBe(7);
      expect(r.leadIn.editedDurationSeconds).toBe(3);
      expect(r.countdownSeconds).toBe(3);
    }
  });

  it("rounds the countdown up", () => {
    const r = planRehearsal({ selection: { start: 2.5, end: 4 }, duration: 20 });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.leadIn.editedDurationSeconds).toBe(2.5);
      expect(r.countdownSeconds).toBe(3);
    }
  });
});

// ---- PunchRehearsal controller ----

function makeDeps(overrides: Partial<{
  play: (segment: { from: number; to: number }, onEnded: () => void, onError: (e: unknown) => void) => void | Promise<void>;
  stop: () => void;
}> = {}) {
  const calls: { from: number; to: number }[] = [];
  let stopped = 0;
  const timers = new Map<unknown, () => void>();
  let nextHandle = 1;
  const deps = {
    play: overrides.play ?? ((segment: { from: number; to: number }) => { calls.push(segment); }),
    stop: overrides.stop ?? (() => { stopped++; }),
    setTimer: (fn: () => void, _ms: number) => { const h = nextHandle++; timers.set(h, fn); return h; },
    clearTimer: (handle: unknown) => { timers.delete(handle); },
  };
  return {
    deps,
    calls,
    get stopped() { return stopped; },
    /** Fire the next pending timer tick. */
    tick: () => {
      const entry = timers.entries().next().value;
      if (entry) { timers.delete(entry[0]); entry[1](); }
    },
    get pendingTimers() { return timers.size; },
  };
}

describe("PunchRehearsal", () => {
  it("never plays on construction or snapshot", () => {
    const { deps, calls } = makeDeps();
    const r = new PunchRehearsal(deps);
    expect(r.snapshot().state).toBe("idle");
    r.snapshot();
    expect(calls.length).toBe(0);
  });

  it("resolves false and sets error state on invalid input, without playing", async () => {
    const { deps, calls } = makeDeps();
    const r = new PunchRehearsal(deps);
    const ok = await r.start({ selection: { start: 5, end: 4 }, duration: 10 });
    expect(ok).toBe(false);
    expect(calls.length).toBe(0);
    const snap = r.snapshot();
    expect(snap.state).toBe("error");
    expect(snap.problem?.code).toBe("invalid-range");
  });

  it("plays the lead-in once and shows target and leadIn in the snapshot", async () => {
    const { deps, calls } = makeDeps();
    const r = new PunchRehearsal(deps);
    const ok = await r.start({ selection: { start: 10, end: 12 }, duration: 20 });
    expect(ok).toBe(true);
    expect(calls).toEqual([{ from: 5, to: 10 }]);
    const snap = r.snapshot();
    expect(snap.state).toBe("playing-lead-in");
    expect(snap.target).toEqual({ start: 10, end: 12 });
    expect(snap.leadIn).toEqual({ start: 5, end: 10, editedDurationSeconds: 5 });
    expect(snap.countdownSeconds).toBe(5);
  });

  it("does not replay when start is called again while playing", async () => {
    const { deps, calls } = makeDeps();
    const r = new PunchRehearsal(deps);
    await r.start({ selection: { start: 10, end: 12 }, duration: 20 });
    await r.start({ selection: { start: 10, end: 12 }, duration: 20 });
    expect(calls.length).toBe(1);
  });

  it("ticks the countdown down each second", async () => {
    const { deps, tick } = makeDeps();
    const r = new PunchRehearsal(deps);
    await r.start({ selection: { start: 10, end: 12 }, duration: 20 });
    expect(r.snapshot().countdownSeconds).toBe(5);
    tick();
    expect(r.snapshot().countdownSeconds).toBe(4);
    tick();
    expect(r.snapshot().countdownSeconds).toBe(3);
  });

  it("moves to ready with countdown 0 when playback ends", async () => {
    let onEnded: (() => void) | undefined;
    const { deps } = makeDeps({
      play: (_segment, ended) => { onEnded = ended; },
    });
    const r = new PunchRehearsal(deps);
    await r.start({ selection: { start: 10, end: 12 }, duration: 20 });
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
    expect(calls.length).toBe(0);
    const snap = r.snapshot();
    expect(snap.state).toBe("ready");
    expect(snap.countdownSeconds).toBe(0);
  });

  it("cancel during lead-in stops playback and sets cancelled state", async () => {
    const env = makeDeps();
    const r = new PunchRehearsal(env.deps);
    await r.start({ selection: { start: 10, end: 12 }, duration: 20 });
    expect(r.snapshot().state).toBe("playing-lead-in");
    r.cancel();
    expect(env.stopped).toBe(1);
    const snap = r.snapshot();
    expect(snap.state).toBe("cancelled");
    expect(snap.countdownSeconds).toBe(0);
  });

  it("sets error state when playback calls onError", async () => {
    let onError: ((e: unknown) => void) | undefined;
    const { deps } = makeDeps({
      play: (_segment, _ended, error) => { onError = error; },
    });
    const r = new PunchRehearsal(deps);
    await r.start({ selection: { start: 10, end: 12 }, duration: 20 });
    onError!(new Error("decode failed"));
    const snap = r.snapshot();
    expect(snap.state).toBe("error");
    expect(snap.problem?.code).toBe("playback-error");
    expect(snap.problem?.message).toContain("decode failed");
  });

  it("sets error state when the play promise rejects", async () => {
    const { deps } = makeDeps({
      play: () => Promise.reject(new Error("network lost")),
    });
    const r = new PunchRehearsal(deps);
    await r.start({ selection: { start: 10, end: 12 }, duration: 20 });
    // Let the rejection propagate through the awaited play call.
    await Promise.resolve();
    const snap = r.snapshot();
    expect(snap.state).toBe("error");
    expect(snap.problem?.message).toContain("network lost");
  });

  it("retry restarts the same target after an error", async () => {
    let fail = true;
    const { deps, calls } = makeDeps({
      play: (segment) => {
        calls.push(segment);
        if (fail) return Promise.reject(new Error("boom"));
      },
    });
    const r = new PunchRehearsal(deps);
    await r.start({ selection: { start: 10, end: 12 }, duration: 20 });
    await Promise.resolve();
    expect(r.snapshot().state).toBe("error");
    fail = false;
    const ok = await r.retry();
    expect(ok).toBe(true);
    expect(calls.length).toBe(2);
    expect(r.snapshot().state).toBe("playing-lead-in");
  });

  it("retry restarts after cancel", async () => {
    const { deps, calls } = makeDeps();
    const r = new PunchRehearsal(deps);
    await r.start({ selection: { start: 10, end: 12 }, duration: 20 });
    r.cancel();
    expect(r.snapshot().state).toBe("cancelled");
    const ok = await r.retry();
    expect(ok).toBe(true);
    expect(calls.length).toBe(2);
    expect(r.snapshot().state).toBe("playing-lead-in");
  });

  it("retry resolves false with nothing to retry", async () => {
    const { deps } = makeDeps();
    const r = new PunchRehearsal(deps);
    const ok = await r.retry();
    expect(ok).toBe(false);
  });

  it("dispose is idempotent and stops active playback", async () => {
    const env = makeDeps();
    const r = new PunchRehearsal(env.deps);
    await r.start({ selection: { start: 10, end: 12 }, duration: 20 });
    r.dispose();
    expect(env.stopped).toBe(1);
    r.dispose();
    expect(env.stopped).toBe(1);
    expect(r.snapshot().state).toBe("idle");
  });

  it("start of track: zero lead-in goes straight to ready", async () => {
    const { deps, calls } = makeDeps();
    const r = new PunchRehearsal(deps);
    const ok = await r.start({ selection: { start: 0, end: 1 }, duration: 20 });
    expect(ok).toBe(true);
    expect(calls.length).toBe(0);
    expect(r.snapshot().state).toBe("ready");
  });

  it("missing transcript selection refuses before planning", () => {
    const r = selectionFromWords(null, 0, 0);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("missing-transcript");
  });
});
