import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MicCapture, type CaptureRecorder, type MicCaptureDeps } from "./micCapture";

class FakeTrack {
  stopped = false;
  listeners = new Set<() => void>();
  stop() { this.stopped = true; }
  addEventListener(_type: "ended", listener: () => void) { this.listeners.add(listener); }
  removeEventListener(_type: "ended", listener: () => void) { this.listeners.delete(listener); }
  /** What a track does when its device is unplugged. */
  end() { [...this.listeners].forEach((listener) => listener()); }
}

/** Behaves like MediaRecorder: stop() goes inactive at once and delivers its events later. */
class FakeRecorder implements CaptureRecorder {
  state = "inactive";
  mimeType: string;
  timeslice?: number;
  /** What stop() hands over last. */
  last = "tail";
  ondataavailable: CaptureRecorder["ondataavailable"] = null;
  onstop: CaptureRecorder["onstop"] = null;
  onerror: CaptureRecorder["onerror"] = null;
  constructor(readonly options: { mimeType?: string }, fallbackType: string) { this.mimeType = options.mimeType ?? fallbackType; }
  start(timeslice?: number) { this.state = "recording"; this.timeslice = timeslice; }
  emit(text: string) { this.ondataavailable?.({ data: new Blob([text]) }); }
  stop() {
    if (this.state === "inactive") return;
    this.state = "inactive";
    queueMicrotask(() => this.flush());
  }
  flush() { this.emit(this.last); this.onstop?.(); }
}

function fakeDevice(options: { supported?: string[] } = {}) {
  const tracks: FakeTrack[] = [];
  const recorders: FakeRecorder[] = [];
  const meters: { onLevel: (peak: number) => void; closed: boolean }[] = [];
  const clock = { ms: 1000 };
  const supported = options.supported ?? ["audio/webm;codecs=opus", "audio/webm"];
  const getUserMedia = vi.fn<MicCaptureDeps["getUserMedia"]>(async () => {
    const audio = new FakeTrack();
    const other = new FakeTrack();
    tracks.push(audio, other);
    return { getTracks: () => [audio, other], getAudioTracks: () => [audio] };
  });
  const createRecorder = vi.fn((_stream: unknown, init: { mimeType?: string }) => {
    const recorder = new FakeRecorder(init, "audio/x-default");
    recorders.push(recorder);
    return recorder;
  });
  const deps: MicCaptureDeps = {
    getUserMedia, createRecorder,
    isTypeSupported: (type) => supported.includes(type),
    createLevelMeter(_stream, onLevel) {
      const meter = { onLevel, closed: false };
      meters.push(meter);
      return { close: () => { meter.closed = true; } };
    },
    now: () => clock.ms,
  };
  const released = () => tracks.every((t) => t.stopped && t.listeners.size === 0) && meters.every((m) => m.closed)
    && recorders.every((r) => r.state === "inactive");
  return { deps, getUserMedia, createRecorder, tracks, recorders, meters, clock, released };
}

const refusal = (name: string) => Object.assign(new Error("refused"), { name });

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("a take", () => {
  it("does not touch the microphone until start()", () => {
    const device = fakeDevice();
    const capture = new MicCapture(device.deps);
    capture.subscribe(() => {});
    expect(capture.snapshot()).toEqual({ state: "idle", elapsedSeconds: 0, level: 0 });
    expect(device.getUserMedia).not.toHaveBeenCalled();
  });

  it("asks for audio only, records, and releases the microphone on stop", async () => {
    const device = fakeDevice();
    const capture = new MicCapture(device.deps);
    const states: string[] = [];
    capture.subscribe((s) => states.push(s.state));
    expect(await capture.start()).toBe(true);
    const constraints = device.getUserMedia.mock.calls[0]![0];
    expect(constraints.audio).toBeTruthy();
    expect(constraints.video).toBe(false);
    device.recorders[0]!.emit("head ");
    device.clock.ms += 2500;
    expect(capture.snapshot()).toMatchObject({ state: "recording", elapsedSeconds: 2.5, mimeType: "audio/webm;codecs=opus" });

    const take = await capture.stop();
    device.clock.ms += 5000;
    expect(await take!.blob.text()).toBe("head tail");
    expect(take).toMatchObject({ mimeType: "audio/webm;codecs=opus", durationSeconds: 2.5 });
    expect(take!.blob.type).toBe("audio/webm;codecs=opus");
    expect(capture.snapshot()).toMatchObject({ state: "stopped", take, elapsedSeconds: 2.5, level: 0 });
    expect(states.filter((s, n) => s !== states[n - 1])).toEqual(["requesting", "recording", "stopping", "stopped"]);
    expect(device.released()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports the level and the passing time while recording", async () => {
    const device = fakeDevice();
    const capture = new MicCapture(device.deps);
    const listener = vi.fn();
    const unsubscribe = capture.subscribe(listener);
    await capture.start();
    device.meters[0]!.onLevel(0.4);
    expect(capture.snapshot().level).toBe(0.4);
    device.meters[0]!.onLevel(3);
    expect(capture.snapshot().level).toBe(1);

    listener.mockClear();
    device.clock.ms += 1000;
    vi.advanceTimersByTime(250);
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ elapsedSeconds: 1 }));

    unsubscribe();
    listener.mockClear();
    await capture.stop();
    device.meters[0]!.onLevel(0.9);
    expect(listener).not.toHaveBeenCalled();
    expect(capture.snapshot().level).toBe(0);
  });

  it("treats stop and discard before start, and a second stop, as no-ops", async () => {
    const device = fakeDevice();
    const capture = new MicCapture(device.deps);
    expect(await capture.stop()).toBeUndefined();
    await capture.discard();
    expect(capture.snapshot().state).toBe("idle");
    expect(device.getUserMedia).not.toHaveBeenCalled();

    await capture.start();
    const [first, second] = await Promise.all([capture.stop(), capture.stop()]);
    expect(second).toBe(first);
    expect(await capture.stop()).toBe(first);
    expect(capture.snapshot().state).toBe("stopped");
  });

  it("discards a take in progress or finished", async () => {
    const device = fakeDevice();
    const capture = new MicCapture(device.deps);
    await capture.start();
    device.recorders[0]!.emit("unwanted");
    await capture.discard();
    expect(capture.snapshot()).toEqual({ state: "idle", elapsedSeconds: 0, level: 0 });
    expect(device.released()).toBe(true);

    await capture.start();
    const stopping = capture.stop();
    await capture.discard(); // before the recorder has handed over
    expect(await stopping).toBeUndefined();
    await vi.runAllTimersAsync();
    expect(capture.snapshot()).toEqual({ state: "idle", elapsedSeconds: 0, level: 0 });

    await capture.start();
    await capture.stop();
    await capture.discard();
    expect(capture.snapshot().take).toBeUndefined();
  });

  it("starts over on retry, during a take or after one", async () => {
    const device = fakeDevice();
    const capture = new MicCapture(device.deps);
    await capture.start();
    device.recorders[0]!.emit("flubbed");
    expect(await capture.retry()).toBe(true);
    expect(device.tracks[0]!.stopped).toBe(true);
    expect(await (await capture.stop())!.blob.text()).toBe("tail");

    expect(await capture.retry()).toBe(true);
    expect(capture.snapshot()).toMatchObject({ state: "recording" });
    expect(capture.snapshot().take).toBeUndefined();
    expect(device.getUserMedia).toHaveBeenCalledTimes(3);
  });
});

describe("repeated starts", () => {
  it("open one stream and one recorder", async () => {
    const device = fakeDevice();
    const capture = new MicCapture(device.deps);
    expect(await Promise.all([capture.start(), capture.start(), capture.retry()])).toEqual([true, true, true]);
    expect(await capture.start()).toBe(true);
    expect(device.getUserMedia).toHaveBeenCalledTimes(1);
    expect(device.createRecorder).toHaveBeenCalledTimes(1);
  });

  it("are refused while a take is being saved", async () => {
    const device = fakeDevice();
    const capture = new MicCapture(device.deps);
    await capture.start();
    const stopping = capture.stop();
    expect(await capture.start()).toBe(false);
    expect(await stopping).toBeDefined();
    expect(device.getUserMedia).toHaveBeenCalledTimes(1);
  });

  it.each(["stop", "discard", "dispose"] as const)("can be abandoned with %s() while the browser is still asking", async (how) => {
    const device = fakeDevice();
    const capture = new MicCapture(device.deps);
    const started = capture.start();
    void capture[how]();
    expect(await started).toBe(false);
    expect(capture.snapshot().state).toBe("idle");
    expect(device.tracks.every((t) => t.stopped)).toBe(true);
    expect(device.createRecorder).not.toHaveBeenCalled();
  });
});

describe("refusals and failures", () => {
  it.each([
    ["NotAllowedError", /blocking the microphone/],
    ["NotFoundError", /No microphone/],
    ["NotReadableError", /in use/],
    ["AbortError", /could not start: refused/],
  ])("explains %s, and can be retried", async (name, message) => {
    const device = fakeDevice();
    device.getUserMedia.mockRejectedValueOnce(refusal(name));
    const capture = new MicCapture(device.deps);
    expect(await capture.start()).toBe(false);
    expect(capture.snapshot().state).toBe("error");
    expect(capture.snapshot().problem!.message).toMatch(message);
    expect(device.createRecorder).not.toHaveBeenCalled();

    expect(await capture.retry()).toBe(true);
    expect(capture.snapshot().problem).toBeUndefined();
  });

  it("releases the microphone when no recorder can be made", async () => {
    const device = fakeDevice();
    device.createRecorder.mockImplementation(() => { throw new Error("no recorder"); });
    const capture = new MicCapture(device.deps);
    expect(await capture.start()).toBe(false);
    expect(capture.snapshot()).toMatchObject({ state: "error", problem: { message: expect.stringContaining("no recorder") } });
    expect(device.released()).toBe(true);
  });

  it("refuses an empty capture, and can record again", async () => {
    const device = fakeDevice();
    const capture = new MicCapture(device.deps);
    await capture.start();
    device.recorders[0]!.last = "";
    expect(await capture.stop()).toBeUndefined();
    expect(capture.snapshot()).toMatchObject({ state: "error", problem: { message: expect.stringContaining("Nothing was recorded") } });
    expect(capture.snapshot().take).toBeUndefined();
    expect(device.released()).toBe(true);

    expect(await capture.start()).toBe(true);
    expect(await capture.stop()).toBeDefined();
    expect(capture.snapshot().state).toBe("stopped");
  });
});

describe("device loss", () => {
  const kept = expect.objectContaining({ message: expect.stringMatching(/disconnected.*is kept/) });

  it("ends the take when the track ends, keeping what was recorded", async () => {
    const device = fakeDevice();
    const capture = new MicCapture(device.deps);
    await capture.start();
    device.recorders[0]!.emit("so far ");
    device.clock.ms += 3000;
    device.tracks[0]!.end();
    await vi.runAllTimersAsync();
    expect(capture.snapshot()).toMatchObject({ state: "error", problem: kept, elapsedSeconds: 3 });
    expect(await (await capture.stop())!.blob.text()).toBe("so far tail");
    expect(device.released()).toBe(true);
  });

  it("waits for the last data when the recorder went inactive by itself", async () => {
    const device = fakeDevice();
    const capture = new MicCapture(device.deps);
    await capture.start();
    const recorder = device.recorders[0]!;
    recorder.state = "inactive";
    device.tracks[0]!.end();
    recorder.flush();
    await vi.runAllTimersAsync();
    expect(await capture.snapshot().take!.blob.text()).toBe("tail");
    expect(capture.snapshot().state).toBe("error");
  });

  it.each([
    ["stops unasked", (r: FakeRecorder) => { r.state = "inactive"; r.flush(); }],
    ["fails", (r: FakeRecorder) => { r.onerror?.({ error: new Error("broken") }); }],
    ["goes inactive and fails with no stop event", (r: FakeRecorder) => { r.state = "inactive"; r.emit("tail"); r.onerror?.({}); }],
  ])("is reported when the recorder %s", async (_how, lose) => {
    const device = fakeDevice();
    const capture = new MicCapture(device.deps);
    await capture.start();
    lose(device.recorders[0]!);
    await vi.runAllTimersAsync();
    expect(capture.snapshot()).toMatchObject({ state: "error", problem: kept });
    expect(device.released()).toBe(true);
  });

  it("leaves no take when nothing had arrived", async () => {
    const device = fakeDevice();
    const capture = new MicCapture(device.deps);
    await capture.start();
    device.recorders[0]!.last = "";
    device.tracks[0]!.end();
    await vi.runAllTimersAsync();
    expect(capture.snapshot().take).toBeUndefined();
    expect(capture.snapshot().problem!.message).not.toMatch(/kept/);
    expect(await capture.retry()).toBe(true);
  });
});

describe("format", () => {
  it.each([
    [["audio/webm", "audio/mp4"], "audio/mp4"],
    [["audio/webm;codecs=opus", "audio/webm"], "audio/webm;codecs=opus"],
    [["audio/ogg;codecs=opus"], "audio/ogg;codecs=opus"],
  ])("from %j asks for %s", async (supported, expected) => {
    const device = fakeDevice({ supported });
    await new MicCapture(device.deps).start();
    expect(device.createRecorder.mock.calls[0]![1]).toEqual({ mimeType: expected });
  });

  it("is left to the recorder when none is supported", async () => {
    const device = fakeDevice({ supported: [] });
    const capture = new MicCapture(device.deps);
    expect(await capture.start()).toBe(true);
    expect(device.createRecorder.mock.calls[0]![1]).toEqual({});
    expect((await capture.stop())!.mimeType).toBe("audio/x-default");
  });

  it("is left to the recorder when the claimed one is refused", async () => {
    const device = fakeDevice();
    device.createRecorder.mockImplementationOnce(() => { throw refusal("NotSupportedError"); });
    const capture = new MicCapture(device.deps);
    expect(await capture.start()).toBe(true);
    expect(device.createRecorder.mock.calls[1]![1]).toEqual({});
    expect(capture.snapshot().mimeType).toBe("audio/x-default");
  });
});

describe("dispose", () => {
  it("stops the recorder and every track, once", async () => {
    const device = fakeDevice();
    const capture = new MicCapture(device.deps);
    const listener = vi.fn();
    capture.subscribe(listener);
    await capture.start();
    const stop = vi.spyOn(device.recorders[0]!, "stop");
    listener.mockClear();
    capture.dispose();
    capture.dispose();
    await vi.runAllTimersAsync();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(device.released()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(listener).not.toHaveBeenCalled();
    expect(await capture.start()).toBe(false);
    expect(await capture.retry()).toBe(false);
    expect(device.getUserMedia).toHaveBeenCalledTimes(1);
  });

  it("settles a stop that is still waiting", async () => {
    const device = fakeDevice();
    const capture = new MicCapture(device.deps);
    await capture.start();
    const stopping = capture.stop();
    capture.dispose();
    expect(await stopping).toBeUndefined();
  });
});
