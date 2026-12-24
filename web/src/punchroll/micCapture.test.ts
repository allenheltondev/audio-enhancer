import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MicCapture, type CaptureDeps, type CaptureRecorder, type CaptureSnapshot, type CaptureTrack } from "./micCapture";

class FakeTrack implements CaptureTrack {
  stopped = false;
  private listeners = new Set<() => void>();
  stop() { this.stopped = true; }
  addEventListener(_: "ended", listener: () => void) { this.listeners.add(listener); }
  removeEventListener(_: "ended", listener: () => void) { this.listeners.delete(listener); }
  end() { for (const listener of [...this.listeners]) listener(); }
  get listening() { return this.listeners.size; }
}

/** Like MediaRecorder: the last audio and the stop event arrive after stop() returns. */
class FakeRecorder implements CaptureRecorder {
  state = "inactive";
  stops = 0;
  timeslice?: number;
  ondataavailable: CaptureRecorder["ondataavailable"] = null;
  onstop: CaptureRecorder["onstop"] = null;
  onerror: CaptureRecorder["onerror"] = null;
  constructor(readonly mimeType: string, private last: string) {}
  start(timeslice?: number) { this.state = "recording"; this.timeslice = timeslice; }
  stop() {
    this.state = "inactive";
    this.stops++;
    queueMicrotask(() => { this.data(this.last); this.onstop?.(); });
  }
  data(text: string) { this.ondataavailable?.({ data: new Blob([text]) }); }
}

function device(options: { supported?: string[]; last?: string; refuse?: unknown; meter?: boolean } = {}) {
  const { supported = ["audio/webm;codecs=opus"], last = "tail" } = options;
  let clock = 0;
  let level: ((peak: number) => void) | undefined;
  const tracks: FakeTrack[] = [];
  const recorders: FakeRecorder[] = [];
  const meterClose = vi.fn();
  const getUserMedia = vi.fn(async (_: MediaStreamConstraints) => {
    if (options.refuse) throw options.refuse;
    const track = new FakeTrack();
    tracks.push(track);
    return { getTracks: () => [track], getAudioTracks: () => [track] };
  });
  const createRecorder = vi.fn((_: unknown, { mimeType }: { mimeType?: string }) => {
    const recorder = new FakeRecorder(mimeType ?? "audio/x-default", last);
    recorders.push(recorder);
    return recorder;
  });
  const deps: CaptureDeps = {
    getUserMedia, createRecorder,
    isTypeSupported: (type) => supported.includes(type),
    now: () => clock,
    ...(options.meter === false ? {} : {
      createLevelMeter: (_: unknown, onLevel: (peak: number) => void) => { level = onLevel; return { close: meterClose }; },
    }),
  };
  return {
    deps, getUserMedia, createRecorder, tracks, recorders, meterClose,
    wait(ms: number) { clock += ms; },
    hear(peak: number) { level?.(peak); },
  };
}

const refusal = (name: string) => Object.assign(new Error(name), { name });

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("MicCapture", () => {
  it("leaves the microphone alone until asked to record", async () => {
    const fake = device();
    const capture = new MicCapture(fake.deps);
    capture.subscribe(() => {});
    expect(capture.snapshot()).toEqual({ state: "idle", elapsedSeconds: 0, level: 0 });
    expect(await capture.stop()).toBeUndefined();
    await capture.discard();
    expect(capture.snapshot().state).toBe("idle");
    expect(fake.getUserMedia).not.toHaveBeenCalled();
  });

  it("records a take, with level and elapsed time, then releases the stream", async () => {
    const fake = device();
    const capture = new MicCapture(fake.deps);
    const seen: CaptureSnapshot[] = [];
    capture.subscribe((s) => seen.push(s));

    expect(await capture.start()).toBe(true);
    expect(fake.getUserMedia.mock.calls[0]![0]).toMatchObject({ audio: { echoCancellation: false }, video: false });
    expect(seen.map((s) => s.state)).toEqual(["requesting", "recording"]);
    expect(capture.snapshot().mimeType).toBe("audio/webm;codecs=opus");
    expect(fake.recorders[0]!.timeslice).toBeGreaterThan(0);

    fake.hear(0.4);
    expect(capture.snapshot().level).toBe(0.4);
    fake.hear(3);
    expect(capture.snapshot().level).toBe(1);

    fake.wait(2500);
    expect(capture.snapshot().elapsedSeconds).toBe(2.5);
    vi.advanceTimersByTime(200);
    expect(seen.at(-1)!.elapsedSeconds).toBe(2.5);

    fake.recorders[0]!.data("head ");
    const take = (await capture.stop())!;
    expect(await take.blob.text()).toBe("head tail");
    expect(take).toMatchObject({ mimeType: "audio/webm;codecs=opus", durationSeconds: 2.5 });
    expect(take.blob.type).toBe("audio/webm;codecs=opus");
    expect(capture.snapshot()).toMatchObject({ state: "stopped", take, elapsedSeconds: 2.5, level: 0 });
    expect(capture.snapshot().problem).toBeUndefined();
    expect(fake.tracks[0]!.stopped).toBe(true);
    expect(fake.tracks[0]!.listening).toBe(0);
    expect(fake.meterClose).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("records without a level meter, or with one that will not start", async () => {
    const without = new MicCapture(device({ meter: false }).deps);
    expect(await without.start()).toBe(true);
    expect(without.snapshot().level).toBe(0);

    const broken = new MicCapture({ ...device().deps, createLevelMeter: () => { throw new Error("no audio context"); } });
    expect(await broken.start()).toBe(true);
    expect(await broken.stop()).toBeDefined();
  });

  describe("format", () => {
    const asked = async (supported: string[]) => {
      const fake = device({ supported });
      await new MicCapture(fake.deps).start();
      return fake.createRecorder.mock.calls[0]![1].mimeType;
    };

    it("asks only for a supported type, MP4 last, and otherwise for the recorder's default", async () => {
      expect(await asked(["audio/mp4", "audio/webm"])).toBe("audio/webm");
      expect(await asked(["audio/mp4"])).toBe("audio/mp4");
      expect(await asked([])).toBeUndefined();
    });

    it("moves on when the recorder refuses a type it said it supported", async () => {
      const fake = device();
      const make = fake.deps.createRecorder;
      const capture = new MicCapture({
        ...fake.deps,
        createRecorder: (stream, options) => {
          if (options.mimeType) throw refusal("NotSupportedError");
          return make(stream, options);
        },
      });
      expect(await capture.start()).toBe(true);
      expect((await capture.stop())!.mimeType).toBe("audio/x-default");
    });

    it("reports a recorder that cannot be made at all, and lets go of the stream", async () => {
      const fake = device();
      const capture = new MicCapture({ ...fake.deps, createRecorder: () => { throw new Error("no encoder"); } });
      expect(await capture.start()).toBe(false);
      expect(capture.snapshot()).toMatchObject({ state: "error", problem: { message: expect.stringContaining("no encoder") } });
      expect(fake.tracks[0]!.stopped).toBe(true);
    });
  });

  it("reports a denied permission without throwing, and can try again", async () => {
    const options: Parameters<typeof device>[0] = { refuse: refusal("NotAllowedError") };
    const fake = device(options);
    const capture = new MicCapture(fake.deps);
    expect(await capture.start()).toBe(false);
    expect(capture.snapshot()).toMatchObject({ state: "error", problem: { message: expect.stringContaining("blocking the microphone") } });
    expect(fake.createRecorder).not.toHaveBeenCalled();
    expect(await capture.stop()).toBeUndefined();

    options.refuse = undefined;
    expect(await capture.retry()).toBe(true);
    expect(capture.snapshot().problem).toBeUndefined();
  });

  it("reports a stream with no audio track", async () => {
    const track = new FakeTrack();
    const capture = new MicCapture({ ...device().deps, getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [] }) });
    expect(await capture.start()).toBe(false);
    expect(capture.snapshot().problem!.message).toContain("No microphone");
    expect(track.stopped).toBe(true);
  });

  it("treats an empty capture as an error with no take, and stays usable", async () => {
    const fake = device({ last: "" });
    const capture = new MicCapture(fake.deps);
    await capture.start();
    expect(await capture.stop()).toBeUndefined();
    expect(capture.snapshot()).toMatchObject({ state: "error", problem: { message: expect.stringContaining("Nothing was recorded") } });
    expect(capture.snapshot().take).toBeUndefined();
    expect(fake.tracks[0]!.stopped).toBe(true);

    expect(await capture.retry()).toBe(true);
    fake.recorders[1]!.data("sound");
    expect(await capture.stop()).toBeDefined();
    expect(capture.snapshot().state).toBe("stopped");
  });

  describe("device loss", () => {
    const lost = async (last: string) => {
      const fake = device({ last });
      const capture = new MicCapture(fake.deps);
      await capture.start();
      fake.wait(1000);
      fake.tracks[0]!.end();
      await vi.advanceTimersByTimeAsync(0);
      expect(fake.tracks[0]!.stopped).toBe(true);
      expect(fake.meterClose).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      return { capture, fake };
    };

    it("ends the take and keeps what was captured", async () => {
      const { capture } = await lost("before the cable came out");
      expect(capture.snapshot()).toMatchObject({ state: "error", problem: { message: expect.stringContaining("disconnected") }, take: { durationSeconds: 1 } });
      expect(await (await capture.stop())!.blob.text()).toBe("before the cable came out");
    });

    it("has no take when nothing was captured", async () => {
      const { capture, fake } = await lost("");
      expect(capture.snapshot()).toMatchObject({ state: "error", problem: { message: "The microphone was disconnected." } });
      expect(capture.snapshot().take).toBeUndefined();
      expect(await capture.retry()).toBe(true);
      expect(fake.getUserMedia).toHaveBeenCalledTimes(2);
    });

    it("handles a recorder that stops by itself before the track says why", async () => {
      const fake = device();
      const capture = new MicCapture(fake.deps);
      await capture.start();
      fake.recorders[0]!.stop();
      await vi.advanceTimersByTimeAsync(0);
      expect(capture.snapshot()).toMatchObject({ state: "error", problem: { message: expect.stringContaining("stopped unexpectedly") } });
      expect(capture.snapshot().take).toBeDefined();
      expect(fake.tracks[0]!.stopped).toBe(true);
    });

    it("handles a recorder error", async () => {
      const fake = device();
      const capture = new MicCapture(fake.deps);
      await capture.start();
      fake.recorders[0]!.data("some");
      fake.recorders[0]!.onerror!({ error: new Error("encoder died") });
      expect(capture.snapshot()).toMatchObject({ state: "error", problem: { message: expect.stringContaining("encoder died") } });
      expect(await capture.snapshot().take!.blob.text()).toBe("some");
      expect(fake.recorders[0]!.stops).toBe(1);
      expect(fake.tracks[0]!.stopped).toBe(true);
    });
  });

  describe("repeats", () => {
    it("opens one stream and recorder for repeated starts", async () => {
      const fake = device();
      const capture = new MicCapture(fake.deps);
      expect(await Promise.all([capture.start(), capture.start(), capture.retry()])).toEqual([true, true, true]);
      expect(await capture.start()).toBe(true);
      expect(fake.getUserMedia).toHaveBeenCalledOnce();
      expect(fake.createRecorder).toHaveBeenCalledOnce();
    });

    it("stops once however often it is asked", async () => {
      const fake = device();
      const capture = new MicCapture(fake.deps);
      await capture.start();
      const [first, second] = await Promise.all([capture.stop(), capture.stop()]);
      expect(second).toBe(first);
      expect(await capture.stop()).toBe(first);
      expect(fake.recorders[0]!.stops).toBe(1);
    });

    it("replaces the take with a new one", async () => {
      const fake = device();
      const capture = new MicCapture(fake.deps);
      await capture.start();
      await capture.stop();
      const again = capture.start();
      expect(capture.snapshot()).toEqual({ state: "requesting", elapsedSeconds: 0, level: 0 });
      expect(await again).toBe(true);
      expect(fake.getUserMedia).toHaveBeenCalledTimes(2);
    });

    it("restarts a take in progress on retry", async () => {
      const fake = device();
      const capture = new MicCapture(fake.deps);
      await capture.start();
      expect(await capture.retry()).toBe(true);
      expect(fake.tracks[0]!.stopped).toBe(true);
      expect(fake.recorders[0]!.stops).toBe(1);
      expect(fake.tracks[1]!.stopped).toBe(false);
    });
  });

  describe("discarding and leaving", () => {
    it("discards a take in progress and ignores what its recorder says afterward", async () => {
      const fake = device();
      const capture = new MicCapture(fake.deps);
      await capture.start();
      await capture.discard();
      await vi.advanceTimersByTimeAsync(0);
      expect(capture.snapshot()).toEqual({ state: "idle", elapsedSeconds: 0, level: 0 });
      expect(fake.recorders[0]!.stops).toBe(1);
      expect(fake.tracks[0]!.stopped).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("discards a take while it is finishing", async () => {
      const capture = new MicCapture(device().deps);
      await capture.start();
      const stopping = capture.stop();
      await capture.discard();
      expect(await stopping).toBeUndefined();
      expect(capture.snapshot().state).toBe("idle");
    });

    const calls = {
      stop: (c: MicCapture) => void c.stop(),
      discard: (c: MicCapture) => void c.discard(),
      dispose: (c: MicCapture) => c.dispose(),
    };
    it.each(Object.entries(calls))("closes a stream that arrives after %s", async (_, call) => {
      const fake = device();
      const capture = new MicCapture(fake.deps);
      const starting = capture.start();
      call(capture);
      expect(await starting).toBe(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(capture.snapshot().state).toBe("idle");
      expect(fake.tracks[0]!.stopped).toBe(true);
      expect(fake.createRecorder).not.toHaveBeenCalled();
    });

    it("releases everything on dispose, once, and records no more", async () => {
      const fake = device();
      const capture = new MicCapture(fake.deps);
      await capture.start();
      capture.dispose();
      capture.dispose();
      expect(fake.recorders[0]!.stops).toBe(1);
      expect(fake.tracks[0]!.stopped).toBe(true);
      expect(fake.meterClose).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      expect(await capture.start()).toBe(false);
      expect(await capture.retry()).toBe(false);
      expect(await capture.stop()).toBeUndefined();
      expect(fake.getUserMedia).toHaveBeenCalledOnce();
    });
  });
});
