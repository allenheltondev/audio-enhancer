export interface Track {
  stop(): void;
  addEventListener?(type: "ended", fn: () => void): void;
  removeEventListener?(type: "ended", fn: () => void): void;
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
export interface Take {
  blob: Blob;
  mimeType: string;
  durationSeconds: number;
}
export interface MicCaptureSnapshot {
  state: "idle" | "requesting" | "recording" | "stopping" | "stopped" | "error";
  problem?: { message: string };
  take?: Take;
  elapsedSeconds: number;
  level: number;
  mimeType?: string;
}

/** Preferred container formats, in order. */
export const CAPTURE_MIME_TYPES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];

const TICK_MS = 250;

export class MicCapture {
  private state: MicCaptureSnapshot["state"] = "idle";
  private problem?: { message: string };
  private take?: Take;
  private level = 0;
  private mimeType?: string;
  private elapsed = 0;
  private startedAt = 0;
  private listeners = new Set<(s: MicCaptureSnapshot) => void>();
  private stream?: CaptureStream;
  private recorder?: CaptureRecorder;
  private meter?: { close(): void };
  private chunks: Blob[] = [];
  private timer?: ReturnType<typeof setInterval>;
  private starting?: Promise<boolean>;
  private stopping?: Promise<Take | undefined>;
  private generation = 0;
  private disposed = false;
  private cached?: MicCaptureSnapshot;

  constructor(private readonly deps: MicCaptureDeps) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  snapshot(): MicCaptureSnapshot {
    const elapsedSeconds = this.state === "recording" ? Math.max(0, (this.now() - this.startedAt) / 1000) : this.elapsed;
    const s: MicCaptureSnapshot = { state: this.state, elapsedSeconds, level: this.level };
    if (this.problem) s.problem = this.problem;
    if (this.take) s.take = this.take;
    if (this.mimeType) s.mimeType = this.mimeType;
    return s;
  }

  subscribe(listener: (s: MicCaptureSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const s = this.snapshot();
    for (const l of [...this.listeners]) l(s);
  }

  start(): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    if (this.starting) return this.starting;
    if (this.state === "recording") return Promise.resolve(true);
    if (this.state === "stopping") return Promise.resolve(false);
    const p = this.open().finally(() => {
      if (this.starting === p) this.starting = undefined;
    });
    this.starting = p;
    return p;
  }

  private fail(message: string): false {
    this.release();
    this.chunks = [];
    this.take = undefined;
    this.level = 0;
    this.elapsed = 0;
    this.state = "error";
    this.problem = { message };
    this.emit();
    return false;
  }

  private async open(): Promise<boolean> {
    const gen = ++this.generation;
    this.take = undefined;
    this.problem = undefined;
    this.level = 0;
    this.elapsed = 0;
    this.chunks = [];
    this.state = "requesting";
    this.emit();

    let stream: CaptureStream;
    try {
      stream = await this.deps.getUserMedia({ audio: true, video: false });
    } catch (err) {
      if (gen !== this.generation) return false;
      return this.fail(denialMessage(err));
    }
    if (gen !== this.generation || this.disposed) {
      stopTracks(stream);
      return false;
    }
    if (stream.getAudioTracks().length === 0) {
      stopTracks(stream);
      return this.fail("No microphone was found. Connect one and try again.");
    }
    this.stream = stream;

    const mimeType = CAPTURE_MIME_TYPES.find((t) => safe(() => this.deps.isTypeSupported(t)));
    let recorder: CaptureRecorder;
    try {
      recorder = this.deps.createRecorder(stream, mimeType ? { mimeType } : {});
    } catch {
      return this.fail("This browser could not start recording audio.");
    }
    this.recorder = recorder;
    this.mimeType = recorder.mimeType || mimeType;
    recorder.ondataavailable = (e) => {
      if (this.recorder === recorder && e.data && e.data.size > 0) this.chunks.push(e.data);
    };
    recorder.onerror = () => {
      if (this.recorder === recorder && this.state === "recording") {
        this.interrupt("Recording failed. Try again.");
      }
    };
    for (const t of stream.getAudioTracks()) t.addEventListener?.("ended", this.onTrackEnded);

    try {
      recorder.start(1000);
    } catch {
      return this.fail("This browser could not start recording audio.");
    }
    if (this.deps.createLevelMeter) {
      try {
        this.meter = this.deps.createLevelMeter(stream, (peak) => {
          if (this.state !== "recording") return;
          this.level = Math.min(1, Math.max(0, Number.isFinite(peak) ? peak : 0));
          this.emit();
        });
      } catch {
        this.meter = undefined; // metering is optional
      }
    }
    this.startedAt = this.now();
    this.state = "recording";
    this.timer = setInterval(() => this.emit(), TICK_MS);
    this.emit();
    return true;
  }

  private onTrackEnded = (): void => {
    if (this.state === "recording") this.interrupt("The microphone was disconnected.");
  };

  /** Abort an in-progress recording because of a device or recorder failure. */
  private interrupt(message: string): void {
    const recorder = this.recorder;
    this.detachRecorder();
    if (recorder) safe(() => recorder.stop());
    this.fail(message);
  }

  stop(): Promise<Take | undefined> {
    if (this.stopping) return this.stopping;
    if (this.state !== "recording" || !this.recorder) return Promise.resolve(undefined);
    const recorder = this.recorder;
    const duration = Math.max(0, (this.now() - this.startedAt) / 1000);
    this.elapsed = duration;
    this.state = "stopping";
    this.stopTimer();
    this.emit();
    const p = new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      recorder.onstop = finish;
      try {
        if (recorder.state === "inactive") finish();
        else recorder.stop();
      } catch {
        finish();
      }
    }).then((): Take | undefined => {
      if (this.recorder !== recorder) return undefined; // discarded or disposed meanwhile
      const mimeType = recorder.mimeType || this.mimeType || "audio/webm";
      const blob = new Blob(this.chunks, { type: mimeType });
      this.detachRecorder();
      this.release();
      this.chunks = [];
      this.level = 0;
      if (blob.size === 0) {
        this.fail("Nothing was recorded. Check your microphone and try again.");
        return undefined;
      }
      this.take = { blob, mimeType, durationSeconds: duration };
      this.mimeType = mimeType;
      this.state = "stopped";
      this.emit();
      return this.take;
    }).finally(() => {
      this.stopping = undefined;
    });
    this.stopping = p;
    return p;
  }

  async discard(): Promise<void> {
    if (this.state === "idle" && !this.starting) return;
    this.generation++; // cancels a pending permission request
    this.starting = undefined;
    const recorder = this.recorder;
    this.detachRecorder();
    if (recorder) safe(() => recorder.stop());
    this.release();
    this.chunks = [];
    this.take = undefined;
    this.problem = undefined;
    this.level = 0;
    this.elapsed = 0;
    this.mimeType = undefined;
    this.state = "idle";
    this.emit();
  }

  async retry(): Promise<boolean> {
    await this.discard();
    return this.start();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.generation++;
    const recorder = this.recorder;
    this.detachRecorder();
    if (recorder) safe(() => recorder.stop());
    this.release();
    this.chunks = [];
    this.listeners.clear();
  }

  private stopTimer(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  private detachRecorder(): void {
    const recorder = this.recorder;
    if (recorder) {
      recorder.ondataavailable = null;
      recorder.onerror = null;
      recorder.onstop = null;
    }
    this.recorder = undefined;
    this.stopTimer();
  }

  /** Close the level meter and stop every track of the held stream. */
  private release(): void {
    this.stopTimer();
    const meter = this.meter;
    this.meter = undefined;
    if (meter) safe(() => meter.close());
    const stream = this.stream;
    this.stream = undefined;
    if (stream) {
      for (const t of stream.getAudioTracks()) safe(() => t.removeEventListener?.("ended", this.onTrackEnded));
      stopTracks(stream);
    }
  }
}

function stopTracks(stream: CaptureStream): void {
  for (const t of stream.getTracks()) safe(() => t.stop());
}

function safe<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

function denialMessage(err: unknown): string {
  const name = (err as { name?: string } | null)?.name;
  if (name === "NotFoundError" || name === "OverconstrainedError") {
    return "No microphone was found. Connect one and try again.";
  }
  if (name === "NotReadableError") return "The microphone is in use by another app.";
  return "Microphone access was denied. Allow it in your browser settings and try again.";
}
