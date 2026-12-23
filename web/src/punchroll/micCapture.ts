// Punch and roll microphone capture, as a framework-free class: ask for the mic only on an explicit
// start, record one take at a time, and hand back a blob. Every browser touchpoint (getUserMedia,
// MediaRecorder, the level meter, the clock) is injected, so the whole life cycle is testable with
// fakes. Refusals (denied permission, no device, empty capture) are states with a human-readable
// problem, never throws.

export interface CaptureTrack {
  stop(): void;
  addEventListener?(type: "ended", listener: () => void): void;
  removeEventListener?(type: "ended", listener: () => void): void;
}

export interface CaptureStream {
  getTracks(): CaptureTrack[];
  getAudioTracks(): CaptureTrack[];
}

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
  now?(): number;
}

export type MicCaptureState = "idle" | "requesting" | "recording" | "stopping" | "stopped" | "error";

export interface MicCaptureProblem {
  message: string;
}

export interface MicCaptureTake {
  blob: Blob;
  mimeType: string;
  durationSeconds: number;
}

export interface MicCaptureSnapshot {
  state: MicCaptureState;
  problem?: MicCaptureProblem;
  take?: MicCaptureTake;
  elapsedSeconds: number;
  /** 0-1 peak input level while recording. */
  level: number;
  mimeType?: string;
}

/**
 * Recording MIME types to try, most preferred first. `audio/mp4` is the last candidate before
 * falling back to the recorder's own default.
 */
const MIME_CANDIDATES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/ogg;codecs=opus",
  "audio/mp4",
];

/** How often the recorder emits a chunk, so a long take is not held entirely in memory. */
const TIMESLICE_MS = 1000;

function explain(error: unknown): string {
  const name = error instanceof DOMException ? error.name : (error as { name?: string })?.name ?? "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "Microphone access was denied. Allow the microphone for this site, then try again.";
  }
  if (name === "NotFoundError" || name === "OverconstrainedError" || name === "DevicesNotFoundError") {
    return "No microphone was found. Plug one in, then try again.";
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return "The microphone could not be read. It may be in use by another app.";
  }
  return `The microphone could not be opened: ${error instanceof Error ? error.message : String(error)}`;
}

export class MicCapture {
  private readonly deps: MicCaptureDeps;
  private state: MicCaptureState = "idle";
  private problem: MicCaptureProblem | undefined;
  private take: MicCaptureTake | undefined;
  private level = 0;
  private mimeType: string | undefined;
  private elapsedSeconds = 0;

  private stream: CaptureStream | undefined;
  private recorder: CaptureRecorder | undefined;
  private meter: { close(): void } | undefined;
  private chunks: Blob[] = [];
  private startedAt = 0;
  private readonly listeners = new Set<(s: MicCaptureSnapshot) => void>();
  /** Shared by concurrent start() calls so only one stream is ever opened. */
  private starting: Promise<boolean> | undefined;
  /** Resolves when the recorder's onstop fires after stop(). */
  private stopPromise: Promise<void> | undefined;
  private resolveStopped: (() => void) | undefined;
  private disposed = false;

  constructor(deps: MicCaptureDeps) {
    this.deps = deps;
  }

  snapshot(): MicCaptureSnapshot {
    return {
      state: this.state,
      ...(this.problem ? { problem: this.problem } : {}),
      ...(this.take ? { take: this.take } : {}),
      elapsedSeconds: this.elapsedSeconds,
      level: this.level,
      ...(this.mimeType ? { mimeType: this.mimeType } : {}),
    };
  }

  subscribe(listener: (s: MicCaptureSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emit(): void {
    const snapshot = this.snapshot();
    for (const listener of this.listeners) listener(snapshot);
  }

  private setState(state: MicCaptureState, problem?: MicCaptureProblem): void {
    this.state = state;
    this.problem = problem;
    this.emit();
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private updateElapsed(): void {
    if (this.state === "recording" || this.state === "stopping") {
      this.elapsedSeconds = Math.max(0, (this.now() - this.startedAt) / 1000);
    }
  }

  /** Picks the first supported MIME type, or undefined to let the recorder choose. */
  private negotiateMimeType(): string | undefined {
    for (const candidate of MIME_CANDIDATES) {
      if (this.deps.isTypeSupported(candidate)) return candidate;
    }
    return undefined;
  }

  private releaseStream(): void {
    if (this.meter) {
      this.meter.close();
      this.meter = undefined;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.removeEventListener?.("ended", this.onTrackEnded);
        track.stop();
      }
      this.stream = undefined;
    }
    this.level = 0;
  }

  private readonly onTrackEnded = (): void => {
    // The device was unplugged or revoked mid-take: the capture cannot continue.
    if (this.state === "recording" || this.state === "requesting") {
      this.releaseStream();
      this.recorder = undefined;
      this.setState("error", { message: "The microphone was disconnected. Plug it back in, then try again." });
    }
  };

  private watchTracks(stream: CaptureStream): void {
    for (const track of stream.getTracks()) {
      track.addEventListener?.("ended", this.onTrackEnded);
    }
  }

  async start(): Promise<boolean> {
    if (this.disposed) return false;
    if (this.state === "recording") return true;
    if (this.starting) return this.starting;
    if (this.state === "requesting" || this.state === "stopping") return false;

    this.starting = this.doStart();
    try {
      return await this.starting;
    } finally {
      this.starting = undefined;
    }
  }

  private async doStart(): Promise<boolean> {
    // A previous take is replaced by the new one.
    this.take = undefined;
    this.chunks = [];
    this.elapsedSeconds = 0;
    this.mimeType = undefined;
    this.setState("requesting");

    let stream: CaptureStream;
    try {
      stream = await this.deps.getUserMedia({ audio: true, video: false });
    } catch (error) {
      this.setState("error", { message: explain(error) });
      return false;
    }
    if (this.disposed) {
      for (const track of stream.getTracks()) track.stop();
      return false;
    }

    this.stream = stream;
    this.watchTracks(stream);

    const mimeType = this.negotiateMimeType();
    let recorder: CaptureRecorder;
    try {
      recorder = this.deps.createRecorder(stream, mimeType ? { mimeType } : {});
    } catch (error) {
      this.releaseStream();
      this.setState("error", { message: explain(error) });
      return false;
    }
    this.recorder = recorder;
    this.mimeType = recorder.mimeType || mimeType;

    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) this.chunks.push(e.data);
    };
    recorder.onerror = (e) => {
      this.releaseStream();
      this.recorder = undefined;
      this.setState("error", { message: explain(e.error ?? new Error("The recorder failed.")) });
    };
    recorder.onstop = () => {
      this.resolveStopped?.();
    };

    if (this.deps.createLevelMeter) {
      this.meter = this.deps.createLevelMeter(stream, (peak) => {
        this.level = Math.min(1, Math.max(0, peak));
        this.emit();
      });
    }

    this.startedAt = this.now();
    this.elapsedSeconds = 0;
    try {
      recorder.start(TIMESLICE_MS);
    } catch (error) {
      this.releaseStream();
      this.recorder = undefined;
      this.setState("error", { message: explain(error) });
      return false;
    }
    this.setState("recording");
    return true;
  }

  async stop(): Promise<MicCaptureTake | undefined> {
    // Double-stop: wait for the in-flight stop and hand back its result.
    if (this.state === "stopping" && this.stopPromise) {
      await this.stopPromise;
      return this.take;
    }
    // Already stopped with a take: hand back the same take.
    if (this.state === "stopped" && this.take) return this.take;
    if (this.state !== "recording" || !this.recorder) return undefined;

    this.setState("stopping");
    this.updateElapsed();
    const durationSeconds = this.elapsedSeconds;
    const recorder = this.recorder;
    this.stopPromise = new Promise<void>((resolve) => { this.resolveStopped = resolve; });

    try {
      recorder.stop();
    } catch {
      // A recorder that will not stop leaves nothing usable.
      this.resolveStopped?.();
    }
    await this.stopPromise;
    this.stopPromise = undefined;
    this.resolveStopped = undefined;

    this.releaseStream();
    this.recorder = undefined;

    const size = this.chunks.reduce((total, chunk) => total + chunk.size, 0);
    if (size === 0) {
      this.chunks = [];
      this.setState("error", { message: "Nothing was recorded. Check the microphone, then try again." });
      return undefined;
    }

    const mimeType = recorder.mimeType || this.mimeType || "audio/webm";
    const blob = new Blob(this.chunks, { type: mimeType });
    this.chunks = [];
    this.take = { blob, mimeType, durationSeconds };
    this.setState("stopped");
    return this.take;
  }

  async discard(): Promise<void> {
    if ((this.state === "recording" || this.state === "stopping") && this.recorder) {
      try { this.recorder.stop(); } catch { /* already stopped */ }
    }
    this.chunks = [];
    this.take = undefined;
    this.elapsedSeconds = 0;
    this.recorder = undefined;
    this.stopPromise = undefined;
    this.resolveStopped = undefined;
    this.releaseStream();
    if (this.state !== "idle") this.setState("idle");
  }

  async retry(): Promise<boolean> {
    if (this.state === "recording" || this.state === "requesting") return this.start();
    this.problem = undefined;
    this.take = undefined;
    return this.start();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.recorder && (this.state === "recording" || this.state === "stopping")) {
      try { this.recorder.stop(); } catch { /* already stopped */ }
    }
    this.recorder = undefined;
    this.chunks = [];
    this.releaseStream();
    this.listeners.clear();
  }
}
