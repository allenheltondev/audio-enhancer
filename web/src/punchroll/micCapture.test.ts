import { describe, expect, it } from "vitest";
import { MicCapture, type MicCaptureDeps } from "./micCapture";

function fake(opts: { supported?: string[]; deny?: boolean; data?: boolean } = {}) {
  const log = { gum: 0, constraints: [] as unknown[], recorders: [] as any[], stopped: 0, tracks: [] as any[], mimeOpts: [] as any[], meter: undefined as undefined | ((n: number) => void), meterClosed: 0 };
  let t = 0;
  const deps: MicCaptureDeps = {
    async getUserMedia(c) {
      log.gum++;
      log.constraints.push(c);
      if (opts.deny) throw Object.assign(new Error("no"), { name: "NotAllowedError" });
      const handlers: Array<() => void> = [];
      const track = { stopped: false, stop() { this.stopped = true; log.stopped++; }, addEventListener: (_: string, f: () => void) => handlers.push(f), removeEventListener() {}, fire: () => handlers.forEach((h) => h()) };
      log.tracks.push(track);
      return { getTracks: () => [track], getAudioTracks: () => [track] };
    },
    createRecorder(_s, o) {
      log.mimeOpts.push(o);
      const r: any = {
        mimeType: o.mimeType ?? "audio/default", state: "inactive", ondataavailable: null, onstop: null, onerror: null,
        start() { r.state = "recording"; },
        stop() { r.state = "inactive"; if (opts.data !== false) r.ondataavailable?.({ data: new Blob(["abc"]) }); r.onstop?.(); },
      };
      log.recorders.push(r);
      return r;
    },
    isTypeSupported: (m) => (opts.supported ?? ["audio/webm"]).includes(m),
    createLevelMeter: (_s, cb) => { log.meter = cb; return { close: () => { log.meterClosed++; } }; },
    now: () => t,
  };
  return { deps, log, advance: (ms: number) => { t += ms; } };
}

describe("MicCapture", () => {
  it("does not touch the microphone until start", () => {
    const f = fake();
    const m = new MicCapture(f.deps);
    m.subscribe(() => {});
    m.snapshot();
    expect(f.log.gum).toBe(0);
    expect(m.snapshot().state).toBe("idle");
  });

  it("records, reports level and time, and returns a take", async () => {
    const f = fake();
    const m = new MicCapture(f.deps);
    expect(await m.start()).toBe(true);
    expect(f.log.constraints[0]).toEqual({ audio: true, video: false });
    f.log.meter!(0.4);
    f.advance(2500);
    expect(m.snapshot()).toMatchObject({ state: "recording", level: 0.4, elapsedSeconds: 2.5 });
    const take = await m.stop();
    expect(take).toMatchObject({ mimeType: "audio/webm", durationSeconds: 2.5 });
    expect(m.snapshot().state).toBe("stopped");
    expect(f.log.tracks[0].stopped).toBe(true);
    expect(f.log.meterClosed).toBe(1);
    expect(await m.stop()).toBeUndefined();
  });

  it("falls back to audio/mp4, then to the recorder default", async () => {
    const a = fake({ supported: ["audio/mp4"] });
    await new MicCapture(a.deps).start();
    expect(a.log.mimeOpts[0]).toEqual({ mimeType: "audio/mp4" });
    const b = fake({ supported: [] });
    await new MicCapture(b.deps).start();
    expect(b.log.mimeOpts[0].mimeType).toBeUndefined();
  });

  it("reports denied permission without creating a recorder", async () => {
    const f = fake({ deny: true });
    const m = new MicCapture(f.deps);
    expect(await m.start()).toBe(false);
    expect(m.snapshot().state).toBe("error");
    expect(m.snapshot().problem!.message).toMatch(/denied/);
    expect(f.log.recorders).toHaveLength(0);
  });

  it("treats an empty capture as an error and allows retry", async () => {
    const f = fake({ data: false });
    const m = new MicCapture(f.deps);
    await m.start();
    expect(await m.stop()).toBeUndefined();
    expect(m.snapshot().state).toBe("error");
    expect(m.snapshot().take).toBeUndefined();
    expect(m.snapshot().problem!.message).toBeTruthy();
    expect(f.log.tracks[0].stopped).toBe(true);
    expect(await m.retry()).toBe(true);
    expect(m.snapshot().state).toBe("recording");
  });

  it("handles device loss by releasing the stream", async () => {
    const f = fake();
    const m = new MicCapture(f.deps);
    await m.start();
    f.log.tracks[0].fire();
    expect(m.snapshot().state).toBe("error");
    expect(m.snapshot().problem!.message).toMatch(/disconnected/);
    expect(f.log.tracks[0].stopped).toBe(true);
    expect(await m.stop()).toBeUndefined();
  });

  it("opens one stream for repeated and concurrent starts", async () => {
    const f = fake();
    const m = new MicCapture(f.deps);
    const [a, b] = await Promise.all([m.start(), m.start()]);
    expect([a, b]).toEqual([true, true]);
    expect(await m.start()).toBe(true);
    expect(f.log.gum).toBe(1);
    expect(f.log.recorders).toHaveLength(1);
  });

  it("discards a take, and discard/stop before start are no-ops", async () => {
    const f = fake();
    const m = new MicCapture(f.deps);
    await m.discard();
    expect(await m.stop()).toBeUndefined();
    await m.start();
    await m.stop();
    await m.discard();
    expect(m.snapshot()).toMatchObject({ state: "idle", elapsedSeconds: 0 });
    expect(m.snapshot().take).toBeUndefined();
  });

  it("releases a stream that arrives after discard", async () => {
    const f = fake();
    const m = new MicCapture(f.deps);
    const p = m.start();
    await m.discard();
    expect(await p).toBe(false);
    expect(f.log.tracks[0].stopped).toBe(true);
    expect(f.log.recorders).toHaveLength(0);
  });

  it("dispose stops the recorder and tracks, and is idempotent", async () => {
    const f = fake();
    const m = new MicCapture(f.deps);
    await m.start();
    m.dispose();
    m.dispose();
    expect(f.log.recorders[0].state).toBe("inactive");
    expect(f.log.tracks[0].stopped).toBe(true);
    expect(await m.start()).toBe(false);
  });
});
