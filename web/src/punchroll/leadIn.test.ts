import { describe, expect, it, vi } from "vitest";
import { playLeadIn, type LeadInAudio, type LeadInEnv } from "./leadIn";

/** An audio element moved by hand. Events are fired by the test. */
class FakeAudio implements LeadInAudio {
  currentTime = 0;
  paused = true;
  ended = false;
  refuse?: Error;
  private listeners = new Map<string, Set<() => void>>();
  play() { if (this.refuse) return Promise.reject(this.refuse); this.paused = false; return Promise.resolve(); }
  pause() { this.paused = true; }
  addEventListener(type: string, fn: () => void) { if (!this.listeners.has(type)) this.listeners.set(type, new Set()); this.listeners.get(type)!.add(fn); }
  removeEventListener(type: string, fn: () => void) { this.listeners.get(type)?.delete(fn); }
  emit(type: string) { for (const fn of [...(this.listeners.get(type) ?? [])]) fn(); }
  /** Playback reaches `time`. */
  at(time: number) { this.currentTime = time; this.emit("timeupdate"); }
}

function setup(segment: { from: number; to: number; silence?: number }, edits: Partial<Parameters<typeof playLeadIn>[2]> = {}, refuse?: Error) {
  const audio = new FakeAudio();
  audio.refuse = refuse;
  const timers: { fn: () => void; ms: number }[] = [];
  const env: LeadInEnv = {
    setTimer: (fn, ms) => timers.push({ fn, ms }), clearTimer: () => {}, requestFrame: () => 1, cancelFrame: () => {},
  };
  const on = { ended: vi.fn(), error: vi.fn() };
  const run = playLeadIn(audio, { silence: 0, ...segment }, { cuts: [], inserts: [], ...edits }, on, env);
  return { audio, timers, on, run };
}

describe("playLeadIn", () => {
  it("plays from the start of the lead-in and stops at the target", () => {
    const { audio, on } = setup({ from: 5, to: 10 });
    expect(audio).toMatchObject({ currentTime: 5, paused: false });
    audio.at(9);
    expect(on.ended).not.toHaveBeenCalled();
    audio.at(9.99);
    expect(audio.paused).toBe(true);
    audio.emit("pause");
    expect(on.ended).toHaveBeenCalledTimes(1);
    expect(on.error).not.toHaveBeenCalled();
  });

  it("jumps over cuts and ends where a cut before the target starts", () => {
    const { audio, on } = setup({ from: 2, to: 10 }, { cuts: [{ start: 4, end: 7 }, { start: 9, end: 10 }] });
    audio.at(3.99);
    expect(audio.currentTime).toBe(7);
    audio.at(8.99);
    expect(on.ended).toHaveBeenCalledTimes(1);
  });

  it("holds for added pauses, including the one before the target", () => {
    const { audio, timers, on } = setup({ from: 5, to: 10 }, { inserts: [{ at: 7, duration: 1 }, { at: 10, duration: 2 }] });
    audio.at(6.99);
    expect(audio).toMatchObject({ currentTime: 7, paused: true });
    audio.emit("pause");
    expect(timers[0]!.ms).toBe(1000);
    timers[0]!.fn();
    expect(audio.paused).toBe(false);
    audio.emit("pause"); // late, from the hold
    audio.at(10);
    expect(timers[1]!.ms).toBe(2000);
    expect(on.ended).not.toHaveBeenCalled();
    timers[1]!.fn();
    expect(on.ended).toHaveBeenCalledTimes(1);
    expect(on.error).not.toHaveBeenCalled();
  });

  it("plays leading silence before any audio", () => {
    const { audio, timers, on } = setup({ from: 10, to: 10, silence: 2 });
    expect(audio.paused).toBe(true);
    expect(timers[0]!.ms).toBe(2000);
    timers[0]!.fn();
    expect(on.ended).toHaveBeenCalledTimes(1);
  });

  it("reports playback stopped by anything else", () => {
    for (const event of ["pause", "error", "ended"]) {
      const { audio, on } = setup({ from: 5, to: 10 });
      audio.paused = true;
      audio.emit(event);
      audio.emit(event);
      expect(on.error).toHaveBeenCalledTimes(1);
      expect(on.ended).not.toHaveBeenCalled();
    }
  });

  it("rejects when the browser refuses to play, also after leading silence", async () => {
    await expect(setup({ from: 5, to: 10 }, {}, new Error("blocked")).run.started).rejects.toThrow("blocked");
    const { timers, on } = setup({ from: 5, to: 10, silence: 1 }, {}, new Error("blocked"));
    timers[0]!.fn();
    await vi.waitFor(() => expect(on.error).toHaveBeenCalledTimes(1));
  });

  it("does nothing more once stopped", () => {
    const { audio, on, run } = setup({ from: 5, to: 10 });
    run.stop();
    expect(audio.paused).toBe(true);
    audio.emit("pause");
    audio.at(10);
    expect(on.ended).not.toHaveBeenCalled();
    expect(on.error).not.toHaveBeenCalled();
  });
});
