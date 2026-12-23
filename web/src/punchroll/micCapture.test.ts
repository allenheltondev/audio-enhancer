import { describe, expect, it, vi } from "vitest";
import { MicCapture, type CaptureRecorder, type CaptureStream, type MicCaptureDeps, type Track } from "./micCapture";

// --- fakes ---

function fakeTrack(): Track & { stopped: boolean; fireEnded(): void } {
  const listeners = new Set<() => void>();
  return {
    stopped: false,
    stop() { this.stopped = true; },
    addEventListener(_type: "ended", fn: () => void) { listeners.add(fn); },
    removeEventListener(_type: "ended", fn: () => void) { listeners.delete(fn); },
    fireEnded() { for (const fn of listeners) fn(); },
  };
}

function fakeStream(trackCount = 1) {
  const tracks = Array.from({ length: trackCount }, () => fakeTrack());
  const stream: CaptureStream & { tracks: ReturnType<typeof fakeTrack>[] } = {
    tracks,
    getTracks: () => tracks,
    getAudioTracks: () => tracks,
  };
  return stream;
}

function fakeRecorder(mimeType: string) {
  let state = "inactive";
  const recorder: CaptureRecorder & {
    started: boolean;
    stopped: boolean;
    emitData(data: Blob): void;
    fireStop(): void;
    fireError(error?: unknown): void;
  } = {
    mimeType,
    get state() { return state; },
    started: false,
    stopped: false,
    ondataavailable: null,
    onstop: null,
    onerror: null,
    start() { this.started = true; state = "recording"; },
    stop() { this.stopped = true; state = "inactive"; },
    emitData(data: Blob) { this.ondataavailable?.({ data }); },
    fireStop() { this.onstop?.(); },
    fireError(error?: unknown) { this.onerror?.({ error }); },
  };
  return recorder;
}

interface FakeDepsOptions {
  getUserMedia?: MicCaptureDeps["getUserMedia"];
  supportedTypes?: string[];
  recorderMimeType?: string;
  withLevelMeter?: boolean;
  now?: () => number;
}

function fakeDeps(options: FakeDepsOptions = {}) {
  const stream = fakeStream();
  const recorder = fakeRecorder(options.recorderMimeType ?? "audio/webm");
  const meter = { closed: false, close() { this.closed = true; } };
  let levelCallback: ((peak: number) => void) | undefined;
  const supported = new Set(options.supportedTypes ?? ["audio/webm"]);

  const deps: MicCaptureDeps = {
    getUserMedia: vi.fn(options.getUserMedia ?? (async () => stream)),
    createRecorder: vi.fn(() => recorder),
    isTypeSupported: (mimeType: string) => supported.has(mimeType),
    ...(options.withLevelMeter
      ? {
          createLevelMeter: (_stream: unknown, onLevel: (peak: number) => void) => {
            levelCallback = onLevel;
            return meter;
          },
        }
      : {}),
    ...(options.now ? { now: options.now } : {}),
  };

  return {
    deps,
    stream,
    recorder,
    meter,
    emitLevel: (peak: number) => levelCallback?.(peak),
    getUserMediaMock: deps.getUserMedia as ReturnType<typeof vi.fn>,
    createRecorderMock: deps.createRecorder as ReturnType<typeof vi.fn>,
  };
}

// --- tests ---

describe("construction and snapshot do not touch the microphone", () => {
  it("never calls getUserMedia from constructor, snapshot or subscribe", () => {
    const { deps, getUserMediaMock } = fakeDeps();
    const capture = new MicCapture(deps);
    capture.snapshot();
    const unsubscribe = capture.subscribe(() => {});
    capture.snapshot();
    unsubscribe();
    expect(getUserMediaMock).not.toHaveBeenCalled();
  });

  it("starts in the idle state with zero elapsed time and level", () => {
    const { deps } = fakeDeps();
    const capture = new MicCapture(deps);
    expect(capture.snapshot()).toEqual({
      state: "idle",
      elapsedSeconds: 0,
      level: 0,
    });
  });
});

describe("start", () => {
  it("requests audio only, never video", async () => {
    const { deps, getUserMediaMock } = fakeDeps();
    const capture = new MicCapture(deps);
    await capture.start();
    expect(getUserMediaMock).toHaveBeenCalledTimes(1);
    const constraints = getUserMediaMock.mock.calls[0]?.[0] as MediaStreamConstraints;
    expect(constraints.audio).toBeTruthy();
    expect(constraints.video).toBe(false);
  });

  it("moves through requesting to recording and notifies subscribers", async () => {
    const { deps } = fakeDeps();
    const capture = new MicCapture(deps);
    const states: string[] = [];
    capture.subscribe((s) => states.push(s.state));
    await capture.start();
    expect(states).toEqual(["requesting", "recording"]);
    expect(capture.snapshot().state).toBe("recording");
  });

  it("resolves true when recording starts", async () => {
    const { deps } = fakeDeps();
    const capture = new MicCapture(deps);
    await expect(capture.start()).resolves.toBe(true);
  });

  it("opens only one stream and recorder for concurrent starts", async () => {
    const { deps, getUserMediaMock, createRecorderMock } = fakeDeps();
    const capture = new MicCapture(deps);
    const [a, b, c] = await Promise.all([capture.start(), capture.start(), capture.start()]);
    expect(a).toBe(true);
    expect(b).toBe(true);
    expect(c).toBe(true);
    expect(getUserMediaMock).toHaveBeenCalledTimes(1);
    expect(createRecorderMock).toHaveBeenCalledTimes(1);
  });

  it("ignores start() while already recording", async () => {
    const { deps, getUserMediaMock, createRecorderMock } = fakeDeps();
    const capture = new MicCapture(deps);
    await capture.start();
    await capture.start();
    expect(getUserMediaMock).toHaveBeenCalledTimes(1);
    expect(createRecorderMock).toHaveBeenCalledTimes(1);
    expect(capture.snapshot().state).toBe("recording");
  });

  it("passes only a supported mimeType to createRecorder, trying audio/mp4 first", async () => {
    const { deps, createRecorderMock } = fakeDeps({ supportedTypes: ["audio/mp4", "audio/webm"] });
    const capture = new MicCapture(deps);
    await capture.start();
    expect(createRecorderMock).toHaveBeenCalledWith(expect.anything(), { mimeType: "audio/mp4" });
  });

  it("falls back to the next supported type when audio/mp4 is unavailable", async () => {
    const { deps, createRecorderMock } = fakeDeps({ supportedTypes: ["audio/webm"] });
    const capture = new MicCapture(deps);
    await capture.start();
    expect(createRecorderMock).toHaveBeenCalledWith(expect.anything(), { mimeType: "audio/webm" });
  });

  it("omits mimeType entirely when no candidate is supported, letting the recorder choose", async () => {
    const { deps, createRecorderMock } = fakeDeps({ supportedTypes: [] });
    const capture = new MicCapture(deps);
    await capture.start();
    expect(createRecorderMock).toHaveBeenCalledWith(expect.anything(), {});
    expect(capture.snapshot().state).toBe("recording");
  });
});

describe("denied permission", () => {
  it("resolves false, sets state error with a human-readable problem, and creates no recorder", async () => {
    const denied = Object.assign(new Error("denied"), { name: "NotAllowedError" });
    const { deps, createRecorderMock } = fakeDeps({
      getUserMedia: async () => { throw denied; },
    });
    const capture = new MicCapture(deps);
    await expect(capture.start()).resolves.toBe(false);
    const snapshot = capture.snapshot();
    expect(snapshot.state).toBe("error");
    expect(snapshot.problem?.message).toMatch(/microphone access was denied/i);
    expect(createRecorderMock).not.toHaveBeenCalled();
  });

  it("reports a missing microphone distinctly", async () => {
    const missing = Object.assign(new Error("not found"), { name: "NotFoundError" });
    const { deps } = fakeDeps({
      getUserMedia: async () => { throw missing; },
    });
    const capture = new MicCapture(deps);
    await expect(capture.start()).resolves.toBe(false);
    expect(capture.snapshot().problem?.message).toMatch(/no microphone was found/i);
  });
});

describe("stop", () => {
  it("resolves with the take built from the recorded chunks", async () => {
    const { deps, recorder } = fakeDeps();
    const capture = new MicCapture(deps);
    await capture.start();
    recorder.emitData(new Blob(["audio-bytes"], { type: "audio/webm" }));
    const stopPromise = capture.stop();
    recorder.fireStop();
    const take = await stopPromise;
    expect(take).toBeDefined();
    expect(take?.mimeType).toBe("audio/webm");
    expect(take?.blob.size).toBeGreaterThan(0);
    expect(capture.snapshot().state).toBe("stopped");
    expect(capture.snapshot().take).toEqual(take);
  });

  it("is a safe no-op before start", async () => {
    const { deps } = fakeDeps();
    const capture = new MicCapture(deps);
    await expect(capture.stop()).resolves.toBeUndefined();
    expect(capture.snapshot().state).toBe("idle");
  });

  it("is a safe no-op on a double stop", async () => {
    const { deps, recorder } = fakeDeps();
    const capture = new MicCapture(deps);
    await capture.start();
    recorder.emitData(new Blob(["x"]));
    const first = capture.stop();
    recorder.fireStop();
    await first;
    await expect(capture.stop()).resolves.toBeUndefined();
  });

  it("releases the stream tracks when the take completes", async () => {
    const { deps, recorder, stream } = fakeDeps();
    const capture = new MicCapture(deps);
    await capture.start();
    recorder.emitData(new Blob(["x"]));
    const stopPromise = capture.stop();
    recorder.fireStop();
    await stopPromise;
    expect(stream.tracks.every((t) => t.stopped)).toBe(true);
  });

  it("resolves undefined and sets an error problem on an empty capture", async () => {
    const { deps, recorder } = fakeDeps();
    const capture = new MicCapture(deps);
    await capture.start();
    // No data ever arrives.
    const stopPromise = capture.stop();
    recorder.fireStop();
    await expect(stopPromise).resolves.toBeUndefined();
    const snapshot = capture.snapshot();
    expect(snapshot.state).toBe("error");
    expect(snapshot.problem?.message).toMatch(/nothing was recorded/i);
    expect(snapshot.take).toBeUndefined();
  });
});

describe("discard", () => {
  it("is a safe no-op before start", async () => {
    const { deps } = fakeDeps();
    const capture = new MicCapture(deps);
    await capture.discard();
    expect(capture.snapshot().state).toBe("idle");
  });

  it("throws the take away and returns to idle", async () => {
    const { deps, recorder, stream } = fakeDeps();
    const capture = new MicCapture(deps);
    await capture.start();
    recorder.emitData(new Blob(["x"]));
    await capture.discard();
    const snapshot = capture.snapshot();
    expect(snapshot.state).toBe("idle");
    expect(snapshot.take).toBeUndefined();
    expect(stream.tracks.every((t) => t.stopped)).toBe(true);
  });

  it("settles a pending stop() with undefined when discarding mid-stop", async () => {
    const { deps, recorder } = fakeDeps();
    const capture = new MicCapture(deps);
    await capture.start();
    recorder.emitData(new Blob(["x"]));
    const stopPromise = capture.stop();
    // Discard before the recorder's onstop fires.
    await capture.discard();
    await expect(stopPromise).resolves.toBeUndefined();
    expect(capture.snapshot().state).toBe("idle");
    expect(capture.snapshot().take).toBeUndefined();
  });
});

describe("retry", () => {
  it("starts a fresh capture after a denied permission", async () => {
    const denied = Object.assign(new Error("denied"), { name: "NotAllowedError" });
    let calls = 0;
    const stream = fakeStream();
    const recorder = fakeRecorder("audio/webm");
    const deps: MicCaptureDeps = {
      getUserMedia: async () => {
        calls += 1;
        if (calls === 1) throw denied;
        return stream;
      },
      createRecorder: () => recorder,
      isTypeSupported: () => true,
    };
    const capture = new MicCapture(deps);
    await expect(capture.start()).resolves.toBe(false);
    expect(capture.snapshot().state).toBe("error");
    await expect(capture.retry()).resolves.toBe(true);
    expect(capture.snapshot().state).toBe("recording");
    expect(capture.snapshot().problem).toBeUndefined();
  });

  it("starts a fresh capture after an empty capture error", async () => {
    const { deps, recorder } = fakeDeps();
    const capture = new MicCapture(deps);
    await capture.start();
    const stopPromise = capture.stop();
    recorder.fireStop();
    await stopPromise;
    expect(capture.snapshot().state).toBe("error");
    await expect(capture.retry()).resolves.toBe(true);
    expect(capture.snapshot().state).toBe("recording");
  });
});

describe("device loss", () => {
  it("sets an error when a track ends during recording", async () => {
    const { deps, stream } = fakeDeps();
    const capture = new MicCapture(deps);
    await capture.start();
    stream.tracks[0]?.fireEnded();
    const snapshot = capture.snapshot();
    expect(snapshot.state).toBe("error");
    expect(snapshot.problem?.message).toMatch(/disconnected/i);
  });

  it("releases the stream on device loss", async () => {
    const { deps, stream } = fakeDeps();
    const capture = new MicCapture(deps);
    await capture.start();
    stream.tracks[0]?.fireEnded();
    expect(stream.tracks.every((t) => t.stopped)).toBe(true);
  });
});

describe("level meter", () => {
  it("reflects onLevel peaks in snapshot().level while recording", async () => {
    const { deps, emitLevel } = fakeDeps({ withLevelMeter: true });
    const capture = new MicCapture(deps);
    await capture.start();
    emitLevel(0.5);
    expect(capture.snapshot().level).toBe(0.5);
    emitLevel(0.8);
    expect(capture.snapshot().level).toBe(0.8);
  });

  it("clamps the level to the 0-1 range", async () => {
    const { deps, emitLevel } = fakeDeps({ withLevelMeter: true });
    const capture = new MicCapture(deps);
    await capture.start();
    emitLevel(1.5);
    expect(capture.snapshot().level).toBe(1);
    emitLevel(-0.2);
    expect(capture.snapshot().level).toBe(0);
  });

  it("closes the meter when the stream is released", async () => {
    const { deps, recorder, meter } = fakeDeps({ withLevelMeter: true });
    const capture = new MicCapture(deps);
    await capture.start();
    recorder.emitData(new Blob(["x"]));
    const stopPromise = capture.stop();
    recorder.fireStop();
    await stopPromise;
    expect(meter.closed).toBe(true);
  });
});

describe("elapsed time", () => {
  it("uses deps.now() when provided", async () => {
    let now = 1000;
    const { deps, recorder } = fakeDeps({ now: () => now });
    const capture = new MicCapture(deps);
    await capture.start();
    now = 3500; // 2.5 seconds later
    expect(capture.snapshot().elapsedSeconds).toBeCloseTo(2.5);
    recorder.emitData(new Blob(["x"]));
    const stopPromise = capture.stop();
    now = 5000;
    recorder.fireStop();
    const take = await stopPromise;
    expect(take?.durationSeconds).toBeCloseTo(4);
  });

  it("reports zero elapsed time when idle", () => {
    const { deps } = fakeDeps({ now: () => 5000 });
    const capture = new MicCapture(deps);
    expect(capture.snapshot().elapsedSeconds).toBe(0);
  });
});

describe("recorder error", () => {
  it("sets an error state when the recorder reports an error", async () => {
    const { deps, recorder } = fakeDeps();
    const capture = new MicCapture(deps);
    await capture.start();
    recorder.fireError(new Error("encoder exploded"));
    const snapshot = capture.snapshot();
    expect(snapshot.state).toBe("error");
    expect(snapshot.problem?.message).toMatch(/encoder exploded/);
  });
});

describe("dispose", () => {
  it("is idempotent", async () => {
    const { deps } = fakeDeps();
    const capture = new MicCapture(deps);
    await capture.start();
    capture.dispose();
    capture.dispose();
    expect(capture.snapshot().state).toBe("recording"); // state is not forced, but nothing throws
  });

  it("stops the active recorder and every track of the held stream", async () => {
    const { deps, recorder, stream } = fakeDeps();
    const capture = new MicCapture(deps);
    await capture.start();
    capture.dispose();
    expect(recorder.stopped).toBe(true);
    expect(stream.tracks.every((t) => t.stopped)).toBe(true);
  });

  it("makes start() resolve false afterwards", async () => {
    const { deps } = fakeDeps();
    const capture = new MicCapture(deps);
    capture.dispose();
    await expect(capture.start()).resolves.toBe(false);
  });

  it("stops tracks of a stream that arrives after dispose", async () => {
    const stream = fakeStream();
    let resolveGum: ((s: CaptureStream) => void) | undefined;
    const deps: MicCaptureDeps = {
      getUserMedia: () => new Promise<CaptureStream>((resolve) => { resolveGum = resolve; }),
      createRecorder: () => fakeRecorder("audio/webm"),
      isTypeSupported: () => true,
    };
    const capture = new MicCapture(deps);
    const startPromise = capture.start();
    capture.dispose();
    resolveGum?.(stream);
    await startPromise;
    expect(stream.tracks.every((t) => t.stopped)).toBe(true);
  });
});

describe("subscribe", () => {
  it("returns an unsubscribe function that stops notifications", async () => {
    const { deps } = fakeDeps();
    const capture = new MicCapture(deps);
    const listener = vi.fn();
    const unsubscribe = capture.subscribe(listener);
    await capture.start();
    const callsAfterStart = listener.mock.calls.length;
    expect(callsAfterStart).toBeGreaterThan(0);
    unsubscribe();
    await capture.discard();
    expect(listener.mock.calls.length).toBe(callsAfterStart);
  });
});
