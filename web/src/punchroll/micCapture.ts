// Microphone capture for punch-and-roll recording: one take at a time, requested only on an
// explicit start, with the input level, elapsed time and a clear way to stop, discard or retry.
//
// The class is framework-free: everything browser-specific arrives through the constructor's
// dependencies, so tests drive it with fakes. Construction, snapshot() and subscribe() never
// touch the microphone; only start() and retry() ask for it (audio, never video). Streams and
// recorders are released on stop, discard, device loss and dispose().

export interface Track {
  stop(): void;
  addEventListener?(type: "ended", listener: () => void): void;
  removeEventListener?(type: "ended", listener: () => void): void;
}

export interface CaptureStream {
  getTracks(): Track[];
  getAudioTracks(): Track[];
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

export interface MicCaptureSnapshot {
  state: MicCaptureState;
  problem?: { message: string };
  take?: { blob: Blob; mimeType: string; durationSeconds: number };
  elapsedSeconds: number;
  level: number;
  mimeType?: string;
}

export interface MicCaptureTake {
  blob: Blob;
  mimeType: string;
  durationSeconds: number;
}

/** MIME types tried in order when picking a recording format. `audio/mp4` comes first. */
const MIME_CANDIDATES = ["audio/mp4", "audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"];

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
  return `The microphone could not be opened: ${error instanceof Error ? error.message : String(error)}`;
}

export class MicCapture {
  private readonly deps: MicCaptureDeps;
  private readonly listeners = new Set<(s: MicCaptureSnapshot) => void>();

  private state: MicCaptureState = "idle";
  private problem: { message: string } | undefined;
  private take: MicCaptureTake | undefined;
  private level = 0;
  private mimeType: string | undefined;

  private stream: CaptureStream | undefined;
  private recorder: CaptureRecorder | undefined;
  private meter: { close(): void } | undefined;
  private chunks: Blob[] = [];
  private startedAt = 0;
  private endedAt = 0;
  /** Set while a start() is in flight, so concurrent starts share one request. */
  private starting: Promise<boolean> | undefined;
  /** Resolves when the in-flight stop() settles; a second stop() awaits the same promise. */
  private stopping: Promise<MicCaptureTake | undefined> | undefined;
  /** Resolves the in-flight stop() promise once the recorder's onstop handler has run. */
  private stopResolve: ((take: MicCaptureTake | undefined) => void) | undefined;
  /** Guards completeStop() so it runs at most once per stop. Reset on each new capture. */
  private stopSettled = false;
  private disposed = false;
  /** Listener attached to every track; removed when the stream is released. */
  private readonly onTrackEnded = () => this.handleDeviceLoss();

  constructor(deps: MicCaptureDeps) {
    this.deps = deps;
  }

  snapshot(): MicCaptureSnapshot {
    return {
      state: this.state,
      ...(this.problem ? { problem: this.problem } : {}),
      ...(this.take ? { take: this.take } : {}),
      elapsedSeconds: this.elapsedSeconds(),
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
    // A start already in flight or a take in progress: one stream, one recorder.
    if (this.starting) return this.starting;
    if (this.state === "requesting" || this.state === "recording" || this.state === "stopping") {
      return this.state === "recording";
    }
    this.starting = this.beginCapture();
    try {
      return await this.starting;
    } finally {
      this.starting = undefined;
    }
  }

  async stop(): Promise<MicCaptureTake | undefined> {
    if (this.stopping) return this.stopping;
    if (this.state !== "recording") return undefined;
    this.stopping = this.finishCapture();
    try {
      return await this.stopping;
    } finally {
      this.stopping = undefined;
    }
  }

  async discard(): Promise<void> {
    if (this.state === "recording" || this.state === "stopping") {
      // Stop the recorder without building a take: detach onstop so completeStop() never runs,
      // then release everything below.
      if (this.recorder) this.recorder.onstop = null;
      try { this.recorder?.stop(); } catch { /* already stopped */ }
    }
    // Settle any in-flight stop() with no take; the capture is being thrown away.
    const resolve = this.stopResolve;
    this.stopResolve = undefined;
    this.stopSettled = false;
    resolve?.(undefined);
    this.releaseStream();
    this.chunks = [];
    this.take = undefined;
    this.problem = undefined;
    this.level = 0;
    this.mimeType = undefined;
    this.startedAt = 0;
    this.endedAt = 0;
    if (!this.disposed && this.state !== "idle") {
      this.state = "idle";
      this.emit();
    }
  }

  async retry(): Promise<boolean> {
    // A retry after an error or a finished take starts fresh; anything else behaves like start().
    if (this.state === "error" || this.state === "stopped" || this.state === "idle") {
      this.problem = undefined;
      this.take = undefined;
      this.state = "idle";
      this.emit();
    }
    return this.start();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.recorder) this.recorder.onstop = null;
    try { this.recorder?.stop(); } catch { /* already stopped */ }
    this.releaseStream();
    this.listeners.clear();
  }

  // --- internals ---

  private elapsedSeconds(): number {
    const now = () => (this.deps.now ? this.deps.now() : Date.now());
    if (this.state === "recording" || this.state === "requesting") {
      return Math.max(0, (now() - this.startedAt) / 1000);
    }
    if (this.startedAt && this.endedAt) {
      return Math.max(0, (this.endedAt - this.startedAt) / 1000);
    }
    return 0;
  }

  private emit(): void {
    const snapshot = this.snapshot();
    for (const listener of this.listeners) listener(snapshot);
  }

  private setState(state: MicCaptureState): void {
    this.state = state;
    this.emit();
  }

  private setError(message: string): void {
    this.problem = { message };
    this.state = "error";
    this.emit();
  }

  /** The first supported MIME type, or undefined to let the recorder choose its default. */
  private pickMimeType(): string | undefined {
    for (const candidate of MIME_CANDIDATES) {
      if (this.deps.isTypeSupported(candidate)) return candidate;
    }
    return undefined;
  }

  private async beginCapture(): Promise<boolean> {
    this.problem = undefined;
    this.take = undefined;
    this.chunks = [];
    this.level = 0;
    this.stopSettled = false;
    this.setState("requesting");

    let stream: CaptureStream;
    try {
      // Audio only: video is never requested.
      stream = await this.deps.getUserMedia({ audio: true, video: false });
    } catch (error) {
      if (this.disposed) return false;
      this.setError(explain(error));
      return false;
    }
    if (this.disposed) {
      stream.getTracks().forEach((track) => track.stop());
      return false;
    }

    this.stream = stream;
    for (const track of stream.getTracks()) {
      track.addEventListener?.("ended", this.onTrackEnded);
    }

    const mimeType = this.pickMimeType();
    let recorder: CaptureRecorder;
    try {
      recorder = this.deps.createRecorder(stream, mimeType ? { mimeType } : {});
    } catch (error) {
      this.releaseStream();
      if (this.disposed) return false;
      this.setError(explain(error));
      return false;
    }
    this.recorder = recorder;
    this.mimeType = recorder.mimeType || mimeType;

    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) this.chunks.push(e.data);
    };
    recorder.onerror = (e) => {
      const detail = e.error instanceof Error ? e.error.message : String(e.error ?? "unknown error");
      this.setError(`Recording failed: ${detail}`);
    };
    recorder.onstop = () => { void this.completeStop(); };

    if (this.deps.createLevelMeter) {
      this.meter = this.deps.createLevelMeter(stream, (peak) => {
        if (this.state === "recording") {
          this.level = Math.min(1, Math.max(0, peak));
          this.emit();
        }
      });
    }

    this.startedAt = this.deps.now ? this.deps.now() : Date.now();
    this.endedAt = 0;
    try {
      recorder.start();
    } catch (error) {
      this.releaseStream();
      if (this.disposed) return false;
      this.setError(explain(error));
      return false;
    }
    this.setState("recording");
    return true;
  }

  /**
   * Stops the recorder and resolves with the take once the recorder's onstop handler has run.
   * The handler calls completeStop(), which resolves the promise through `stopResolve`.
   */
  private finishCapture(): Promise<MicCaptureTake | undefined> {
    this.setState("stopping");
    return new Promise<MicCaptureTake | undefined>((resolve) => {
      this.stopResolve = resolve;
      const recorder = this.recorder;
      if (!recorder) {
        // No recorder to wait on; settle immediately.
        void this.completeStop();
        return;
      }
      try {
        recorder.stop();
        // If the recorder fires onstop synchronously (some fakes do), completeStop() has
        // already resolved the promise. If it never fires, we would hang; the interface
        // contract guarantees onstop, so we rely on it.
      } catch {
        // Recorder already stopped; run completion directly.
        void this.completeStop();
      }
    });
  }

  /**
   * Builds the take from the collected chunks and releases the stream.
   * Runs at most once per stop, from the recorder's onstop handler or as a fallback.
   */
  private async completeStop(): Promise<void> {
    if (this.stopSettled) return;
    this.stopSettled = true;

    this.endedAt = this.deps.now ? this.deps.now() : Date.now();
    this.releaseStream();

    const resolve = this.stopResolve;
    this.stopResolve = undefined;

    const blob = this.chunks.length > 0 ? new Blob(this.chunks, { type: this.mimeType }) : undefined;
    this.chunks = [];

    if (!blob || blob.size === 0) {
      this.take = undefined;
      if (!this.disposed) {
        this.setError("Nothing was recorded. Check the microphone and try again.");
      }
      resolve?.(undefined);
      return;
    }

    const durationSeconds = this.startedAt && this.endedAt
      ? Math.max(0, (this.endedAt - this.startedAt) / 1000)
      : 0;
    this.take = { blob, mimeType: this.mimeType ?? blob.type, durationSeconds };
    if (!this.disposed) {
      this.problem = undefined;
      this.setState("stopped");
    }
    resolve?.(this.take);
  }

  private handleDeviceLoss(): void {
    if (this.disposed) return;
    if (this.state === "recording" || this.state === "requesting") {
      if (this.recorder) this.recorder.onstop = null;
      try { this.recorder?.stop(); } catch { /* already stopped */ }
      this.releaseStream();
      this.setError("The microphone was disconnected. Plug it back in and try again.");
    }
  }

  /** Stops every track of the held stream and closes the level meter. Idempotent. */
  private releaseStream(): void {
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
    this.recorder = undefined;
    this.level = 0;
  }
}
