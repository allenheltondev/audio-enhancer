import { afterEach, describe, expect, it, vi } from "vitest";
import { browserCaptureDeps } from "./browserCapture";
import { MicCapture, type CaptureDeps, type CaptureRecorder, type CaptureSnapshot, type CaptureStream } from "./micCapture";

class FakeTrack {
  stopped = false;
  readonly ended = new Set<() => void>();
  stop() { this.stopped = true; }
  addEventListener(_type: "ended", fn: () => void) { this.ended.add(fn); }
  removeEventListener(_type: "ended", fn: () => void) { this.ended.delete(fn); }
  unplug() { for (const fn of [...this.ended]) fn(); }
}

class FakeStream {
  readonly track = new FakeTrack();
  getTracks() { return [this.track]; }
  getAudioTracks() { return [this.track]; }
}

/** Like MediaRecorder: stop() turns inactive at once and hands over the audio afterwards. */
class FakeRecorder implements CaptureRecorder {
  state = "inactive";
  readonly mimeType: string;
  audio = "speech";
  ondataavailable: CaptureRecorder["ondataavailable"] = null;
  onstop: CaptureRecorder["onstop"] = null;
  onerror: CaptureRecorder["onerror"] = null;
  constructor(readonly options: { mimeType?: string }) { this.mimeType = options.mimeType ?? "audio/x-default"; }
  start() { this.state = "recording"; }
  stop() {
    this.state = "inactive";
    queueMicrotask(() => {
      this.ondataavailable?.({ data: new Blob([this.audio]) });
      this.onstop?.();
    });
  }
}

function fakeDevice(overrides: Partial<CaptureDeps> = {}) {
  const streams: FakeStream[] = [];
  const recorders: FakeRecorder[] = [];
  const meters: { level(peak: number): void; closed: boolean }[] = [];
  const clock = { ms: 1000 };
  const getUserMedia = vi.fn(async (_constraints: MediaStreamConstraints): Promise<CaptureStream> => {
    const stream = new FakeStream();
    streams.push(stream);
    return stream;
  });
  const deps: CaptureDeps = {
    getUserMedia,
    createRecorder: (_stream, options) => { const r = new FakeRecorder(options); recorders.push(r); return r; },
    isTypeSupported: () => true,
    createLevelMeter: (_stream, onLevel) => {
      const meter = { level: onLevel, closed: false, close() { this.closed = true; } };
      meters.push(meter);
      return meter;
    },
    now: () => clock.ms,
    ...overrides,
  };
  return { capture: new MicCapture(deps), getUserMedia, streams, recorders, meters, clock };
}

const released = (streams: FakeStream[]) => streams.every((s) => s.track.stopped && s.track.ended.size === 0);

describe("MicCapture", () => {
  it("asks for the microphone only when started, for audio alone", async () => {
    const { capture, getUserMedia } = fakeDevice();
    capture.subscribe(() => {});
    expect(capture.snapshot()).toEqual({ state: "idle", elapsedSeconds: 0, level: 0 });
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(await capture.start()).toBe(true);
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(getUserMedia.mock.calls[0]![0]).toMatchObject({ audio: {}, video: false });
  });

  it("records a take with level and elapsed time, then releases the microphone", async () => {
    const { capture, streams, meters, clock } = fakeDevice();
    const seen: CaptureSnapshot[] = [];
    capture.subscribe((s) => seen.push(s));
    await capture.start();
    expect(seen.map((s) => s.state)).toEqual(["requesting", "recording"]);
    meters[0]!.level(0.4);
    clock.ms += 2500;
    expect(capture.snapshot()).toMatchObject({ state: "recording", level: 0.4, elapsedSeconds: 2.5, mimeType: "audio/webm;codecs=opus" });
    meters[0]!.level(3);
    expect(capture.snapshot().level).toBe(1);

    const stopping = capture.stop();
    expect(capture.snapshot().state).toBe("stopping");
    expect(released(streams)).toBe(true);
    expect(meters[0]!.closed).toBe(true);
    const take = await stopping;
    expect(take).toMatchObject({ mimeType: "audio/webm;codecs=opus", durationSeconds: 2.5 });
    expect(await take!.blob.text()).toBe("speech");
    clock.ms += 5000;
    expect(capture.snapshot()).toMatchObject({ state: "stopped", level: 0, elapsedSeconds: 2.5, take });
  });

  it("opens one stream and recorder for repeated and concurrent starts", async () => {
    const { capture, getUserMedia, recorders } = fakeDevice();
    expect(await Promise.all([capture.start(), capture.start(), capture.retry()])).toEqual([true, true, true]);
    expect(await capture.start()).toBe(true);
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(recorders).toHaveLength(1);
  });

  it("treats stop and discard before a start, and a second stop, as no-ops", async () => {
    const { capture, getUserMedia } = fakeDevice();
    const listener = vi.fn();
    capture.subscribe(listener);
    expect(await capture.stop()).toBeUndefined();
    await capture.discard();
    expect(listener).not.toHaveBeenCalled();
    expect(getUserMedia).not.toHaveBeenCalled();
    await capture.start();
    const [first, second] = await Promise.all([capture.stop(), capture.stop()]);
    expect(second).toBe(first);
    expect(await capture.stop()).toBe(first);
    expect(capture.snapshot().state).toBe("stopped");
  });

  it.each([
    ["NotAllowedError", "blocking the microphone"],
    ["NotFoundError", "No microphone was found"],
    ["NotReadableError", "in use by another app"],
    ["AbortError", "could not be opened: nope"],
  ])("reports %s without throwing or making a recorder", async (name, words) => {
    const { capture, recorders } = fakeDevice({ getUserMedia: async () => { throw new DOMException("nope", name); } });
    expect(await capture.start()).toBe(false);
    expect(capture.snapshot().state).toBe("error");
    expect(capture.snapshot().problem!.message).toContain(words);
    expect(recorders).toHaveLength(0);
    expect(await capture.stop()).toBeUndefined();
  });

  it("can be tried again after permission is granted", async () => {
    let allowed = false;
    const { capture } = fakeDevice({
      getUserMedia: async () => {
        if (!allowed) throw new DOMException("no", "NotAllowedError");
        return new FakeStream();
      },
    });
    expect(await capture.start()).toBe(false);
    allowed = true;
    expect(await capture.retry()).toBe(true);
    expect(capture.snapshot().problem).toBeUndefined();
  });

  it("releases the microphone when the recorder cannot be made", async () => {
    const { capture, streams } = fakeDevice({ createRecorder: () => { throw new Error("broken"); } });
    expect(await capture.start()).toBe(false);
    expect(capture.snapshot().problem!.message).toContain("broken");
    expect(released(streams)).toBe(true);
  });

  it("keeps what was recorded when the device is lost", async () => {
    const { capture, streams, meters, clock } = fakeDevice();
    await capture.start();
    clock.ms += 1500;
    streams[0]!.track.unplug();
    expect(capture.snapshot()).toMatchObject({ state: "error", elapsedSeconds: 1.5, level: 0 });
    expect(capture.snapshot().problem!.message).toContain("disconnected");
    expect(released(streams)).toBe(true);
    expect(meters[0]!.closed).toBe(true);
    const take = await capture.stop();
    expect(take).toMatchObject({ durationSeconds: 1.5 });
    expect(capture.snapshot()).toMatchObject({ state: "error", take });
    expect(await capture.retry()).toBe(true);
    expect(capture.snapshot().take).toBeUndefined();
  });

  it("reports a recorder that fails or stops by itself", async () => {
    const { capture, streams, recorders } = fakeDevice();
    await capture.start();
    recorders[0]!.onerror!({ error: new Error("encoder gave up") });
    expect(capture.snapshot()).toMatchObject({ state: "error", problem: { message: "Recording failed: encoder gave up" } });
    await capture.stop();
    await capture.retry();
    recorders[1]!.state = "inactive";
    recorders[1]!.onstop!();
    expect(capture.snapshot().problem!.message).toContain("stopped unexpectedly");
    expect(released(streams)).toBe(true);
  });

  it("makes no take from an empty capture, and can record again", async () => {
    const { capture, streams, recorders } = fakeDevice();
    await capture.start();
    recorders[0]!.audio = "";
    expect(await capture.stop()).toBeUndefined();
    expect(capture.snapshot().state).toBe("error");
    expect(capture.snapshot().problem!.message).toContain("Nothing was recorded");
    expect(capture.snapshot().take).toBeUndefined();
    expect(released(streams)).toBe(true);
    expect(await capture.start()).toBe(true);
    expect((await capture.stop())!.blob.size).toBeGreaterThan(0);
  });

  it.each([
    [["audio/webm;codecs=opus", "audio/mp4"], "audio/webm;codecs=opus"],
    [["audio/mp4"], "audio/mp4"],
    [[], undefined],
  ])("negotiates a format among %j", async (supported, expected) => {
    const { capture, recorders } = fakeDevice({ isTypeSupported: (type) => (supported as string[]).includes(type) });
    expect(await capture.start()).toBe(true);
    expect(recorders[0]!.options.mimeType).toBe(expected);
    expect((await capture.stop())!.mimeType).toBe(expected ?? "audio/x-default");
  });

  it("falls back to the recorder's default when a supported format is refused", async () => {
    const recorders: FakeRecorder[] = [];
    const { capture } = fakeDevice({
      createRecorder: (_stream, options) => {
        if (options.mimeType) throw new Error("NotSupportedError");
        const recorder = new FakeRecorder(options);
        recorders.push(recorder);
        return recorder;
      },
    });
    expect(await capture.start()).toBe(true);
    expect(recorders[0]!.options).toEqual({});
  });

  it("discards a take in progress or finished", async () => {
    const { capture, streams, clock } = fakeDevice();
    await capture.start();
    clock.ms += 1000;
    await capture.discard();
    expect(capture.snapshot()).toEqual({ state: "idle", elapsedSeconds: 0, level: 0 });
    await capture.start();
    const stopping = capture.stop();
    await capture.discard();
    expect(await stopping).toBeUndefined();
    await capture.start();
    await capture.stop();
    await capture.discard();
    expect(capture.snapshot().take).toBeUndefined();
    expect(released(streams)).toBe(true);
  });

  it("restarts on retry while recording", async () => {
    const { capture, streams } = fakeDevice();
    await capture.start();
    expect(await capture.retry()).toBe(true);
    expect(streams).toHaveLength(2);
    expect(released(streams.slice(0, 1))).toBe(true);
    expect(streams[1]!.track.stopped).toBe(false);
  });

  it.each(["stop", "discard", "dispose"] as const)("releases a microphone that arrives after %s", async (cancel) => {
    let grant!: (stream: CaptureStream) => void;
    const { capture, recorders } = fakeDevice({ getUserMedia: () => new Promise((resolve) => { grant = resolve; }) });
    const started = capture.start();
    expect(capture.snapshot().state).toBe("requesting");
    await capture[cancel]();
    expect(await started).toBe(false); // without waiting for the permission prompt
    const stream = new FakeStream();
    grant(stream);
    await Promise.resolve();
    expect(stream.track.stopped).toBe(true);
    expect(recorders).toHaveLength(0);
    expect(capture.snapshot().state).toBe("idle");
  });

  it("disposes once, stopping the recorder and every track, and stays disposed", async () => {
    const { capture, getUserMedia, streams, recorders } = fakeDevice();
    await capture.start();
    capture.dispose();
    capture.dispose();
    expect(recorders[0]!.state).toBe("inactive");
    expect(released(streams)).toBe(true);
    expect(await capture.start()).toBe(false);
    expect(await capture.retry()).toBe(false);
    expect(getUserMedia).toHaveBeenCalledOnce();
  });
});

describe("browserCaptureDeps", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  it("touches nothing until used, and refuses where recording is not possible", async () => {
    const getUserMedia = vi.fn();
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    vi.stubGlobal("MediaRecorder", undefined);
    const deps = browserCaptureDeps();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(deps.isTypeSupported("audio/mp4")).toBe(false);
    await expect(deps.getUserMedia({ audio: true })).rejects.toThrow("cannot record audio");
  });

  it("reads the input's peak until closed", () => {
    vi.useFakeTimers();
    const close = vi.fn(async () => {});
    vi.stubGlobal("AudioContext", class {
      createAnalyser() { return { fftSize: 0, getFloatTimeDomainData: (out: Float32Array) => { out[0] = -0.5; } }; }
      createMediaStreamSource() { return { connect() {} }; }
      resume = async () => {};
      close = close;
    });
    const onLevel = vi.fn();
    const meter = browserCaptureDeps().createLevelMeter!({}, onLevel);
    vi.advanceTimersByTime(100);
    expect(onLevel).toHaveBeenLastCalledWith(0.5);
    meter.close();
    vi.advanceTimersByTime(500);
    expect(onLevel).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });
});
