export type Track = {
  stop(): void;
  addEventListener?(type: "ended", fn: () => void): void;
  removeEventListener?(type: "ended", fn: () => void): void;
};

export type MicStream = { getTracks(): Track[]; getAudioTracks(): Track[] };

export type MicRecorder = {
  readonly mimeType: string;
  readonly state: string;
  start(timesliceMs?: number): void;
  stop(): void;
  ondataavailable: ((e: { data: Blob }) => void) | null;
  onstop: (() => void) | null;
  onerror: ((e: { error?: unknown }) => void) | null;
};

export type MicTake = { blob: Blob; mimeType: string; durationSeconds: number };

export type MicCaptureDeps = {
  getUserMedia(constraints: MediaStreamConstraints): Promise<MicStream>;
  createRecorder(stream: unknown, options: { mimeType?: string }): MicRecorder;
  isTypeSupported(mimeType: string): boolean;
  createLevelMeter?(stream: unknown, onLevel: (peak: number) => void): { close(): void };
  now?(): number;
};

export type MicCaptureState = "idle" | "requesting" | "recording" | "stopping" | "stopped" | "error";

export type MicCaptureSnapshot = {
  state: MicCaptureState;
  problem?: { message: string };
  take?: MicTake;
  elapsedSeconds: number;
  level: number;
  mimeType?: string;
};

const CANDIDATE_TYPES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
const TICK_MS = 250;

export class MicCapture {
  private state: MicCaptureState = "idle";
  private problem?: { message: string };
  private take?: MicTake;
  private level = 0;
  private mimeType?: string;
  private frozenElapsed = 0;
  private startedAt = 0;

  private stream?: MicStream;
  private recorder?: MicRecorder;
  private meter?: { close(): void };
  private chunks: Blob[] = [];
  private timer?: ReturnType<typeof setInterval>;
  private listeners = new Set<(s: MicCaptureSnapshot) => void>();
  private generation = 0;
  private disposed = false;
  private startPromise?: Promise<boolean>;
  private stopPromise?: Promise<MicTake | undefined>;
  private endedHandler = () => this.onTrackEnded();

  constructor(private readonly deps: MicCaptureDeps) {}

  snapshot(): MicCaptureSnapshot {
    const snap: MicCaptureSnapshot = {
      state: this.state,
      elapsedSeconds: this.state === "recording" ? this.liveElapsed() : this.frozenElapsed,
      level: this.state === "recording" ? this.level : 0,
    };
    if (this.problem) snap.problem = this.problem;
    if (this.take) snap.take = this.take;
    if (this.mimeType) snap.mimeType = this.mimeType;
    return snap;
  }

  subscribe(listener: (s: MicCaptureSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  start(): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    if (this.state === "requesting" && this.startPromise) return this.startPromise;
    if (this.state === "recording") return Promise.resolve(true);
    if (this.state === "stopping") return Promise.resolve(false);
    const promise = this.doStart();
    this.startPromise = promise;
    return promise;
  }

  stop(): Promise<MicTake | undefined> {
    if (this.state === "stopping" && this.stopPromise) return this.stopPromise;
    if (this.state !== "recording" || !this.recorder) return Promise.resolve(undefined);
    this.stopPromise = this.doStop(this.recorder);
    return this.stopPromise;
  }

  async discard(): Promise<void> {
    if (this.disposed) return;
    this.generation++;
    this.teardown();
    this.take = undefined;
    this.problem = undefined;
    this.mimeType = undefined;
    this.level = 0;
    this.frozenElapsed = 0;
    this.state = "idle";
    this.emit();
  }

  async retry(): Promise<boolean> {
    if (this.disposed) return false;
    if (this.state === "requesting" || this.state === "recording") return this.start();
    await this.discard();
    return this.start();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.generation++;
    this.teardown();
    this.listeners.clear();
  }

  private async doStart(): Promise<boolean> {
    const gen = ++this.generation;
    this.take = undefined;
    this.problem = undefined;
    this.level = 0;
    this.frozenElapsed = 0;
    this.mimeType = undefined;
    this.state = "requesting";
    this.emit();

    let stream: MicStream;
    try {
      stream = await this.deps.getUserMedia({ audio: true, video: false });
    } catch (error) {
      if (gen !== this.generation) return false;
      return this.fail(permissionMessage(error));
    }
    if (gen !== this.generation) {
      stopAll(stream);
      return false;
    }
    this.stream = stream;

    let recorder: MicRecorder;
    try {
      const mimeType = this.negotiateType();
      recorder = this.deps.createRecorder(stream, mimeType ? { mimeType } : {});
      this.chunks = [];
      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) this.chunks.push(e.data);
      };
      recorder.onerror = (e) => {
        if (this.recorder === recorder && this.state === "recording") {
          this.teardown();
          this.fail(`Recording failed: ${errorText(e.error)}`);
        }
      };
      this.recorder = recorder;
      this.startedAt = this.now();
      recorder.start(1000);
    } catch (error) {
      this.teardown();
      return this.fail(`Could not start recording: ${errorText(error)}`);
    }
    this.mimeType = recorder.mimeType || undefined;

    for (const track of stream.getAudioTracks()) track.addEventListener?.("ended", this.endedHandler);
    if (this.deps.createLevelMeter) {
      try {
        this.meter = this.deps.createLevelMeter(stream, (peak) => {
          if (this.state !== "recording") return;
          this.level = clamp01(peak);
          this.emit();
        });
      } catch {
        this.meter = undefined;
      }
    }
    this.state = "recording";
    this.timer = setInterval(() => this.emit(), TICK_MS);
    this.emit();
    return true;
  }

  private doStop(recorder: MicRecorder): Promise<MicTake | undefined> {
    this.state = "stopping";
    this.frozenElapsed = this.liveElapsed();
    this.level = 0;
    this.emit();
    const gen = this.generation;
    return new Promise<MicTake | undefined>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        if (gen !== this.generation) return resolve(undefined);
        const mimeType = recorder.mimeType || this.mimeType || this.chunks[0]?.type || "";
        const blob = new Blob(this.chunks, mimeType ? { type: mimeType } : {});
        this.teardown();
        if (blob.size === 0) {
          this.fail("Nothing was recorded. Check your microphone and try again.");
          return resolve(undefined);
        }
        this.take = { blob, mimeType, durationSeconds: this.frozenElapsed };
        this.state = "stopped";
        this.emit();
        resolve(this.take);
      };
      recorder.onstop = finish;
      try {
        if (recorder.state === "inactive") finish();
        else recorder.stop();
      } catch {
        finish();
      }
    });
  }

  private onTrackEnded() {
    if (this.state !== "recording" || !this.recorder) return;
    const recorder = this.recorder;
    void this.stop().then(() => {
      if (this.recorder === recorder || this.disposed) return;
      const message = "The microphone was disconnected.";
      if (this.state === "error") this.problem = { message: `${message} Nothing was recorded.` };
      else if (this.state === "stopped") this.problem = { message: `${message} Recording was cut short.` };
      this.emit();
    });
  }

  private negotiateType(): string | undefined {
    for (const type of CANDIDATE_TYPES) {
      try {
        if (this.deps.isTypeSupported(type)) return type;
      } catch {
        // treat as unsupported
      }
    }
    return undefined;
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private liveElapsed(): number {
    return Math.max(0, (this.now() - this.startedAt) / 1000);
  }

  private fail(message: string): false {
    this.state = "error";
    this.problem = { message };
    this.level = 0;
    this.emit();
    return false;
  }

  /** Stops the recorder, meter, timer and every track. Safe to call repeatedly. */
  private teardown() {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
    const recorder = this.recorder;
    this.recorder = undefined;
    if (recorder) {
      recorder.ondataavailable = null;
      recorder.onerror = null;
      try {
        if (recorder.state !== "inactive") recorder.stop();
      } catch {
        // already stopped
      }
      recorder.onstop = null;
    }
    try {
      this.meter?.close();
    } catch {
      // ignore
    }
    this.meter = undefined;
    const stream = this.stream;
    this.stream = undefined;
    if (stream) {
      for (const track of stream.getAudioTracks()) track.removeEventListener?.("ended", this.endedHandler);
      stopAll(stream);
    }
    this.chunks = [];
  }

  private emit() {
    if (this.disposed) return;
    const snap = this.snapshot();
    for (const listener of [...this.listeners]) listener(snap);
  }
}

function stopAll(stream: MicStream) {
  const tracks = new Set<Track>([...stream.getTracks(), ...stream.getAudioTracks()]);
  for (const track of tracks) {
    try {
      track.stop();
    } catch {
      // ignore
    }
  }
}

function clamp01(n: number) {
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0;
}

function errorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error) return error;
  return "unknown error";
}

function permissionMessage(error: unknown): string {
  const name = (error as { name?: string } | null)?.name;
  if (name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError")
    return "Microphone access was denied. Allow it in your browser settings, then try again.";
  if (name === "NotFoundError" || name === "OverconstrainedError")
    return "No microphone was found. Connect one and try again.";
  if (name === "NotReadableError") return "The microphone is in use by another app or unavailable.";
  return `Could not access the microphone: ${errorText(error)}`;
}
