import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSegmentPlayer, type SegmentAudio } from "./segment";

/** An element whose position advances with the fake clock while it plays. */
class FakeAudio implements SegmentAudio {
  src = "";
  readyState = 4;
  paused = true;
  ended = false;
  error: unknown = null;
  private base = 0;
  private since = 0;
  private listeners = new Map<string, Set<() => void>>();
  get currentTime() { return this.paused ? this.base : this.base + (Date.now() - this.since) / 1000; }
  set currentTime(t: number) { this.base = t; this.since = Date.now(); }
  play() { this.since = Date.now(); this.paused = false; return Promise.resolve(); }
  pause() {
    if (this.paused) return;
    this.base = this.currentTime;
    this.paused = true;
    this.emit("pause");
  }
  addEventListener(name: string, fn: () => void) { (this.listeners.get(name) ?? this.listeners.set(name, new Set()).get(name)!).add(fn); }
  removeEventListener(name: string, fn: () => void) { this.listeners.get(name)?.delete(fn); }
  emit(name: string) { for (const fn of [...(this.listeners.get(name) ?? [])]) fn(); }
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function setup(edits: { cuts?: { start: number; end: number }[]; inserts?: { at: number; duration: number }[] } = {}) {
  const audio = new FakeAudio();
  const onLoadError = vi.fn();
  const player = createSegmentPlayer({ audio: () => audio, url: () => "a.flac", cuts: () => edits.cuts ?? [], inserts: () => edits.inserts ?? [], onLoadError });
  const ended = vi.fn();
  const error = vi.fn();
  return { audio, player, ended, error, onLoadError, play: (from: number, to: number) => player.play({ from, to }, ended, error) };
}

/** Milliseconds of clock until the segment ends. */
async function lasts(t: ReturnType<typeof setup>) {
  let elapsed = 0;
  while (!t.ended.mock.calls.length && elapsed < 20_000) { await vi.advanceTimersByTimeAsync(5); elapsed += 5; }
  return elapsed / 1000;
}

describe("createSegmentPlayer", () => {
  it("plays from the start of the stretch and stops at its end", async () => {
    const t = setup();
    await t.play(5, 10);
    expect(t.audio.src).toBe("a.flac");
    expect(await lasts(t)).toBeCloseTo(5, 1);
    expect(t.audio.paused).toBe(true);
    expect(t.audio.currentTime).toBeCloseTo(10, 1);
    expect(t.error).not.toHaveBeenCalled();
  });

  it("skips cuts and holds for added pauses, including one at the end", async () => {
    const t = setup({ cuts: [{ start: 4, end: 6 }], inserts: [{ at: 7, duration: 1 }, { at: 8, duration: 1 }] });
    await t.play(3, 8);
    expect(await lasts(t)).toBeCloseTo(5, 1);
    expect(t.ended).toHaveBeenCalledTimes(1);
  });

  it("holds only the part of an opening pause that fits in five seconds", async () => {
    const t = setup({ inserts: [{ at: 9, duration: 5 }] });
    await t.play(9, 10);
    await vi.advanceTimersByTimeAsync(3900);
    expect(t.audio.paused).toBe(true);
    expect(await lasts(t)).toBeCloseTo(1.1, 1);
  });

  it("plays a lead-in that is only silence", async () => {
    const t = setup({ inserts: [{ at: 10, duration: 5 }] });
    await t.play(10, 10);
    expect(await lasts(t)).toBeCloseTo(5, 1);
  });

  it("goes quiet when stopped, also during a pause", async () => {
    const t = setup({ inserts: [{ at: 6, duration: 2 }] });
    await t.play(5, 9);
    await vi.advanceTimersByTimeAsync(1500);
    t.player.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.audio.paused).toBe(true);
    expect(t.ended).not.toHaveBeenCalled();
    expect(t.error).not.toHaveBeenCalled();
  });

  it("reports being paused, interrupted or failing to load, once", async () => {
    const causes: ((t: ReturnType<typeof setup>) => void)[] = [
      (t) => t.audio.pause(), (t) => t.player.interrupt(), (t) => t.audio.emit("error"),
    ];
    for (const cause of causes) {
      const t = setup();
      await t.play(5, 10);
      await vi.advanceTimersByTimeAsync(1000);
      cause(t);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(t.error).toHaveBeenCalledTimes(1);
      expect(t.ended).not.toHaveBeenCalled();
      expect(t.audio.paused).toBe(true);
    }
  });

  it("asks for fresh audio after a load error", async () => {
    const t = setup();
    await t.play(5, 10);
    t.audio.emit("error");
    expect(t.onLoadError).toHaveBeenCalledTimes(1);
  });

  it("rejects when the browser refuses to play", async () => {
    const t = setup();
    t.audio.play = () => Promise.reject(new Error("NotAllowedError"));
    await expect(t.play(5, 10)).rejects.toThrow("NotAllowedError");
  });
});
