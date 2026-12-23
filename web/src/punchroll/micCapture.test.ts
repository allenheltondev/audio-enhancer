import { describe, expect, it, vi } from "vitest";
import { MicCapture, type CaptureRecorder } from "./micCapture";

function fake(opts: { supported?: string[]; deny?: boolean; empty?: boolean; noAudio?: boolean } = {}) {
  let t = 0;
  const ended: Array<() => void> = [];
  const track = {
    stop: vi.fn(),
    addEventListener: (_: "ended", fn: () => void) => void ended.push(fn),
    removeEventListener: vi.fn(),
  };
  const stream = { getTracks: () => [track], getAudioTracks: () => (opts.noAudio ? [] : [track]) };
  const recorders: Array<CaptureRecorder & { opts: { mimeType?: string } }> = [];
  let onLevel: (p: number) => void = () => {};
  const meter = { close: vi.fn() };
  const deps = {
    getUserMedia: vi.fn(async (_c: MediaStreamConstraints) => {
      if (opts.deny) throw Object.assign(new Error("no"), { name: "NotAllowedError" });
      return stream;
    }),
    createRecorder: vi.fn((_s: unknown, o: { mimeType?: string }) => {
      const r = {
        opts: o,
        mimeType: o.mimeType ?? "audio/x-default",
        state: "inactive" as string,
        start() { r.state = "recording"; },
        stop() {
          r.state = "inactive";
          if (!opts.empty) r.ondataavailable?.({ data: new Blob(["abc"]) });
          r.onstop?.();
        },
        ondataavailable: null,
        onstop: null,
        onerror: null,
      } as unknown as CaptureRecorder & { opts: { mimeType?: string }; state: string };
      recorders.push(r);
      return r;
    }),
    isTypeSupported: (m: string) => (opts.supported ?? ["audio/webm"]).includes(m),
    createLevelMeter: (_s: unknown, cb: (p: number) => void) => ((onLevel = cb), meter),
    now: () => t,
  };
  return { deps, track, recorders, meter, ended, advance: (ms: number) => (t += ms), level: (p: number) => onLevel(p) };
}

describe("MicCapture", () => {
  it("does not touch the microphone until start", () => {
    const f = fake();
    const c = new MicCapture(f.deps);
    c.snapshot();
    c.subscribe(() => {});
    expect(f.deps.getUserMedia).not.toHaveBeenCalled();
    expect(c.snapshot().state).toBe("idle");
  });

  it("records, reports level and time, and returns a take", async () => {
    const f = fake();
    const c = new MicCapture(f.deps);
    expect(await c.start()).toBe(true);
    expect(f.deps.getUserMedia).toHaveBeenCalledWith({ audio: true, video: false });
    f.advance(2500);
    f.level(0.6);
    expect(c.snapshot()).toMatchObject({ state: "recording", elapsedSeconds: 2.5, level: 0.6 });
    const take = await c.stop();
    expect(take?.durationSeconds).toBe(2.5);
    expect(take?.blob.size).toBe(3);
    expect(c.snapshot().state).toBe("stopped");
    expect(f.track.stop).toHaveBeenCalled();
    expect(f.meter.close).toHaveBeenCalled();
    expect(await c.stop()).toBeUndefined();
  });

  it("negotiates formats, trying mp4, then falling back to default", async () => {
    const a = fake({ supported: ["audio/mp4"] });
    await new MicCapture(a.deps).start();
    expect(a.recorders[0]?.opts).toEqual({ mimeType: "audio/mp4" });
    const b = fake({ supported: [] });
    await new MicCapture(b.deps).start();
    expect(b.recorders[0]?.opts.mimeType).toBeUndefined();
  });

  it("reports denied permission without creating a recorder", async () => {
    const f = fake({ deny: true });
    const c = new MicCapture(f.deps);
    expect(await c.start()).toBe(false);
    expect(c.snapshot().state).toBe("error");
    expect(c.snapshot().problem?.message).toMatch(/denied/);
    expect(f.deps.createRecorder).not.toHaveBeenCalled();
  });

  it("treats an empty capture as an error and allows retry", async () => {
    const f = fake({ empty: true });
    const c = new MicCapture(f.deps);
    await c.start();
    expect(await c.stop()).toBeUndefined();
    expect(c.snapshot()).toMatchObject({ state: "error" });
    expect(c.snapshot().take).toBeUndefined();
    expect(f.track.stop).toHaveBeenCalled();
    expect(await c.retry()).toBe(true);
    expect(c.snapshot().state).toBe("recording");
  });

  it("handles device loss mid-recording", async () => {
    const f = fake();
    const c = new MicCapture(f.deps);
    await c.start();
    f.ended.forEach((fn) => fn());
    expect(c.snapshot().state).toBe("error");
    expect(c.snapshot().problem?.message).toMatch(/disconnected/);
    expect(f.track.stop).toHaveBeenCalled();
  });

  it("opens one stream for repeated and concurrent starts", async () => {
    const f = fake();
    const c = new MicCapture(f.deps);
    const [a, b] = await Promise.all([c.start(), c.start()]);
    expect([a, b]).toEqual([true, true]);
    expect(await c.start()).toBe(true);
    expect(f.deps.getUserMedia).toHaveBeenCalledTimes(1);
    expect(f.deps.createRecorder).toHaveBeenCalledTimes(1);
  });

  it("makes stop and discard before start no-ops, and discard resets", async () => {
    const f = fake();
    const c = new MicCapture(f.deps);
    expect(await c.stop()).toBeUndefined();
    await c.discard();
    expect(c.snapshot().state).toBe("idle");
    await c.start();
    await c.discard();
    expect(c.snapshot().state).toBe("idle");
    expect(f.track.stop).toHaveBeenCalled();
  });

  it("dispose is idempotent and releases the stream", async () => {
    const f = fake();
    const c = new MicCapture(f.deps);
    await c.start();
    c.dispose();
    c.dispose();
    expect(f.track.stop).toHaveBeenCalled();
    expect(f.recorders[0]?.state).toBe("inactive");
  });

  it("releases a stream that arrives after discard", async () => {
    const f = fake();
    const c = new MicCapture(f.deps);
    const p = c.start();
    await c.discard();
    expect(await p).toBe(false);
    expect(f.track.stop).toHaveBeenCalled();
    expect(f.deps.createRecorder).not.toHaveBeenCalled();
  });
});
