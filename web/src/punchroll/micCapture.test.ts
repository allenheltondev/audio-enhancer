import { describe, expect, it, vi } from "vitest";
import { MicCapture } from "./micCapture";

function setup(opts: { types?: string[]; deny?: boolean; empty?: boolean; meter?: boolean } = {}) {
  const tracks = [{ stop: vi.fn(), listeners: [] as (() => void)[], addEventListener(_: "ended", fn: () => void) { this.listeners.push(fn); }, removeEventListener: vi.fn() }];
  const stream = { getTracks: () => tracks, getAudioTracks: () => tracks };
  let time = 0;
  const recorders: any[] = [];
  const levels: ((p: number) => void)[] = [];
  const deps = {
    getUserMedia: vi.fn(async (_c: MediaStreamConstraints) => {
      if (opts.deny) throw Object.assign(new Error("x"), { name: "NotAllowedError" });
      return stream;
    }),
    createRecorder: vi.fn((_s: unknown, o: { mimeType?: string }) => {
      const r: any = {
        mimeType: o.mimeType ?? "audio/default",
        state: "inactive",
        ondataavailable: null,
        onstop: null,
        onerror: null,
        start() { r.state = "recording"; },
        stop() {
          r.state = "inactive";
          queueMicrotask(() => {
            if (!opts.empty) r.ondataavailable?.({ data: new Blob(["abc"]) });
            r.onstop?.();
          });
        },
      };
      recorders.push(r);
      return r;
    }),
    isTypeSupported: vi.fn((t: string) => (opts.types ?? []).includes(t)),
    createLevelMeter: opts.meter ? vi.fn((_s: unknown, cb: (p: number) => void) => { levels.push(cb); return { close: vi.fn() }; }) : undefined,
    now: () => time,
  };
  return { cap: new MicCapture(deps), deps, tracks, recorders, levels, advance: (ms: number) => (time += ms) };
}

describe("MicCapture", () => {
  it("does not touch the microphone until start", () => {
    const { cap, deps } = setup();
    cap.snapshot();
    cap.subscribe(() => {});
    expect(deps.getUserMedia).not.toHaveBeenCalled();
    expect(cap.snapshot().state).toBe("idle");
  });

  it("records audio only, reports level and time, and returns a take", async () => {
    const { cap, deps, tracks, advance, levels } = setup({ types: ["audio/webm"], meter: true });
    expect(await cap.start()).toBe(true);
    expect(deps.getUserMedia).toHaveBeenCalledWith({ audio: true, video: false });
    expect(deps.createRecorder.mock.calls[0]![1]).toEqual({ mimeType: "audio/webm" });
    levels[0]!(0.6);
    advance(2500);
    expect(cap.snapshot()).toMatchObject({ state: "recording", level: 0.6, elapsedSeconds: 2.5 });
    const take = await cap.stop();
    expect(take?.durationSeconds).toBe(2.5);
    expect(take?.blob.size).toBe(3);
    expect(cap.snapshot().state).toBe("stopped");
    expect(tracks[0]!.stop).toHaveBeenCalled();
  });

  it("falls back to audio/mp4, then to the recorder default", async () => {
    const a = setup({ types: ["audio/mp4"] });
    await a.cap.start();
    expect(a.deps.createRecorder.mock.calls[0]![1]).toEqual({ mimeType: "audio/mp4" });
    const b = setup({ types: [] });
    expect(await b.cap.start()).toBe(true);
    expect(b.deps.createRecorder.mock.calls[0]![1].mimeType).toBeUndefined();
  });

  it("reports denied permission without creating a recorder", async () => {
    const { cap, deps } = setup({ deny: true });
    expect(await cap.start()).toBe(false);
    expect(cap.snapshot().state).toBe("error");
    expect(cap.snapshot().problem?.message).toMatch(/denied/i);
    expect(deps.createRecorder).not.toHaveBeenCalled();
  });

  it("treats an empty capture as an error and allows retry", async () => {
    const { cap, deps } = setup({ empty: true });
    await cap.start();
    expect(await cap.stop()).toBeUndefined();
    expect(cap.snapshot()).toMatchObject({ state: "error" });
    expect(cap.snapshot().take).toBeUndefined();
    expect(cap.snapshot().problem?.message).toBeTruthy();
    expect(await cap.retry()).toBe(true);
    expect(deps.getUserMedia).toHaveBeenCalledTimes(2);
    expect(cap.snapshot().state).toBe("recording");
  });

  it("opens one stream for repeated and concurrent starts", async () => {
    const { cap, deps } = setup();
    const [a, b] = await Promise.all([cap.start(), cap.start()]);
    expect(a && b).toBe(true);
    await cap.start();
    expect(deps.getUserMedia).toHaveBeenCalledTimes(1);
    expect(deps.createRecorder).toHaveBeenCalledTimes(1);
  });

  it("handles device loss mid-recording and releases the stream", async () => {
    const { cap, tracks, recorders } = setup();
    await cap.start();
    tracks[0]!.listeners[0]!();
    expect(cap.snapshot().state).toBe("error");
    expect(cap.snapshot().problem?.message).toMatch(/disconnected/i);
    expect(tracks[0]!.stop).toHaveBeenCalled();
    expect(recorders[0]!.state).toBe("inactive");
  });

  it("makes stop, discard and double-stop before or after use safe", async () => {
    const { cap } = setup();
    expect(await cap.stop()).toBeUndefined();
    await cap.discard();
    expect(cap.snapshot().state).toBe("idle");
    await cap.start();
    const [a, b] = await Promise.all([cap.stop(), cap.stop()]);
    expect(a).toBeDefined();
    expect(b).toBe(a);
    expect(await cap.stop()).toBeUndefined();
    await cap.discard();
    expect(cap.snapshot()).toMatchObject({ state: "idle", elapsedSeconds: 0 });
    expect(cap.snapshot().take).toBeUndefined();
  });

  it("dispose is idempotent and stops recorder and tracks", async () => {
    const { cap, tracks, recorders } = setup();
    await cap.start();
    cap.dispose();
    cap.dispose();
    expect(recorders[0]!.state).toBe("inactive");
    expect(tracks[0]!.stop).toHaveBeenCalled();
  });

  it("releases a stream that arrives after dispose", async () => {
    const { cap, tracks, deps } = setup();
    const p = cap.start();
    cap.dispose();
    expect(await p).toBe(false);
    expect(tracks[0]!.stop).toHaveBeenCalled();
    expect(deps.createRecorder).not.toHaveBeenCalled();
  });
});
