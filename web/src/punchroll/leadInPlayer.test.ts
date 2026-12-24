import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLeadInPlayer, type LeadInAudio } from "./leadInPlayer";
import type { LeadInStep } from "./rehearsal";

/** An audio element whose clock the test moves. */
class FakeAudio implements LeadInAudio {
  src = "";
  currentTime = 0;
  readyState = 4;
  paused = true;
  ended = false;
  refuse = false;
  loads = 0;
  private listeners = new Map<string, Set<() => void>>();
  play() {
    if (this.refuse) return Promise.reject(new Error("NotAllowedError"));
    this.paused = false;
    return Promise.resolve();
  }
  pause() { if (!this.paused) { this.paused = true; queueMicrotask(() => this.emit("pause")); } }
  load() { this.loads++; }
  addEventListener(type: string, listener: () => void) { (this.listeners.get(type) ?? this.listeners.set(type, new Set()).get(type)!).add(listener); }
  removeEventListener(type: string, listener: () => void) { this.listeners.get(type)?.delete(listener); }
  emit(type: string) { for (const listener of this.listeners.get(type) ?? []) listener(); }
}

const steps: LeadInStep[] = [{ kind: "audio", from: 2, to: 3 }, { kind: "pause", seconds: 0.5 }, { kind: "audio", from: 6, to: 8 }];

function setup() {
  const audio = new FakeAudio();
  const player = createLeadInPlayer(audio);
  const ended = vi.fn();
  const failed = vi.fn();
  return { audio, player, ended, failed, play: (s = steps) => player.play("a.mp3", s, ended, failed) };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("lead-in playback", () => {
  it("plays each stretch and holds for added pauses", async () => {
    const t = setup();
    await t.play();
    expect([t.audio.src, t.audio.currentTime, t.audio.paused]).toEqual(["a.mp3", 2, false]);
    t.audio.currentTime = 3;
    await vi.advanceTimersByTimeAsync(20);
    expect(t.audio.paused).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect([t.audio.currentTime, t.audio.paused]).toEqual([6, false]);
    expect(t.ended).not.toHaveBeenCalled();
    t.audio.currentTime = 8;
    await vi.advanceTimersByTimeAsync(20);
    expect(t.ended).toHaveBeenCalledTimes(1);
    expect(t.audio.paused).toBe(true);
    expect(t.failed).not.toHaveBeenCalled();
  });

  it("stops quietly when told to, even during a pause", async () => {
    const t = setup();
    await t.play();
    t.audio.currentTime = 3;
    await vi.advanceTimersByTimeAsync(20);
    t.player.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.audio.paused).toBe(true);
    expect(t.ended).not.toHaveBeenCalled();
    expect(t.failed).not.toHaveBeenCalled();
  });

  it("reports a pause it did not ask for, or a load error, once", async () => {
    for (const interrupt of [(a: FakeAudio) => a.pause(), (a: FakeAudio) => a.emit("error")]) {
      const t = setup();
      await t.play();
      interrupt(t.audio);
      await vi.advanceTimersByTimeAsync(5000);
      expect(t.failed).toHaveBeenCalledTimes(1);
      expect(t.ended).not.toHaveBeenCalled();
      // The next try loads the URL again.
      await t.play();
      expect(t.audio.loads).toBe(2);
    }
  });

  it("rejects when the browser refuses to play", async () => {
    const t = setup();
    t.audio.refuse = true;
    await expect(t.play()).rejects.toThrow("NotAllowedError");
    expect(t.failed).toHaveBeenCalledTimes(1);
  });

  it("finishes when the file ends with the lead-in", async () => {
    const t = setup();
    await t.play([{ kind: "audio", from: 2, to: 3 }]);
    t.audio.ended = true;
    t.audio.pause();
    t.audio.emit("ended");
    await vi.advanceTimersByTimeAsync(20);
    expect(t.ended).toHaveBeenCalledTimes(1);
    expect(t.failed).not.toHaveBeenCalled();
  });
});
