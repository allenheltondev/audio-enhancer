// Punch and roll: capture microphone takes in the browser. A framework-free controller that owns at
// most one microphone stream and one recorder at a time. The microphone is only asked for when a
// take is started, never on construction, snapshot or subscription. Everything the browser provides
// (getUserMedia, the recorder, the level meter, the clock) is injected, so the whole lifecycle runs
// against fakes in tests.
//
// States: idle -> requesting -> recording -> stopping -> stopped (a take is ready) or error
// (permission denied, device lost, recorder failure, empty capture). From stopped or error,
// start()/retry() begins a new take; discard() throws the take away and returns to idle. Refusals
// are reported as state plus a human-readable problem, never thrown.

/** A microphone track: as much of MediaStreamTrack as this controller needs. */
export interface Track {
  stop(): void;
  addEventListener?(type: "ended", listener: () => void): void;
  removeEventListener?(type: "ended", listener: () => void): void;
}

/** The stream getUserMedia resolves to: as much of MediaStream as this controller needs. */
export interface CaptureStream {
  getTracks(): Track[];
  getAudioTracks(): Track[];
}

/** The recorder: as much of MediaRecorder as this controller needs. */
export interface CaptureRecorder {
  readonly mimeType: string;
  readonly state: string;
  start(timesliceMs?: number): void;
  stop(): void;
  ondataavailable: ((e: { data: Blob }) => void) | null;
  onstop: (() => void) | null;
  onerror: ((e: { error?: unknown }) => void) | null;
}

export interface MicCaptureDeps {
  getUserMedia(constraints: MediaStreamConstraints): Promise<CaptureStream>;
  createRecorder(stream: unknown, options: { mimeType?: string }): CaptureRecorder;
  isTypeSupported(mimeType: string): boolean;
  createLevelMeter?(stream: unknown, onLevel: (peak: number) => void): { close(): void };
  /** Milliseconds; the clock elapsed time is read from. Defaults to Date.now. */
  now?(): number;
}

export type MicCaptureState = "idle" | "requesting" | "recording" | "stopping" | "stopped" | "error";

export interface CaptureTake {
  blob: Blob;
  mimeType: string;
  durationSeconds: number;
}

export interface MicCaptureSnapshot {
  state: MicCaptureState;
  problem?: { message: string };
  take?: CaptureTake;
  elapsedSeconds: number;
  /** 0-1 peak of the input while recording. */
  level: number;
  mimeType?: string;
}

/** Recording formats tried in order; the first the browser supports wins. */
const MIME_CANDIDATES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/ogg;codecs=opus",
  "audio/mp4",
];

/** How often the recorder is asked for a chunk, so a long take is not held in one blob. */
const TIMESLICE_MS = 1000;

const DEVICE_LOST_MESSAGE = "The microphone was disconnected. Plug it back in and try again.";
const EMPTY_CAPTURE_MESSAGE = "Nothing was captured. Check the microphone and try again.";

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Why the microphone could not be opened, in words the narrator can act on. */
function explain(error: unknown): string {
  const name = error instanceof DOMException ? error.name : ((error as { name?: unknown } | null)?.name ?? "");
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "Microphone access was denied. Allow the microphone for this site, then try again.";
  }
  if (name === "NotFoundError" || name === "OverconstrainedError" || name === "DevicesNotFoundError") {
    return "No microphone was found. Plug one in, then try again.";
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return "The microphone could not be read. It may be in use by another app; close it and try again.";
  }
  return `The microphone could not be opened: ${errorMessage(error)}`;
}

export class MicCapture {
  private readonly deps: MicCaptureDeps;
  private state: MicCaptureState = "idle";
  private problem: { message: string } | undefined;
  private take: CaptureTake | undefined;
  private level = 0;
  private mimeType: string | undefined;
  private elapsedSeconds = 0;

  private stream: CaptureStream | undefined;
  private recorder: CaptureRecorder | undefined;
  private meter: { close(): void } | undefined;
  private endedHooks: Array<{ track: Track; listener: () => void }> = [];
  private chunks: Blob[] = [];
  private startedAt = 0;
  private deviceLost = false;
  private disposed = false;
  /** Incremented to cancel a request still in flight; a stale attempt stops its own stream. */
  private generation = 0;
  /** The attempt in flight, so concurrent start() calls share one request. */
  private starting: Promise<boolean> | undefined;
  /** Resolves when a stop() finishes, one way or another. */
  private stopped: Promise<CaptureTake | undefined> | undefined;
  private resolveStopped: ((take: CaptureTake | undefined) => void) | undefined;
  private readonly listeners = new Set<(s: MicCaptureSnapshot) => void>();

  constructor(deps: MicCaptureDeps) {
    this.deps = deps;
  }

  snapshot(): MicCaptureSnapshot {
    const live = this.state === "recording" || this.state === "stopping";
    return {
      state: this.state,
      ...(this.problem ? { problem: this.problem } : {}),
      ...(this.take ? { take: this.take } : {}),
      elapsedSeconds: live ? this.elapsedNow() : this.elapsedSeconds,
      level: this.level,
      ...(this.mimeType ? { mimeType: this.mimeType } : {}),
    };
  }

  subscribe(listener: (s: MicCaptureSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async start(): Promise<boolean> {
    if (this.disposed) return false;
    // Already requesting or recording: one stream, one recorder. Join the attempt in flight.
    if (this.state === "requesting" && this.starting) return this.starting;
    if (this.state === "recording" || this.state === "stopping") return true;

    const generation = ++this.generation;
    this.release();
    this.problem = undefined;
    this.take = undefined;
    this.elapsedSeconds = 0;
    this.mimeType = undefined;
    this.deviceLost = false;
    this.setState("requesting");

    const attempt = this.beginCapture(generation);
    this.starting = attempt;
    try {
      return await attempt;
    } finally {
      if (this.starting === attempt) this.starting = undefined;
    }
  }

  async stop(): Promise<CaptureTake | undefined> {
    if (this.disposed) return undefined;
    // A second stop while one is finishing waits on the same result; any other state is a no-op.
    if (this.state === "stopping" && this.stopped) return this.stopped;
    if (this.state !== "recording") return this.take;

    this.setState("stopping");
    const done = new Promise<CaptureTake | undefined>((resolve) => { this.resolveStopped = resolve; });
    this.stopped = done;
    const recorder = this.recorder;
    if (!recorder || recorder.state === "inactive") {
      this.finishStop();
    } else {
      try { recorder.stop(); } catch { this.finishStop(); }
    }
    return done;
  }

  async discard(): Promise<void> {
    if (this.disposed) return;
    this.reset();
  }

  async retry(): Promise<boolean> {
    if (this.disposed) return false;
    if (this.state === "recording" || this.state === "stopping") return true;
    this.reset();
    return this.start();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    ++this.generation;
    this.release();
    this.settleStop(undefined);
    this.listeners.clear();
    this.problem = undefined;
    this.take = undefined;
    this.state = "idle";
  }

  /** Back to a clean slate: any request in flight is cancelled and everything held is released. */
  private reset(): void {
    ++this.generation; // a request still in flight stops its own stream when it settles
    this.starting = undefined;
    this.release();
    this.settleStop(undefined);
    this.problem = undefined;
    this.take = undefined;
    this.elapsedSeconds = 0;
    this.mimeType = undefined;
    this.deviceLost = false;
    this.setState("idle");
  }

  private async beginCapture(generation: number): Promise<boolean> {
    let stream: CaptureStream;
    try {
      // Audio only; video is never requested.
      stream = await this.deps.getUserMedia({ audio: true, video: false });
    } catch (error) {
      if (this.disposed || generation !== this.generation) return false;
      this.fail(explain(error));
      return false;
    }
    if (this.disposed || generation !== this.generation) {
      // Cancelled while the request was in flight (dispose, discard, retry): don't keep the stream.
      for (const track of stream.getTracks()) track.stop();
      return false;
    }

    this.stream = stream;
    const mimeType = this.negotiateMimeType();
    let recorder: CaptureRecorder;
    try {
      // No supported format: omit mimeType and let the recorder pick its default.
      recorder = this.deps.createRecorder(stream, mimeType === undefined ? {} : { mimeType });
    } catch (error) {
      this.release();
      this.fail(`The recorder could not be started: ${errorMessage(error)}`);
      return false;
    }
    this.recorder = recorder;
    this.mimeType = recorder.mimeType || mimeType;

    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) this.chunks.push(e.data);
    };
    recorder.onerror = (e) => {
      if (this.disposed) return;
      this.release();
      this.fail(`The recording failed: ${errorMessage(e.error ?? "unknown error")}`);
      this.settleStop(undefined);
    };
    recorder.onstop = () => {
      if (this.disposed) return;
      this.finishStop();
    };

    // Watch for the device being unplugged mid-take.
    for (const track of stream.getAudioTracks()) {
      const listener = () => {
        if (this.disposed) return;
        if (this.state === "recording" || this.state === "requesting" || this.state === "stopping") {
          this.deviceLost = true;
          this.release();
          this.fail(DEVICE_LOST_MESSAGE);
          this.settleStop(undefined);
        }
      };
      track.addEventListener?.("ended", listener);
      this.endedHooks.push({ track, listener });
    }

    if (this.deps.createLevelMeter) {
      try {
        this.meter = this.deps.createLevelMeter(stream, (peak) => {
          if (this.disposed) return;
          this.level = Math.max(0, Math.min(1, peak));
          if (this.state === "recording") this.emit();
        });
      } catch {
        this.meter = undefined;
      }
    }

    try {
      recorder.start(TIMESLICE_MS);
    } catch (error) {
      this.release();
      this.fail(`The recorder could not be started: ${errorMessage(error)}`);
      return false;
    }

    this.startedAt = this.now();
    this.elapsedSeconds = 0;
    this.setState("recording");
    return true;
  }

  /** Called when the recorder's onstop fires, or when there is no recorder left to wait on. */
  private finishStop(): void {
    if (this.state !== "stopping" && this.state !== "recording") return;
    const durationSeconds = this.elapsedNow();
    const mimeType = this.mimeType ?? this.recorder?.mimeType ?? "";
    const chunks = this.chunks;
    this.release();
    this.elapsedSeconds = durationSeconds;

    if (this.deviceLost) {
      this.fail(DEVICE_LOST_MESSAGE);
      this.settleStop(undefined);
      return;
    }
    const size = chunks.reduce((n, chunk) => n + chunk.size, 0);
    if (size === 0) {
      this.fail(EMPTY_CAPTURE_MESSAGE);
      this.settleStop(undefined);
      return;
    }

    const blob = new Blob(chunks, { type: mimeType || chunks[0]?.type || "audio/webm" });
    this.take = { blob, mimeType: blob.type || mimeType, durationSeconds };
    this.problem = undefined;
    this.setState("stopped");
    this.settleStop(this.take);
  }

  /** Releases the stream, recorder and meter currently held, if any. */
  private release(): void {
    for (const hook of this.endedHooks) hook.track.removeEventListener?.("ended", hook.listener);
    this.endedHooks = [];
    const recorder = this.recorder;
    this.recorder = undefined;
    if (recorder) {
      recorder.ondataavailable = null;
      recorder.onstop = null;
      recorder.onerror = null;
      try { if (recorder.state !== "inactive") recorder.stop(); } catch { /* already stopped */ }
    }
    const meter = this.meter;
    this.meter = undefined;
    try { meter?.close(); } catch { /* already closed */ }
    const stream = this.stream;
    this.stream = undefined;
    if (stream) {
      for (const track of stream.getTracks()) {
        try { track.stop(); } catch { /* already stopped */ }
      }
    }
    this.chunks = [];
    this.level = 0;
  }

  private settleStop(take: CaptureTake | undefined): void {
    const resolve = this.resolveStopped;
    this.resolveStopped = undefined;
    this.stopped = undefined;
    resolve?.(take);
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private elapsedNow(): number {
    return Math.max(0, (this.now() - this.startedAt) / 1000);
  }

  /** The mimeType to record with: the first supported candidate, else the recorder's default. */
  private negotiateMimeType(): string | undefined {
    for (const candidate of MIME_CANDIDATES) {
      try {
        if (this.deps.isTypeSupported(candidate)) return candidate;
      } catch { /* not supported */ }
    }
    return undefined;
  }

  private setState(state: MicCaptureState): void {
    this.state = state;
    this.emit();
  }

  private fail(message: string): void {
    this.problem = { message };
    this.take = undefined;
    this.setState("error");
  }

  private emit(): void {
    if (this.disposed) return;
    const snapshot = this.snapshot();
    for (const listener of [...this.listeners]) listener(snapshot);
  }
}
