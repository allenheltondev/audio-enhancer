import { describe, expect, it } from "vitest";
import { MicCapture, type CaptureRecorder, type CaptureStream, type CaptureTrack, type MicCaptureDeps, type MicCaptureSnapshot } from "./micCapture";

// --- Fakes --------------------------------------------------------------------------------

class FakeTrack implements CaptureTrack {
  stopped = false;
  private listeners = new Set<() => void>();
  stop(): void { this.stopped = true; }
  addEventListener(_type: "ended", listener: () => void): void { this.listeners.add(listener); }
  removeEventListener(_type: "ended", listener: () => void): void { this.listeners.delete(listener); }
  /** Simulates the device being unplugged. */
  end(): void { for (const listener of this.listeners) listener(); }
}

class FakeStream implements CaptureStream {
  readonly tracks: FakeTrack[];
  constructor(trackCount = 1) {
    this.tracks = Array.from({ length: trackCount }, () => new FakeTrack());
  }
  getTracks(): CaptureTrack[] { return this.tracks; }
  getAudioTracks(): CaptureTrack[] { return this.tracks; }
}

class FakeRecorder implements CaptureRecorder {
  readonly mimeType: string;
  state = "inactive";
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: ((e: { error?: unknown }) => void) | null = null;
  /** Chunks the fake emits on stop(), in order. */
  pending: Blob[] = [];
  startTimeslice: number | undefined;

  constructor(mimeType: string) {
    this.mimeType = mimeType;
  }
  start(timesliceMs?: number): void {
    this.state = "recording";
    this.startTimeslice = timesliceMs;
  }
  stop(): void {
    this.state = "inactive";
    for (const chunk of this.pending) this.ondataavailable?.({ data: chunk });
    this.onstop?.();
  }
  /** Simulates a chunk arriving mid-recording (timeslice). */
  emit(data: Blob): void {
    this.ondataavailable?.({ data });
  }
  fail(error: unknown): void {
    this.onerror?.({ error });
  }
}

interface FakeDepsOptions {
  /** Reject getUserMedia with this error (denied permission, no device, ...). */
  gumError?: unknown;
  /** MIME types isTypeSupported reports as supported. */
  supportedTypes?: string[];
  /** MIME type the created recorder reports. */
  recorderMimeType?: string;
  /** Provide a level meter. */
  withMeter?: boolean;
  /** Provide a controllable clock. */
  withClock?: boolean;
  /** Chunks the recorder emits when stopped. */
  chunksOnStop?: Blob[];
}

function makeDeps(options: FakeDepsOptions = {}) {
  const {
    gumError,
    supportedTypes = ["audio/webm;codecs=opus"],
    recorderMimeType = "audio/webm;codecs=opus",
    withMeter = false,
    withClock = false,
    chunksOnStop = [],
  } = options;

  const calls = {
    getUserMedia: 0,
    createRecorder: 0,
    lastConstraints: undefined as MediaStreamConstraints | undefined,
    lastRecorderOptions: undefined as { mimeType?: string } | undefined,
  };
  const streams: FakeStream[] = [];
  const recorders: FakeRecorder[] = [];
  const meters: { closed: boolean; onLevel: (peak: number) => void }[] = [];
  let clock = 0;

  const deps: MicCaptureDeps = {
    getUserMedia: (constraints) => {
      calls.getUserMedia++;
      calls.lastConstraints = constraints;
      if (gumError) return Promise.reject(gumError);
      const stream = new FakeStream();
      streams.push(stream);
      return Promise.resolve(stream);
    },
    createRecorder: (_stream, opts) => {
      calls.createRecorder++;
      calls.lastRecorderOptions = opts;
      const recorder = new FakeRecorder(recorderMimeType);
      recorder.pending = [...chunksOnStop];
      recorders.push(recorder);
      return recorder;
    },
    isTypeSupported: (mimeType) => supportedTypes.includes(mimeType),
    ...(withMeter ? {
      createLevelMeter: (_stream: unknown, onLevel: (peak: number) => void) => {
        const meter = { closed: false, onLevel };
        meters.push(meter);
        return { close: () => { meter.closed = true; } };
      },
    } : {}),
    ...(withClock ? { now: () => clock } : {}),
  };

  return {
    deps,
    calls,
    streams,
    recorders,
    meters,
    advanceClock: (ms: number) => { clock += ms; },
    setClock: (ms: number) => { clock = ms; },
  };
}

/** Collects every snapshot the capture emits. */
function record(capture: MicCapture) {
  const snapshots: MicCaptureSnapshot[] = [];
  const unsubscribe = capture.subscribe((s) => snapshots.push(s));
  return { snapshots, unsubscribe };
}

const denied = () => new DOMException("Permission denied", "NotAllowedError");

// --- Tests --------------------------------------------------------------------------------

describe("microphone is only requested on explicit start", () => {
  it("does not call getUserMedia on construction, snapshot or subscribe", () => {
    const { deps, calls } = makeDeps();
    const capture = new MicCapture(deps);
    capture.snapshot();
    const unsubscribe = capture.subscribe(() => {});
    unsubscribe();
    expect(calls.getUserMedia).toBe(0);
    expect(calls.createRecorder).toBe(0);
  });

  it("starts idle with no problem, take or level", () => {
    const { deps } = makeDeps();
    const capture = new MicCapture(deps);
    expect(capture.snapshot()).toEqual({ state: "idle", elapsedSeconds: 0, level: 0 });
  });

  it("requests audio but not video", async () => {
    const { deps, calls } = makeDeps();
    const capture = new MicCapture(deps);
    await capture.start();
    expect(calls.lastConstraints).toEqual({ audio: true, video: false });
  });
});

describe("denied permission", () => {
  it("resolves false with an error state and a human-readable problem, no recorder", async () => {
    const { deps, calls } = makeDeps({ gumError: denied() });
    const capture = new MicCapture(deps);
    const result = await capture.start();
    expect(result).toBe(false);
    expect(calls.createRecorder).toBe(0);
    const snapshot = capture.snapshot();
    expect(snapshot.state).toBe("error");
    expect(snapshot.problem?.message).toMatch(/denied/i);
    expect(snapshot.take).toBeUndefined();
  });

  it("explains a missing device", async () => {
    const { deps } = makeDeps({ gumError: new DOMException("", "NotFoundError") });
    const capture = new MicCapture(deps);
    await capture.start();
    expect(capture.snapshot().problem?.message).toMatch(/no microphone/i);
  });

  it("notifies subscribers of the failure", async () => {
    const { deps } = makeDeps({ gumError: denied() });
    const capture = new MicCapture(deps);
    const { snapshots } = record(capture);
    await capture.start();
    expect(snapshots.map((s) => s.state)).toEqual(["requesting", "error"]);
  });
});

describe("successful capture", () => {
  it("moves through requesting to recording and notifies subscribers", async () => {
    const { deps } = makeDeps();
    const capture = new MicCapture(deps);
    const { snapshots } = record(capture);
    const result = await capture.start();
    expect(result).toBe(true);
    expect(capture.snapshot().state).toBe("recording");
    expect(snapshots.map((s) => s.state)).toEqual(["requesting", "recording"]);
  });

  it("stop() resolves the take and releases the stream", async () => {
    const { deps, streams, meters } = makeDeps({
      withMeter: true,
      chunksOnStop: [new Blob(["audio-bytes"], { type: "audio/webm" })],
    });
    const capture = new MicCapture(deps);
    await capture.start();
    const take = await capture.stop();
    expect(take).toBeDefined();
    expect(take!.blob.size).toBeGreaterThan(0);
    expect(take!.mimeType).toBe("audio/webm;codecs=opus");
    expect(capture.snapshot().state).toBe("stopped");
    expect(capture.snapshot().take).toEqual(take);
    // Every track of the held stream is stopped and the meter closed.
    expect(streams[0]!.tracks.every((t) => t.stopped)).toBe(true);
    expect(meters[0]!.closed).toBe(true);
  });

  it("collects chunks emitted during recording as well as on stop", async () => {
    const { deps, recorders } = makeDeps({ chunksOnStop: [new Blob(["tail"])] });
    const capture = new MicCapture(deps);
    await capture.start();
    recorders[0]!.emit(new Blob(["head"]));
    const take = await capture.stop();
    expect(take!.blob.size).toBe(4 + 4);
  });

  it("reports the negotiated MIME type in the snapshot", async () => {
    const { deps } = makeDeps({ supportedTypes: ["audio/ogg;codecs=opus"], recorderMimeType: "audio/ogg;codecs=opus" });
    const capture = new MicCapture(deps);
    await capture.start();
    expect(capture.snapshot().mimeType).toBe("audio/ogg;codecs=opus");
  });
});

describe("MIME negotiation", () => {
  it("passes the first supported candidate to the recorder", async () => {
    const { deps, calls } = makeDeps({ supportedTypes: ["audio/webm", "audio/mp4"] });
    const capture = new MicCapture(deps);
    await capture.start();
    expect(calls.lastRecorderOptions).toEqual({ mimeType: "audio/webm" });
  });

  it("tries audio/mp4 before giving up", async () => {
    const { deps, calls } = makeDeps({ supportedTypes: ["audio/mp4"], recorderMimeType: "audio/mp4" });
    const capture = new MicCapture(deps);
    await capture.start();
    expect(calls.lastRecorderOptions).toEqual({ mimeType: "audio/mp4" });
  });

  it("falls back to the recorder default when nothing is supported, rather than failing", async () => {
    const { deps, calls } = makeDeps({ supportedTypes: [], recorderMimeType: "audio/webm" });
    const capture = new MicCapture(deps);
    const result = await capture.start();
    expect(result).toBe(true);
    expect(calls.lastRecorderOptions).toEqual({});
    expect(calls.lastRecorderOptions?.mimeType).toBeUndefined();
  });
});

describe("level meter and elapsed time", () => {
  it("reflects level meter peaks in the snapshot, clamped to 0-1", async () => {
    const { deps, meters } = makeDeps({ withMeter: true });
    const capture = new MicCapture(deps);
    await capture.start();
    meters[0]!.onLevel(0.5);
    expect(capture.snapshot().level).toBe(0.5);
    meters[0]!.onLevel(1.7);
    expect(capture.snapshot().level).toBe(1);
    meters[0]!.onLevel(-0.2);
    expect(capture.snapshot().level).toBe(0);
  });

  it("measures elapsed seconds from the injected clock", async () => {
    const { deps, advanceClock } = makeDeps({ withClock: true, chunksOnStop: [new Blob(["x"])] });
    const capture = new MicCapture(deps);
    await capture.start();
    advanceClock(1500);
    const take = await capture.stop();
    expect(take!.durationSeconds).toBeCloseTo(1.5);
    expect(capture.snapshot().elapsedSeconds).toBeCloseTo(1.5);
  });
});

describe("empty capture", () => {
  it("stop() resolves undefined with an error state, and retry still works", async () => {
    const { deps, calls } = makeDeps({ chunksOnStop: [] });
    const capture = new MicCapture(deps);
    await capture.start();
    const take = await capture.stop();
    expect(take).toBeUndefined();
    const snapshot = capture.snapshot();
    expect(snapshot.state).toBe("error");
    expect(snapshot.problem?.message).toMatch(/nothing was recorded/i);
    expect(snapshot.take).toBeUndefined();
    // The stream was still released.
    // Retry after an empty capture starts a fresh request.
    const retryResult = await capture.retry();
    expect(retryResult).toBe(true);
    expect(calls.getUserMedia).toBe(2);
    expect(capture.snapshot().state).toBe("recording");
  });

  it("treats zero-size chunks as empty", async () => {
    const { deps } = makeDeps({ chunksOnStop: [new Blob([])] });
    const capture = new MicCapture(deps);
    await capture.start();
    const take = await capture.stop();
    expect(take).toBeUndefined();
    expect(capture.snapshot().state).toBe("error");
  });
});

describe("device loss", () => {
  it("ends in an error state when a track ends mid-recording", async () => {
    const { deps, streams } = makeDeps();
    const capture = new MicCapture(deps);
    await capture.start();
    streams[0]!.tracks[0]!.end();
    const snapshot = capture.snapshot();
    expect(snapshot.state).toBe("error");
    expect(snapshot.problem?.message).toMatch(/disconnected/i);
  });

  it("ignores a track ending after the take already stopped", async () => {
    const { deps, streams } = makeDeps({ chunksOnStop: [new Blob(["x"])] });
    const capture = new MicCapture(deps);
    await capture.start();
    await capture.stop();
    streams[0]!.tracks[0]!.end();
    expect(capture.snapshot().state).toBe("stopped");
  });
});

describe("repeated and concurrent starts", () => {
  it("opens one stream for concurrent start() calls while requesting", async () => {
    const { deps, calls } = makeDeps();
    const capture = new MicCapture(deps);
    const [a, b, c] = await Promise.all([capture.start(), capture.start(), capture.start()]);
    expect([a, b, c]).toEqual([true, true, true]);
    expect(calls.getUserMedia).toBe(1);
    expect(calls.createRecorder).toBe(1);
  });

  it("is a no-op while already recording", async () => {
    const { deps, calls } = makeDeps();
    const capture = new MicCapture(deps);
    await capture.start();
    const again = await capture.start();
    expect(again).toBe(true);
    expect(calls.getUserMedia).toBe(1);
    expect(capture.snapshot().state).toBe("recording");
  });

  it("starts a fresh stream after a completed take", async () => {
    const { deps, calls } = makeDeps({ chunksOnStop: [new Blob(["x"])] });
    const capture = new MicCapture(deps);
    await capture.start();
    await capture.stop();
    await capture.start();
    expect(calls.getUserMedia).toBe(2);
    expect(capture.snapshot().state).toBe("recording");
    expect(capture.snapshot().take).toBeUndefined();
  });
});

describe("safe no-ops", () => {
  it("stop() before start resolves undefined and changes nothing", async () => {
    const { deps, calls } = makeDeps();
    const capture = new MicCapture(deps);
    const take = await capture.stop();
    expect(take).toBeUndefined();
    expect(capture.snapshot().state).toBe("idle");
    expect(calls.getUserMedia).toBe(0);
  });

  it("discard() before start is a no-op", async () => {
    const { deps, calls } = makeDeps();
    const capture = new MicCapture(deps);
    await capture.discard();
    expect(capture.snapshot().state).toBe("idle");
    expect(calls.getUserMedia).toBe(0);
  });

  it("double-stop is safe and returns the same take", async () => {
    const { deps } = makeDeps({ chunksOnStop: [new Blob(["x"])] });
    const capture = new MicCapture(deps);
    await capture.start();
    const first = await capture.stop();
    const second = await capture.stop();
    expect(second).toEqual(first);
    expect(capture.snapshot().state).toBe("stopped");
  });

  it("discard() after a take clears it and returns to idle", async () => {
    const { deps } = makeDeps({ chunksOnStop: [new Blob(["x"])] });
    const capture = new MicCapture(deps);
    await capture.start();
    await capture.stop();
    await capture.discard();
    expect(capture.snapshot().state).toBe("idle");
    expect(capture.snapshot().take).toBeUndefined();
  });

  it("discard() while recording stops the recorder and releases the stream", async () => {
    const { deps, streams, recorders } = makeDeps();
    const capture = new MicCapture(deps);
    await capture.start();
    await capture.discard();
    expect(recorders[0]!.state).toBe("inactive");
    expect(streams[0]!.tracks.every((t) => t.stopped)).toBe(true);
    expect(capture.snapshot().state).toBe("idle");
  });
});

describe("recorder failure", () => {
  it("an onerror during recording moves to an error state", async () => {
    const { deps, recorders, streams } = makeDeps();
    const capture = new MicCapture(deps);
    await capture.start();
    recorders[0]!.fail(new Error("encoder exploded"));
    expect(capture.snapshot().state).toBe("error");
    expect(capture.snapshot().problem?.message).toBeTruthy();
    expect(streams[0]!.tracks.every((t) => t.stopped)).toBe(true);
  });
});

describe("retry", () => {
  it("re-requests the microphone after a denial", async () => {
    let shouldDeny = true;
    const { deps, calls } = makeDeps();
    const original = deps.getUserMedia;
    deps.getUserMedia = (constraints) => {
      calls.getUserMedia++;
      calls.lastConstraints = constraints;
      if (shouldDeny) return Promise.reject(denied());
      const stream = new FakeStream();
      return Promise.resolve(stream);
    };
    const capture = new MicCapture(deps);
    expect(await capture.start()).toBe(false);
    expect(capture.snapshot().state).toBe("error");
    shouldDeny = false;
    expect(await capture.retry()).toBe(true);
    expect(calls.getUserMedia).toBe(2);
    expect(capture.snapshot().state).toBe("recording");
    expect(capture.snapshot().problem).toBeUndefined();
  });
});

describe("dispose", () => {
  it("is idempotent and stops the recorder and every track", async () => {
    const { deps, streams, recorders, meters } = makeDeps({ withMeter: true });
    const capture = new MicCapture(deps);
    await capture.start();
    capture.dispose();
    capture.dispose();
    expect(recorders[0]!.state).toBe("inactive");
    expect(streams[0]!.tracks.every((t) => t.stopped)).toBe(true);
    expect(meters[0]!.closed).toBe(true);
  });

  it("stops a stream that arrives after dispose", async () => {
    const { deps, streams } = makeDeps();
    const capture = new MicCapture(deps);
    const pending = capture.start();
    capture.dispose();
    await pending;
    expect(streams[0]!.tracks.every((t) => t.stopped)).toBe(true);
  });

  it("start() after dispose resolves false without requesting the mic", async () => {
    const { deps, calls } = makeDeps();
    const capture = new MicCapture(deps);
    capture.dispose();
    expect(await capture.start()).toBe(false);
    expect(calls.getUserMedia).toBe(0);
  });
});

describe("subscribe", () => {
  it("returns an unsubscribe function that stops notifications", async () => {
    const { deps } = makeDeps();
    const capture = new MicCapture(deps);
    const { snapshots, unsubscribe } = record(capture);
    unsubscribe();
    await capture.start();
    expect(snapshots).toEqual([]);
  });
});
