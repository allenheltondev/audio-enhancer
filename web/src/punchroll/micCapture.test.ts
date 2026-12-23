import { describe, expect, it } from "vitest";
import { MicCapture } from "./micCapture";
import type { CaptureRecorder, CaptureStream, MicCaptureDeps, Track } from "./micCapture";

class FakeTrack implements Track {
  stopped = false;
  private readonly listeners = new Set<() => void>();

  stop(): void {
    this.stopped = true;
  }
  addEventListener(_type: "ended", listener: () => void): void {
    this.listeners.add(listener);
  }
  removeEventListener(_type: "ended", listener: () => void): void {
    this.listeners.delete(listener);
  }
  /** Simulates the device being unplugged. */
  end(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

class FakeStream implements CaptureStream {
  constructor(readonly tracks: FakeTrack[]) {}
  getTracks(): Track[] {
    return this.tracks;
  }
  getAudioTracks(): Track[] {
    return this.tracks;
  }
}

class FakeRecorder implements CaptureRecorder {
  readonly mimeType: string;
  state = "inactive";
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: ((e: { error?: unknown }) => void) | null = null;
  starts = 0;
  stops = 0;
  private readonly chunks: Blob[];

  constructor(mimeType: string, chunks: Blob[] = []) {
    this.mimeType = mimeType;
    this.chunks = chunks;
  }

  start(): void {
    this.starts += 1;
    this.state = "recording";
  }
  stop(): void {
    this.stops += 1;
    this.state = "inactive";
    // Like the real recorder: the last chunk, then the stop event, asynchronously.
    queueMicrotask(() => {
      for (const data of this.chunks) this.ondataavailable?.({ data });
      this.onstop?.();
    });
  }
  fail(error: unknown): void {
    this.onerror?.({ error });
  }
}

/** A fake microphone and recorder, with everything the controller did left out where tests can see it. */
function fakeDevice(options: {
  supported?: (mimeType: string) => boolean;
  chunks?: Blob[];
  denyWith?: unknown;
  withMeter?: boolean;
  startAt?: number;
} = {}) {
  const streams: FakeStream[] = [];
  const recorders: FakeRecorder[] = [];
  const gumCalls: MediaStreamConstraints[] = [];
  const recorderOptions: Array<{ mimeType?: string }> = [];
  const levelListeners: Array<(peak: number) => void> = [];
  let metersClosed = 0;
  let now = options.startAt ?? 0;
  let denied: unknown = options.denyWith;
  let chunks = options.chunks ?? [new Blob(["audio"], { type: "audio/webm" })];

  const deps: MicCaptureDeps = {
    getUserMedia: (constraints) => {
      gumCalls.push(constraints);
      if (denied) return Promise.reject(denied);
      const stream = new FakeStream([new FakeTrack()]);
      streams.push(stream);
      return Promise.resolve(stream);
    },
    createRecorder: (_stream, opts) => {
      recorderOptions.push(opts);
      const recorder = new FakeRecorder(opts.mimeType ?? "audio/webm", chunks);
      recorders.push(recorder);
      return recorder;
    },
    isTypeSupported: (mimeType) => (options.supported ? options.supported(mimeType) : true),
    ...(options.withMeter
      ? {
          createLevelMeter: (_stream: unknown, onLevel: (peak: number) => void) => {
            levelListeners.push(onLevel);
            return {
              close: () => {
                metersClosed += 1;
              },
            };
          },
        }
      : {}),
    now: () => now,
  };

  return {
    deps,
    streams,
    recorders,
    gumCalls,
    recorderOptions,
    levelListeners,
    get metersClosed() {
      return metersClosed;
    },
    setNow: (ms: number) => {
      now = ms;
    },
    setChunks: (next: Blob[]) => {
      chunks = next;
    },
    deny: (error: unknown) => {
      denied = error;
    },
    allow: () => {
      denied = undefined;
    },
  };
}

describe("microphone access", () => {
  it("is not requested by construction, snapshot or subscribe", () => {
    const device = fakeDevice();
    const mic = new MicCapture(device.deps);
    expect(mic.snapshot().state).toBe("idle");
    const unsubscribe = mic.subscribe(() => {});
    mic.snapshot();
    expect(device.gumCalls).toHaveLength(0);
    expect(device.recorders).toHaveLength(0);
    unsubscribe();
  });

  it("is requested only by start, audio only, never video", async () => {
    const device = fakeDevice();
    const mic = new MicCapture(device.deps);
    expect(await mic.start()).toBe(true);
    expect(device.gumCalls).toHaveLength(1);
    expect(device.gumCalls[0]).toEqual({ audio: true, video: false });
  });

  it("resolves false with a human-readable problem when permission is denied, and creates no recorder", async () => {
    const device = fakeDevice({ denyWith: new DOMException("denied", "NotAllowedError") });
    const mic = new MicCapture(device.deps);
    expect(await mic.start()).toBe(false);
    const snapshot = mic.snapshot();
    expect(snapshot.state).toBe("error");
    expect(snapshot.problem?.message).toMatch(/denied/i);
    expect(snapshot.take).toBeUndefined();
    expect(device.recorders).toHaveLength(0);
  });

  it("explains a missing microphone", async () => {
    const device = fakeDevice({ denyWith: new DOMException("gone", "NotFoundError") });
    const mic = new MicCapture(device.deps);
    expect(await mic.start()).toBe(false);
    expect(mic.snapshot().problem?.message).toMatch(/no microphone/i);
  });

  it("retries successfully once permission is allowed", async () => {
    const device = fakeDevice({ denyWith: new DOMException("denied", "NotAllowedError") });
    const mic = new MicCapture(device.deps);
    expect(await mic.start()).toBe(false);
    device.allow();
    expect(await mic.retry()).toBe(true);
    expect(mic.snapshot().state).toBe("recording");
    expect(device.gumCalls).toHaveLength(2);
  });
});

describe("format negotiation", () => {
  it("passes the first supported mimeType to the recorder", async () => {
    const device = fakeDevice();
    const mic = new MicCapture(device.deps);
    await mic.start();
    expect(device.recorderOptions[0]).toEqual({ mimeType: "audio/webm;codecs=opus" });
    expect(mic.snapshot().mimeType).toBe("audio/webm;codecs=opus");
  });

  it("tries audio/mp4 before giving up", async () => {
    const device = fakeDevice({ supported: (mimeType) => mimeType === "audio/mp4" });
    const mic = new MicCapture(device.deps);
    expect(await mic.start()).toBe(true);
    expect(device.recorderOptions[0]).toEqual({ mimeType: "audio/mp4" });
    expect(mic.snapshot().mimeType).toBe("audio/mp4");
  });

  it("falls back to the recorder's default when no candidate is supported", async () => {
    const device = fakeDevice({ supported: () => false });
    const mic = new MicCapture(device.deps);
    expect(await mic.start()).toBe(true);
    expect(device.recorderOptions[0]).toEqual({});
    expect(device.recorderOptions[0]?.mimeType).toBeUndefined();
    // The recorder's own default is reported, and the take still works.
    expect(mic.snapshot().mimeType).toBe("audio/webm");
    const take = await mic.stop();
    expect(take?.blob.size).toBeGreaterThan(0);
  });
});

describe("recording a take", () => {
  it("reports each state to subscribers", async () => {
    const device = fakeDevice();
    const mic = new MicCapture(device.deps);
    const states: string[] = [];
    mic.subscribe((s) => states.push(s.state));
    await mic.start();
    await mic.stop();
    expect(states).toEqual(["requesting", "recording", "stopping", "stopped"]);
  });

  it("stops notifying after unsubscribe", async () => {
    const device = fakeDevice();
    const mic = new MicCapture(device.deps);
    const states: string[] = [];
    const unsubscribe = mic.subscribe((s) => states.push(s.state));
    await mic.start();
    unsubscribe();
    await mic.stop();
    expect(states).toEqual(["requesting", "recording"]);
  });

  it("returns the take with its blob, mimeType and duration from the injected clock", async () => {
    const device = fakeDevice({ startAt: 1000 });
    const mic = new MicCapture(device.deps);
    await mic.start();
    device.setNow(2500);
    expect(mic.snapshot().elapsedSeconds).toBe(1.5);
    device.setNow(4000);
    const take = await mic.stop();
    expect(take?.durationSeconds).toBe(3);
    expect(take?.mimeType).toBe("audio/webm;codecs=opus");
    expect(take?.blob.size).toBeGreaterThan(0);
    const snapshot = mic.snapshot();
    expect(snapshot.state).toBe("stopped");
    expect(snapshot.take).toBe(take);
    expect(snapshot.elapsedSeconds).toBe(3);
  });

  it("reflects level meter peaks in the snapshot, clamped to 0-1", async () => {
    const device = fakeDevice({ withMeter: true });
    const mic = new MicCapture(device.deps);
    await mic.start();
    expect(device.levelListeners).toHaveLength(1);
    device.levelListeners[0]!(0.7);
    expect(mic.snapshot().level).toBeCloseTo(0.7);
    device.levelListeners[0]!(1.4);
    expect(mic.snapshot().level).toBe(1);
    device.levelListeners[0]!(-0.5);
    expect(mic.snapshot().level).toBe(0);
    await mic.stop();
    expect(device.metersClosed).toBe(1);
    expect(mic.snapshot().level).toBe(0);
  });

  it("releases the stream's tracks once the take is finished", async () => {
    const device = fakeDevice();
    const mic = new MicCapture(device.deps);
    await mic.start();
    await mic.stop();
    expect(device.streams[0]?.tracks.every((track) => track.stopped)).toBe(true);
  });
});

describe("repeated and concurrent starts", () => {
  it("opens one stream and one recorder for concurrent starts", async () => {
    const device = fakeDevice();
    const mic = new MicCapture(device.deps);
    const results = await Promise.all([mic.start(), mic.start(), mic.start()]);
    expect(results).toEqual([true, true, true]);
    expect(device.gumCalls).toHaveLength(1);
    expect(device.recorders).toHaveLength(1);
    expect(device.recorders[0]?.starts).toBe(1);
  });

  it("treats start while recording as a no-op", async () => {
    const device = fakeDevice();
    const mic = new MicCapture(device.deps);
    await mic.start();
    expect(await mic.start()).toBe(true);
    expect(device.gumCalls).toHaveLength(1);
    expect(device.recorders).toHaveLength(1);
  });

  it("records repeated takes with a fake device", async () => {
    const device = fakeDevice();
    const mic = new MicCapture(device.deps);
    await mic.start();
    const first = await mic.stop();
    expect(first?.blob.size).toBeGreaterThan(0);
    await mic.start();
    const second = await mic.stop();
    expect(second?.blob.size).toBeGreaterThan(0);
    expect(device.gumCalls).toHaveLength(2);
    expect(device.recorders).toHaveLength(2);
    expect(device.streams[0]?.tracks.every((track) => track.stopped)).toBe(true);
    expect(device.streams[1]?.tracks.every((track) => track.stopped)).toBe(true);
  });

  it("does not leak the stale stream when a retry supersedes a pending request", async () => {
    const gumResolvers: Array<(stream: CaptureStream) => void> = [];
    const deps: MicCaptureDeps = {
      getUserMedia: () => new Promise((resolve) => { gumResolvers.push(resolve); }),
      createRecorder: () => new FakeRecorder("audio/webm", [new Blob(["audio"])]),
      isTypeSupported: () => true,
    };
    const mic = new MicCapture(deps);
    const first = mic.start();
    const second = mic.retry();
    expect(gumResolvers).toHaveLength(2);

    const staleTrack = new FakeTrack();
    gumResolvers[0]!(new FakeStream([staleTrack]));
    expect(await first).toBe(false);
    expect(staleTrack.stopped).toBe(true);

    const liveTrack = new FakeTrack();
    gumResolvers[1]!(new FakeStream([liveTrack]));
    expect(await second).toBe(true);
    expect(mic.snapshot().state).toBe("recording");
    expect(liveTrack.stopped).toBe(false);
  });
});

describe("refusals and failures", () => {
  it("treats an empty capture as an error, not a throw, and start still works", async () => {
    const device = fakeDevice({ chunks: [] });
    const mic = new MicCapture(device.deps);
    expect(await mic.start()).toBe(true);
    const take = await mic.stop();
    expect(take).toBeUndefined();
    const snapshot = mic.snapshot();
    expect(snapshot.state).toBe("error");
    expect(snapshot.problem?.message).toMatch(/nothing was captured/i);
    expect(snapshot.take).toBeUndefined();

    device.setChunks([new Blob(["audio"], { type: "audio/webm" })]);
    expect(await mic.start()).toBe(true);
    expect(mic.snapshot().state).toBe("recording");
    expect((await mic.stop())?.blob.size).toBeGreaterThan(0);
  });

  it("treats device loss mid-take as an error and releases the stream", async () => {
    const device = fakeDevice();
    const mic = new MicCapture(device.deps);
    await mic.start();
    const track = device.streams[0]!.tracks[0]!;
    track.end();
    const snapshot = mic.snapshot();
    expect(snapshot.state).toBe("error");
    expect(snapshot.problem?.message).toMatch(/disconnected/i);
    expect(track.stopped).toBe(true);
    // Stop afterwards is a safe no-op, and retry works.
    expect(await mic.stop()).toBeUndefined();
    expect(await mic.retry()).toBe(true);
    expect(mic.snapshot().state).toBe("recording");
  });

  it("surfaces a recorder error as an error state", async () => {
    const device = fakeDevice();
    const mic = new MicCapture(device.deps);
    await mic.start();
    device.recorders[0]!.fail(new Error("encoder blew up"));
    const snapshot = mic.snapshot();
    expect(snapshot.state).toBe("error");
    expect(snapshot.problem?.message).toMatch(/encoder blew up/);
  });

  it("settles a pending stop when the recorder fails mid-stop", async () => {
    const device = fakeDevice();
    const mic = new MicCapture(device.deps);
    await mic.start();
    const stopping = mic.stop();
    device.recorders[0]!.fail(new Error("boom"));
    expect(await stopping).toBeUndefined();
    expect(mic.snapshot().state).toBe("error");
  });
});

describe("safe no-ops", () => {
  it("stop and discard before start do nothing", async () => {
    const device = fakeDevice();
    const mic = new MicCapture(device.deps);
    expect(await mic.stop()).toBeUndefined();
    await mic.discard();
    expect(mic.snapshot().state).toBe("idle");
    expect(device.gumCalls).toHaveLength(0);
    expect(device.recorders).toHaveLength(0);
  });

  it("double stop returns the same take without stopping the recorder twice", async () => {
    const device = fakeDevice();
    const mic = new MicCapture(device.deps);
    await mic.start();
    const first = await mic.stop();
    const second = await mic.stop();
    expect(second).toBe(first);
    expect(mic.snapshot().state).toBe("stopped");
    expect(device.recorders[0]?.stops).toBe(1);
  });

  it("concurrent stops share one result", async () => {
    const device = fakeDevice();
    const mic = new MicCapture(device.deps);
    await mic.start();
    const [first, second] = await Promise.all([mic.stop(), mic.stop()]);
    expect(first).toBeDefined();
    expect(second).toBe(first);
    expect(device.recorders[0]?.stops).toBe(1);
  });

  it("discard throws the take away and returns to idle", async () => {
    const device = fakeDevice();
    const mic = new MicCapture(device.deps);
    await mic.start();
    await mic.stop();
    await mic.discard();
    const snapshot = mic.snapshot();
    expect(snapshot.state).toBe("idle");
    expect(snapshot.take).toBeUndefined();
    expect(snapshot.elapsedSeconds).toBe(0);
  });

  it("discard during recording stops the recorder and the tracks", async () => {
    const device = fakeDevice();
    const mic = new MicCapture(device.deps);
    await mic.start();
    await mic.discard();
    expect(mic.snapshot().state).toBe("idle");
    expect(device.recorders[0]?.state).toBe("inactive");
    expect(device.streams[0]?.tracks.every((track) => track.stopped)).toBe(true);
  });

  it("discard cancels a request still in flight", async () => {
    const gumResolvers: Array<(stream: CaptureStream) => void> = [];
    const deps: MicCaptureDeps = {
      getUserMedia: () => new Promise((resolve) => { gumResolvers.push(resolve); }),
      createRecorder: () => new FakeRecorder("audio/webm", [new Blob(["audio"])]),
      isTypeSupported: () => true,
    };
    const mic = new MicCapture(deps);
    const starting = mic.start();
    await mic.discard();
    expect(mic.snapshot().state).toBe("idle");
    const track = new FakeTrack();
    gumResolvers[0]!(new FakeStream([track]));
    expect(await starting).toBe(false);
    expect(track.stopped).toBe(true);
  });
});

describe("dispose", () => {
  it("stops the active recorder and every track, and is idempotent", async () => {
    const device = fakeDevice({ withMeter: true });
    const mic = new MicCapture(device.deps);
    await mic.start();
    const track = device.streams[0]!.tracks[0]!;
    mic.dispose();
    expect(device.recorders[0]?.state).toBe("inactive");
    expect(device.recorders[0]?.stops).toBe(1);
    expect(track.stopped).toBe(true);
    expect(device.metersClosed).toBe(1);

    mic.dispose();
    expect(device.recorders[0]?.stops).toBe(1);

    expect(await mic.start()).toBe(false);
    expect(await mic.retry()).toBe(false);
    expect(device.gumCalls).toHaveLength(1);
  });

  it("stops the stream that arrives after dispose", async () => {
    let resolveGum: ((stream: CaptureStream) => void) | undefined;
    const deps: MicCaptureDeps = {
      getUserMedia: () => new Promise((resolve) => { resolveGum = resolve; }),
      createRecorder: () => new FakeRecorder("audio/webm", [new Blob(["audio"])]),
      isTypeSupported: () => true,
    };
    const mic = new MicCapture(deps);
    const starting = mic.start();
    mic.dispose();
    const track = new FakeTrack();
    resolveGum!(new FakeStream([track]));
    expect(await starting).toBe(false);
    expect(track.stopped).toBe(true);
  });

  it("settles a pending stop", async () => {
    const device = fakeDevice();
    const mic = new MicCapture(device.deps);
    await mic.start();
    const stopping = mic.stop();
    mic.dispose();
    expect(await stopping).toBeUndefined();
  });
});
