import { afterEach, describe, expect, it, vi } from "vitest";
import { MicCapture, type MicRecorder } from "./micCapture";

function fake(opts: { supported?: string[]; deny?: boolean; data?: Blob[] } = {}) {
  let t = 0;
  const handlers: Array<() => void> = [];
  const track = {
    stopped: 0,
    stop() { this.stopped++; },
    addEventListener(_: "ended", fn: () => void) { handlers.push(fn); },
    removeEventListener() {},
  };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const getUserMedia = vi.fn(async (_c: MediaStreamConstraints) => {
    if (opts.deny) throw Object.assign(new Error("denied"), { name: "NotAllowedError" });
    return stream;
  });
  const recorders: Array<MicRecorder & { options: { mimeType?: string } }> = [];
  const createRecorder = vi.fn((_s: unknown, options: { mimeType?: string }) => {
    const r = {
      options, mimeType: options.mimeType ?? "", state: "inactive" as string,
      start() { (r as { state: string }).state = "recording"; },
      stop() {
        (r as { state: string }).state = "inactive";
        for (const d of opts.data ?? [new Blob(["abc"])]) r.ondataavailable?.({ data: d });
        r.onstop?.();
      },
      ondataavailable: null, onstop: null, onerror: null,
    } as MicRecorder & { options: { mimeType?: string } };
    recorders.push(r);
    return r;
  });
  const supported = opts.supported ?? ["audio/webm"];
  let onLevel: (n: number) => void = () => {};
  const close = vi.fn();
  const mic = new MicCapture({
    getUserMedia, createRecorder,
    isTypeSupported: (m) => supported.includes(m),
    createLevelMeter: (_s, cb) => { onLevel = cb; return { close }; },
    now: () => t,
  });
  return { mic, getUserMedia, createRecorder, recorders, track, handlers, close, advance: (ms: number) => { t += ms; }, level: (n: number) => onLevel(n) };
}

afterEach(() => vi.useRealTimers());

describe("MicCapture", () => {
  it("does not touch the microphone until start", () => {
    const f = fake();
    f.mic.subscribe(() => {});
    f.mic.snapshot();
    expect(f.getUserMedia).not.toHaveBeenCalled();
  });

  it("records, reports level and time, and returns a take", async () => {
    const f = fake();
    expect(await f.mic.start()).toBe(true);
    expect(f.getUserMedia).toHaveBeenCalledWith({ audio: true, video: false });
    f.advance(2500);
    f.level(0.6);
    expect(f.mic.snapshot()).toMatchObject({ state: "recording", level: 0.6, elapsedSeconds: 2.5 });
    const take = await f.mic.stop();
    expect(take).toMatchObject({ mimeType: "audio/webm", durationSeconds: 2.5 });
    expect(f.mic.snapshot().state).toBe("stopped");
    expect(f.track.stopped).toBeGreaterThan(0);
    expect(f.close).toHaveBeenCalled();
  });

  it("negotiates audio/mp4 and falls back to the recorder default", async () => {
    const a = fake({ supported: ["audio/mp4"] });
    await a.mic.start();
    expect(a.recorders[0]?.options.mimeType).toBe("audio/mp4");
    const b = fake({ supported: [] });
    await b.mic.start();
    expect(b.recorders[0]?.options.mimeType).toBeUndefined();
    expect(b.mic.snapshot().state).toBe("recording");
  });

  it("reports denied permission without throwing or creating a recorder", async () => {
    const f = fake({ deny: true });
    expect(await f.mic.start()).toBe(false);
    const s = f.mic.snapshot();
    expect(s.state).toBe("error");
    expect(s.problem?.message).toMatch(/denied/i);
    expect(f.createRecorder).not.toHaveBeenCalled();
  });

  it("treats an empty capture as an error and stays usable", async () => {
    const f = fake({ data: [new Blob([])] });
    await f.mic.start();
    expect(await f.mic.stop()).toBeUndefined();
    expect(f.mic.snapshot()).toMatchObject({ state: "error" });
    expect(f.mic.snapshot().take).toBeUndefined();
    expect(f.mic.snapshot().problem?.message).toBeTruthy();
    expect(f.track.stopped).toBeGreaterThan(0);
    expect(await f.mic.retry()).toBe(true);
    expect(f.getUserMedia).toHaveBeenCalledTimes(2);
  });

  it("opens one stream for repeated and concurrent starts", async () => {
    const f = fake();
    const [a, b] = await Promise.all([f.mic.start(), f.mic.start()]);
    await f.mic.start();
    expect([a, b]).toEqual([true, true]);
    expect(f.getUserMedia).toHaveBeenCalledTimes(1);
    expect(f.createRecorder).toHaveBeenCalledTimes(1);
  });

  it("makes early and double stop/discard no-ops", async () => {
    const f = fake();
    expect(await f.mic.stop()).toBeUndefined();
    await f.mic.discard();
    expect(f.mic.snapshot().state).toBe("idle");
    await f.mic.start();
    expect(await f.mic.stop()).toBeDefined();
    expect(await f.mic.stop()).toBeUndefined();
  });

  it("discard drops the take and releases the stream; retry records again", async () => {
    const f = fake();
    await f.mic.start();
    await f.mic.stop();
    await f.mic.discard();
    expect(f.mic.snapshot()).toMatchObject({ state: "idle", elapsedSeconds: 0 });
    expect(f.mic.snapshot().take).toBeUndefined();
    expect(await f.mic.retry()).toBe(true);
    expect(f.getUserMedia).toHaveBeenCalledTimes(2);
  });

  it("keeps what was captured when the device disappears", async () => {
    const f = fake();
    await f.mic.start();
    f.advance(1000);
    f.handlers.forEach((h) => h());
    await new Promise((r) => setTimeout(r, 0));
    const s = f.mic.snapshot();
    expect(s.state).toBe("stopped");
    expect(s.problem?.message).toMatch(/disconnected/i);
    expect(f.track.stopped).toBeGreaterThan(0);
  });

  it("dispose is idempotent and releases everything", async () => {
    const f = fake();
    await f.mic.start();
    f.mic.dispose();
    f.mic.dispose();
    expect(f.recorders[0]?.state).toBe("inactive");
    expect(f.track.stopped).toBeGreaterThan(0);
    expect(f.close).toHaveBeenCalled();
  });

  it("releases a stream that arrives after dispose", async () => {
    const f = fake();
    const p = f.mic.start();
    f.mic.dispose();
    expect(await p).toBe(false);
    expect(f.track.stopped).toBeGreaterThan(0);
    expect(f.createRecorder).not.toHaveBeenCalled();
  });
});
