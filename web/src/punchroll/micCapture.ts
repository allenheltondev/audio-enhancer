// Microphone capture for punch-and-roll recording: one take at a time, requested only on explicit
// action, with input level, elapsed time and a clean stop/discard/retry cycle. Framework-free: the
// browser's media APIs come in through `deps`, so the class runs under a test with fake devices.
//
// States: "idle" before the first start, "requesting" while the microphone is being opened,
// "recording" while a take is in progress, "stopping" while the recorder flushes its last data,
// "stopped" with a take ready, and "error" when the microphone was refused, the device was lost or
// the capture came back empty. Denied permission and empty captures are reported as state, never
// thrown.

export interface Track {
  stop(): void;
  addEventListener?(type: "ended", listener: () => void): void;
  removeEventListener?(type: "ended", listener: () => void): void;
}

export interface CaptureStream {
  getTracks(): Track[];
  getAudioTracks(): Track[];
}

export interface Recorder {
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
  createRecorder(stream: unknown, options: { mimeType?: string }): Recorder;
  isTypeSupported(mimeType: string): boolean;
  createLevelMeter?(stream: unknown, onLevel: (peak: number) => void): { close(): void };
  now?(): number;
}

export type MicCaptureState = "idle" | "requesting" | "recording" | "stopping" | "stopped" | "error";

export interface MicCaptureSnapshot {
  state: MicCaptureState;
  problem?: { message: string };
  take?: { blob: Blob; mimeType: string; durationSeconds: number };
  elapsedSeconds: number;
  level: number;
  mimeType?: string;
}

export interface Take {
  blob: Blob;
  mimeType: string;
  durationSeconds: number;
}

/** Preferred recording formats, best first. The recorder's own default is the fallback. */
const MIME_CANDIDATES = [
  "audio/mp4",
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/ogg;codecs=opus",
];

/** How often the recorder is asked to hand over data, in milliseconds. */
const TIMESLICE_MS = 250;

function explain(error: unknown): string {
  const name = error instanceof DOMException ? error.name : (error as { name?: string })?.name ?? "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "Microphone access was denied. Allow it from the address bar, then try again.";
  }
  if (name === "NotFoundError" || name === "OverconstrainedError" || name === "DevicesNotFoundError") {
    return "No microphone was found. Plug one in, then try again.";
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return "The microphone is in use by another app, or the system is not letting the browser use it.";
  }
  if (name === "AbortError") return "The microphone could not be started. Try again.";
  return `The microphone could not be opened: ${error instanceof Error ? error.message : String(error)}`;
}

export class MicCapture {
  private readonly deps: MicCaptureDeps;
  private state: MicCaptureState = "idle";
  private problem: { message: string } | undefined;
  private take: Take | undefined;
  private mimeType: string | undefined;
  private level = 0;

  private stream: CaptureStream | undefined;
  private recorder: Recorder | undefined;
  private meter: { close(): void } | undefined;
  private chunks: Blob[] = [];
  private startedAt = 0;
  private elapsedSeconds = 0;
  private disposed = false;
  /** Set while a start() is in flight, so concurrent starts share one request. */
  private starting: Promise<boolean> | undefined;
  /** Resolves when the recorder's onstop fires after stop() or discard(). */
  private stopPromise: Promise<void> | undefined;
  private resolveStop: (() => void) | undefined;
  private readonly listeners = new Set<(s: MicCaptureSnapshot) => void>();
  private readonly onTrackEnded = () => this.handleDeviceLoss();

  constructor(deps: MicCaptureDeps) {
    this.deps = deps;
  }

  snapshot(): MicCaptureSnapshot {
    return {
      state: this.state,
      ...(this.problem ? { problem: this.problem } : {}),
      ...(this.take ? { take: this.take } : {}),
      elapsedSeconds: this.currentElapsed(),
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
    if (this.state === "recording") return true;
    if (this.starting) return this.starting;
    // A stop is in flight: let it finish before opening a new capture.
    if (this.state === "stopping" && this.stopPromise) await this.stopPromise;
    if (this.disposed) return false;
    this.starting = this.beginStart();
    try {
      return await this.starting;
    } finally {
      this.starting = undefined;
    }
  }

  async stop(): Promise<Take | undefined> {
    if (this.state !== "recording" || !this.recorder) return undefined;
    this.setState("stopping");
    const done = this.waitForStop();
    try {
      this.recorder.stop();
    } catch {
      // The recorder refused to stop; treat what we have as final.
      this.resolveStop?.();
    }
    await done;
    return this.finishStop();
  }

  async discard(): Promise<void> {
    if (this.state === "recording" && this.recorder) {
      this.setState("stopping");
      const done = this.waitForStop();
      try { this.recorder.stop(); } catch { this.resolveStop?.(); }
      await done;
    } else if (this.state === "stopping" && this.stopPromise) {
      await this.stopPromise;
    }
    this.releaseCapture();
    this.chunks = [];
    this.take = undefined;
    this.problem = undefined;
    this.level = 0;
    this.elapsedSeconds = 0;
    this.mimeType = undefined;
    if (!this.disposed) this.setState("idle");
  }

  async retry(): Promise<boolean> {
    await this.discard();
    return this.start();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    try { if (this.recorder && this.recorder.state !== "inactive") this.recorder.stop(); } catch { /* already stopped */ }
    this.releaseCapture();
    this.listeners.clear();
  }

  private async beginStart(): Promise<boolean> {
    this.problem = undefined;
    this.take = undefined;
    this.chunks = [];
    this.level = 0;
    this.elapsedSeconds = 0;
    this.setState("requesting");

    let stream: CaptureStream;
    try {
      stream = await this.deps.getUserMedia({ audio: true, video: false });
    } catch (error) {
      this.fail(explain(error));
      return false;
    }
    if (this.disposed) {
      stream.getTracks().forEach((t) => t.stop());
      return false;
    }

    const mimeType = this.negotiateMimeType();
    let recorder: Recorder;
    try {
      recorder = this.deps.createRecorder(stream, mimeType ? { mimeType } : {});
    } catch (error) {
      stream.getTracks().forEach((t) => t.stop());
      this.fail(`The recorder could not be started: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }

    this.stream = stream;
    this.recorder = recorder;
    this.mimeType = recorder.mimeType || mimeType;

    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) this.chunks.push(e.data);
    };
    recorder.onstop = () => {
      this.elapsedSeconds = this.currentElapsed();
      this.resolveStop?.();
    };
    recorder.onerror = (e) => {
      this.fail(`The recording failed: ${e.error instanceof Error ? e.error.message : String(e.error ?? "unknown error")}`);
      this.resolveStop?.();
    };

    for (const track of stream.getAudioTracks()) {
      track.addEventListener?.("ended", this.onTrackEnded);
    }

    if (this.deps.createLevelMeter) {
      try {
        this.meter = this.deps.createLevelMeter(stream, (peak) => {
          this.level = Math.max(0, Math.min(1, peak));
          this.emit();
        });
      } catch {
        this.meter = undefined; // The level meter is optional; recording works without it.
      }
    }

    try {
      recorder.start(TIMESLICE_MS);
    } catch (error) {
      this.releaseCapture();
      this.fail(`The recorder could not be started: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }

    this.startedAt = this.now();
    this.setState("recording");
    return true;
  }

  /** Picks the first supported format, or undefined to let the recorder choose its default. */
  private negotiateMimeType(): string | undefined {
    for (const candidate of MIME_CANDIDATES) {
      try {
        if (this.deps.isTypeSupported(candidate)) return candidate;
      } catch { /* a broken isTypeSupported must not block recording */ }
    }
    return undefined;
  }

  /** Creates the promise that resolves when the recorder fires onstop or onerror. */
  private waitForStop(): Promise<void> {
    this.stopPromise = new Promise<void>((resolve) => { this.resolveStop = resolve; });
    return this.stopPromise;
  }

  /** Called after the recorder has stopped following stop(). Builds the take or reports an error. */
  private finishStop(): Take | undefined {
    this.stopPromise = undefined;
    this.resolveStop = undefined;
    this.elapsedSeconds = this.currentElapsed();
    const durationSeconds = this.elapsedSeconds;
    this.releaseCapture();

    // The recorder errored while stopping: the error state already stands.
    if (this.state === "error") {
      this.chunks = [];
      return undefined;
    }

    const size = this.chunks.reduce((n, c) => n + c.size, 0);
    if (size === 0) {
      this.chunks = [];
      this.fail("Nothing was recorded. Check the microphone and try again.");
      return undefined;
    }

    const mimeType = this.mimeType ?? this.chunks[0]?.type ?? "audio/webm";
    const blob = new Blob(this.chunks, { type: mimeType });
    this.chunks = [];
    this.take = { blob, mimeType, durationSeconds };
    this.setState("stopped");
    return this.take;
  }

  /** Stops the tracks and the level meter of the current capture, if any. */
  private releaseCapture(): void {
    if (this.meter) {
      try { this.meter.close(); } catch { /* already closed */ }
      this.meter = undefined;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.removeEventListener?.("ended", this.onTrackEnded);
        try { track.stop(); } catch { /* already stopped */ }
      }
      this.stream = undefined;
    }
    if (this.recorder) {
      this.recorder.ondataavailable = null;
      this.recorder.onstop = null;
      this.recorder.onerror = null;
      this.recorder = undefined;
    }
  }

  private handleDeviceLoss(): void {
    if (this.state !== "recording" && this.state !== "requesting") return;
    this.fail("The microphone was disconnected. Plug it back in and try again.");
    this.resolveStop?.();
  }

  private fail(message: string): void {
    this.problem = { message };
    this.take = undefined;
    this.releaseCapture();
    if (!this.disposed) this.setState("error");
  }

  /** Elapsed seconds right now: live while recording or stopping, frozen otherwise. */
  private currentElapsed(): number {
    if (this.state === "recording" || this.state === "stopping") {
      return Math.max(0, (this.now() - this.startedAt) / 1000);
    }
    return this.elapsedSeconds;
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private setState(state: MicCaptureState): void {
    this.state = state;
    this.emit();
  }

  private emit(): void {
    const snapshot = this.snapshot();
    for (const listener of this.listeners) listener(snapshot);
  }
}
