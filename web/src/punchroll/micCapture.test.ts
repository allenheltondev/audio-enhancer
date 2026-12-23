import { describe, expect, it, vi } from "vitest";
import { MicCapture, type CaptureStream, type MicCaptureDeps, type Track } from "./micCapture";

// --- Fakes ---------------------------------------------------------------------------

interface FakeTrack extends Track {
  stopped: boolean;
  listeners: Set<() => void>;
  end(): void;
}

function fakeTrack(): FakeTrack {
  const listeners = new Set<() => void>();
  const track: FakeTrack = {
    stopped: false,
    listeners,
    stop() { track.stopped = true; },
    addEventListener(_type: "ended", fn: () => void) { listeners.add(fn); },
    removeEventListener(_type: "ended", fn: () => void) { listeners.delete(fn); },
    // Test helper: simulate the device being unplugged.
    end() { for (const fn of listeners) fn(); },
  };
  return track;
}

function fakeStream(trackCount = 1) {
  const tracks = Array.from({ length: trackCount }, () => fakeTrack());
  const stream: CaptureStream & { tracks: FakeTrack[] } = {
    tracks,
    getTracks: () => tracks,
    getAudioTracks: () => tracks,
  };
  return stream;
}

interface FakeRecorder {
  mimeType: string;
  state: string;
  started: boolean;
  stopped: boolean;
  ondataavailable: ((e: { data: Blob }) => void) | null;
  onstop: (() => void) | null;
  onerror: ((e: { error?: unknown }) => void) | null;
  start(timesliceMs?: number): void;
  stop(): void;
  emitData(data: Blob): void;
  emitStop(): void;
  emitError(error?: unknown): void;
}

/**
 * A fake MediaRecorder. Like the real API, stop() asynchronously fires onstop
 * (after any final ondataavailable), so tests that call capture.stop() or
 * capture.discard() don't need to manually pump the stop event.
 */
function fakeRecorder(mimeType: string): FakeRecorder {
  const recorder: FakeRecorder = {
    mimeType,
    state: "inactive",
    started: false,
    stopped: false,
    ondataavailable: null,
    onstop: null,
    onerror: null,
    start() { recorder.started = true; recorder.state = "recording"; },
    stop() {
      if (recorder.stopped) return;
      recorder.stopped = true;
      recorder.state = "inactive";
      queueMicrotask(() => recorder.onstop?.());
    },
    emitData(data: Blob) { recorder.ondataavailable?.({ data }); },
    emitStop() { recorder.onstop?.(); },
    emitError(error?: unknown) { recorder.onerror?.({ error }); },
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
  const streams: Array<ReturnType<typeof fakeStream>> = [];
  const recorders: FakeRecorder[] = [];
  const levelCallbacks: Array<(peak: number) => void> = [];
  const meters: Array<{ closed: boolean; close(): void }> = [];

  // The first stream and recorder are created eagerly so tests can destructure
  // them before start() is called. Subsequent calls create fresh ones.
  const firstStream = fakeStream();
  streams.push(firstStream);
  const firstRecorder = fakeRecorder(options.recorderMimeType ?? "audio/webm");
  recorders.push(firstRecorder);

  const getUserMedia = vi.fn(options.getUserMedia ?? (async () => {
    if (getUserMedia.mock.calls.length === 1) return firstStream;
    const s = fakeStream();
    streams.push(s);
    return s;
  }));
  const createRecorder = vi.fn(() => {
    if (createRecorder.mock.calls.length === 1) return firstRecorder;
    const r = fakeRecorder(options.recorderMimeType ?? "audio/webm");
    recorders.push(r);
    return r;
  });
  const isTypeSupported = vi.fn((type: string) => (options.supportedTypes ?? ["audio/webm"]).includes(type));

  // The first meter is created eagerly (when enabled) so tests can destructure it.
  const firstMeter: { closed: boolean; close(): void } | undefined = options.withLevelMeter
    ? { closed: false, close() { firstMeter!.closed = true; } }
    : undefined;
  if (firstMeter) meters.push(firstMeter);

  const createLevelMeter = options.withLevelMeter
    ? vi.fn((_stream: unknown, onLevel: (peak: number) => void) => {
        levelCallbacks.push(onLevel);
        if (firstMeter && createLevelMeter!.mock.calls.length === 1) return firstMeter;
        const meter = { closed: false, close() { meter.closed = true; } };
        meters.push(meter);
        return meter;
      })
    : undefined;

  const deps: MicCaptureDeps = {
    getUserMedia,
    createRecorder,
    isTypeSupported,
    ...(createLevelMeter ? { createLevelMeter } : {}),
    ...(options.now ? { now: options.now } : {}),
  };

  return {
    deps, streams, recorders, getUserMedia, createRecorder, isTypeSupported,
    createLevelMeter, levelCallbacks, meters,
    stream: firstStream,
    recorder: firstRecorder,
    meter: firstMeter,
  };
}

// --- Tests ---------------------------------------------------------------------------

describe("construction and snapshot do not request the microphone", () => {
  it("constructs, snapshots and subscribes without calling getUserMedia", () => {
    const { deps, getUserMedia } = fakeDeps();
    const capture = new MicCapture(deps);
    expect(capture.snapshot().state).toBe("idle");
    const unsubscribe = capture.subscribe(() => {});
    expect(getUserMedia).not.toHaveBeenCalled();
    unsubscribe();
    expect(getUserMedia).not.toHaveBeenCalled();
  });
});

describe("start", () => {
  it("requests audio only, never video", async () => {
    const { deps, getUserMedia } = fakeDeps();
    const capture = new MicCapture(deps);
    await capture.start();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    const constraints = getUserMedia.mock.calls[0]![0] as MediaStreamConstraints;
    expect(constraints.audio).toBeTruthy();
    expect(constraints.video).toBe(false);
  });

  it("transitions through requesting to recording", async () => {
    const { deps } = fakeDeps();
    const capture = new MicCapture(deps);
    const states: string[] = [];
    capture.subscribe((s) => states.push(s.state));
    await capture.start();
    expect(states).toContain("requesting");
    expect(capture.snapshot().state).toBe("recording");
  });

  it("resolves true on success", async () => {
    const { deps } = fakeDeps();
    const capture = new MicCapture(deps);
    await expect(capture.start()).resolves.toBe(true);
  });

  it("concurrent starts share one getUserMedia call and one recorder", async () => {
    const { deps, getUserMedia, createRecorder } = fakeDeps();
    const capture = new MicCapture(deps);
    const [a, b, c] = await Promise.all([capture.start(), capture.start(), capture.start()]);
    expect(a).toBe(true);
    expect(b).toBe(true);
    expect(c).toBe(true);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(createRecorder).toHaveBeenCalledTimes(1);
  });

  it("start while recording is a no-op returning true", async () => {
    const { deps, getUserMedia, createRecorder } = fakeDeps();
    const capture = new MicCapture(deps);
    await capture.start();
    await expect(capture.start()).resolves.toBe(true);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(createRecorder).toHaveBeenCalledTimes(1);
  });

  it("denied permission resolves false with error state and a human-readable problem", async () => {
    const denied = Object.assign(new Error("denied"), { name: "NotAllowedError" });
    const { deps, createRecorder } = fakeDeps({
      getUserMedia: async () => { throw denied; },
    });
    const capture = new MicCapture(deps);
    await expect(capture.start()).resolves.toBe(false);
    const snap = capture.snapshot();
    expect(snap.state).toBe("error");
    expect(snap.problem?.message).toBeTruthy();
    expect(snap.problem?.message.length).toBeGreaterThan(0);
    expect(createRecorder).not.toHaveBeenCalled();
  });

  it("start after an error is usable again", async () => {
    let shouldFail = true;
    const { deps, getUserMedia } = fakeDeps({
      getUserMedia: async () => {
        if (shouldFail) {
          shouldFail = false;
          throw Object.assign(new Error("denied"), { name: "NotAllowedError" });
        }
        return fakeStream();
      },
    });
    const capture = new MicCapture(deps);
    await expect(capture.start()).resolves.toBe(false);
    expect(capture.snapshot().state).toBe("error");
    await expect(capture.start()).resolves.toBe(true);
    expect(capture.snapshot().state).toBe("recording");
    expect(getUserMedia).toHaveBeenCalledTimes(2);
  });
});

describe("mimeType negotiation", () => {
  it("prefers audio/mp4 when supported", async () => {
    const { deps, createRecorder } = fakeDeps({ supportedTypes: ["audio/mp4", "audio/webm"] });
    const capture = new MicCapture(deps);
    await capture.start();
    expect(createRecorder).toHaveBeenCalledWith(expect.anything(), { mimeType: "audio/mp4" });
  });

  it("falls back to the next supported type when audio/mp4 is not supported", async () => {
    const { deps, createRecorder } = fakeDeps({ supportedTypes: ["audio/webm"] });
    const capture = new MicCapture(deps);
    await capture.start();
    expect(createRecorder).toHaveBeenCalledWith(expect.anything(), { mimeType: "audio/webm" });
  });

  it("omits mimeType when nothing is supported, letting the recorder choose", async () => {
    const { deps, createRecorder } = fakeDeps({ supportedTypes: [] });
    const capture = new MicCapture(deps);
    await expect(capture.start()).resolves.toBe(true);
    expect(createRecorder).toHaveBeenCalledWith(expect.anything(), {});
  });

  it("exposes the negotiated mimeType in the snapshot", async () => {
    const { deps } = fakeDeps({ supportedTypes: ["audio/mp4"], recorderMimeType: "audio/mp4" });
    const capture = new MicCapture(deps);
    await capture.start();
    expect(capture.snapshot().mimeType).toBe("audio/mp4");
  });
});

describe("stop", () => {
  it("before start is a safe no-op resolving undefined", async () => {
    const { deps } = fakeDeps();
    const capture = new MicCapture(deps);
    await expect(capture.stop()).resolves.toBeUndefined();
    expect(capture.snapshot().state).toBe("idle");
  });

  it("returns the take with blob, mimeType and durationSeconds", async () => {
    const { deps, recorder } = fakeDeps({ recorderMimeType: "audio/webm" });
    const capture = new MicCapture(deps);
    await capture.start();
    recorder.emitData(new Blob(["audio-data"], { type: "audio/webm" }));
    const take = await capture.stop();
    expect(take).toBeDefined();
    expect(take!.blob.size).toBeGreaterThan(0);
    expect(take!.mimeType).toBe("audio/webm");
    expect(typeof take!.durationSeconds).toBe("number");
    expect(capture.snapshot().state).toBe("stopped");
    expect(capture.snapshot().take).toEqual(take);
  });

  it("double-stop is a safe no-op", async () => {
    const { deps, recorder } = fakeDeps();
    const capture = new MicCapture(deps);
    await capture.start();
    recorder.emitData(new Blob(["x"]));
    await capture.stop();
    await expect(capture.stop()).resolves.toBeUndefined();
  });

  it("empty capture resolves undefined, sets error state with a problem, and retry still works", async () => {
    const { deps } = fakeDeps();
    const capture = new MicCapture(deps);
    await capture.start();
    // No data emitted: empty capture.
    await expect(capture.stop()).resolves.toBeUndefined();
    const snap = capture.snapshot();
    expect(snap.state).toBe("error");
    expect(snap.problem?.message).toBeTruthy();
    expect(snap.take).toBeUndefined();
    // Retry is still usable.
    await expect(capture.retry()).resolves.toBe(true);
    expect(capture.snapshot().state).toBe("recording");
  });

  it("releases all stream tracks on stop", async () => {
    const { deps, stream, recorder } = fakeDeps();
    const capture = new MicCapture(deps);
    await capture.start();
    recorder.emitData(new Blob(["x"]));
    await capture.stop();
    for (const track of stream.tracks) {
      expect(track.stopped).toBe(true);
    }
  });
});

describe("discard", () => {
  it("before start is a safe no-op", async () => {
    const { deps } = fakeDeps();
    const capture = new MicCapture(deps);
    await expect(capture.discard()).resolves.toBeUndefined();
    expect(capture.snapshot().state).toBe("idle");
  });

  it("while recording stops the capture and returns to idle", async () => {
    const { deps, stream, recorder } = fakeDeps();
    const capture = new MicCapture(deps);
    await capture.start();
    recorder.emitData(new Blob(["x"]));
    await capture.discard();
    expect(capture.snapshot().state).toBe("idle");
    expect(capture.snapshot().take).toBeUndefined();
    for (const track of stream.tracks) {
      expect(track.stopped).toBe(true);
    }
  });

  it("after a stopped take clears the take and returns to idle", async () => {
    const { deps, recorder } = fakeDeps();
    const capture = new MicCapture(deps);
    await capture.start();
    recorder.emitData(new Blob(["x"]));
    await capture.stop();
    expect(capture.snapshot().state).toBe("stopped");
    await capture.discard();
    expect(capture.snapshot().state).toBe("idle");
    expect(capture.snapshot().take).toBeUndefined();
  });
});

describe("retry", () => {
  it("discards and starts a fresh capture", async () => {
    const { deps, getUserMedia, createRecorder } = fakeDeps();
    const capture = new MicCapture(deps);
    await capture.start();
    await expect(capture.retry()).resolves.toBe(true);
    expect(capture.snapshot().state).toBe("recording");
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(createRecorder).toHaveBeenCalledTimes(2);
  });
});

describe("level meter", () => {
  it("reflects onLevel peaks in snapshot().level when createLevelMeter is provided", async () => {
    const { deps, levelCallbacks } = fakeDeps({ withLevelMeter: true });
    const capture = new MicCapture(deps);
    await capture.start();
    expect(levelCallbacks.length).toBe(1);
    levelCallbacks[0]!(0.7);
    expect(capture.snapshot().level).toBeCloseTo(0.7);
    levelCallbacks[0]!(0.3);
    expect(capture.snapshot().level).toBeCloseTo(0.3);
  });

  it("clamps level to 0-1", async () => {
    const { deps, levelCallbacks } = fakeDeps({ withLevelMeter: true });
    const capture = new MicCapture(deps);
    await capture.start();
    levelCallbacks[0]!(1.5);
    expect(capture.snapshot().level).toBe(1);
    levelCallbacks[0]!(-0.5);
    expect(capture.snapshot().level).toBe(0);
  });

  it("works without a level meter (level stays 0)", async () => {
    const { deps } = fakeDeps({ withLevelMeter: false });
    const capture = new MicCapture(deps);
    await capture.start();
    expect(capture.snapshot().level).toBe(0);
  });

  it("closes the meter on stop", async () => {
    const { deps, recorder, meter } = fakeDeps({ withLevelMeter: true });
    const capture = new MicCapture(deps);
    await capture.start();
    recorder.emitData(new Blob(["x"]));
    await capture.stop();
    expect(meter!.closed).toBe(true);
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
    const take = await capture.stop();
    expect(take!.durationSeconds).toBeCloseTo(2.5);
  });

  it("reports 0 elapsed before recording starts", () => {
    const { deps } = fakeDeps();
    const capture = new MicCapture(deps);
    expect(capture.snapshot().elapsedSeconds).toBe(0);
  });
});

describe("device loss", () => {
  it("transitions to error when a track ends during recording", async () => {
    const { deps, stream } = fakeDeps();
    const capture = new MicCapture(deps);
    await capture.start();
    expect(capture.snapshot().state).toBe("recording");
    stream.tracks[0]!.end();
    const snap = capture.snapshot();
    expect(snap.state).toBe("error");
    expect(snap.problem?.message).toBeTruthy();
  });
});

describe("recorder error", () => {
  it("transitions to error when the recorder fires onerror", async () => {
    const { deps, recorder } = fakeDeps();
    const capture = new MicCapture(deps);
    await capture.start();
    recorder.emitError(new Error("encoder blew up"));
    const snap = capture.snapshot();
    expect(snap.state).toBe("error");
    expect(snap.problem?.message).toContain("encoder blew up");
  });
});

describe("subscribe", () => {
  it("notifies listeners on state changes and returns an unsubscribe function", async () => {
    const { deps, recorder } = fakeDeps();
    const capture = new MicCapture(deps);
    const snapshots: string[] = [];
    const unsubscribe = capture.subscribe((s) => snapshots.push(s.state));
    await capture.start();
    recorder.emitData(new Blob(["x"]));
    await capture.stop();
    expect(snapshots).toContain("requesting");
    expect(snapshots).toContain("recording");
    expect(snapshots).toContain("stopping");
    expect(snapshots).toContain("stopped");
    unsubscribe();
    const count = snapshots.length;
    await capture.discard();
    expect(snapshots.length).toBe(count); // no more notifications after unsubscribe
  });
});

describe("dispose", () => {
  it("is idempotent", async () => {
    const { deps } = fakeDeps();
    const capture = new MicCapture(deps);
    await capture.start();
    capture.dispose();
    capture.dispose();
    capture.dispose();
  });

  it("stops the active recorder and every track of the held stream", async () => {
    const { deps, stream, recorder } = fakeDeps();
    const capture = new MicCapture(deps);
    await capture.start();
    capture.dispose();
    expect(recorder.stopped).toBe(true);
    for (const track of stream.tracks) {
      expect(track.stopped).toBe(true);
    }
  });

  it("start after dispose resolves false", async () => {
    const { deps } = fakeDeps();
    const capture = new MicCapture(deps);
    capture.dispose();
    await expect(capture.start()).resolves.toBe(false);
  });
});
