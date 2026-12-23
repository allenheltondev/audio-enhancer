export type Track = {
  stop(): void;
  addEventListener?(type: "ended", fn: () => void): void;
  removeEventListener?(type: "ended", fn: () => void): void;
};
export type Stream = { getTracks(): Track[]; getAudioTracks(): Track[] };
export type Take = { blob: Blob; mimeType: string; durationSeconds: number };
export type RecorderLike = {
  readonly mimeType: string;
  readonly state: string;
  start(timesliceMs?: number): void;
  stop(): void;
  ondataavailable: ((e: { data: Blob }) => void) | null;
  onstop: (() => void) | null;
  onerror: ((e: { error?: unknown }) => void) | null;
};
export type MicCaptureDeps = {
  getUserMedia(constraints: MediaStreamConstraints): Promise<Stream>;
  createRecorder(stream: unknown, options: { mimeType?: string }): RecorderLike;
  isTypeSupported(mimeType: string): boolean;
  createLevelMeter?(stream: unknown, onLevel: (peak: number) => void): { close(): void };
  now?(): number;
};
export type MicState = "idle" | "requesting" | "recording" | "stopping" | "stopped" | "error";
export type MicSnapshot = {
  state: MicState;
  problem?: { message: string };
  take?: Take;
  elapsedSeconds: number;
  level: number;
  mimeType?: string;
};

const PREFERRED_TYPES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];

const clamp01 = (n: number) => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0);

export class MicCapture {
  private state: MicState = "idle";
  private problem?: { message: string };
  private take?: Take;
  private level = 0;
  private mimeType?: string;
  private frozenElapsed = 0;
  private startedAt = 0;
  private stream?: Stream;
  private recorder?: RecorderLike;
  private meter?: { close(): void };
  private chunks: Blob[] = [];
  private listeners = new Set<(s: MicSnapshot) => void>();
  private starting?: Promise<boolean>;
  private stopping?: Promise<Take | undefined>;
  private generation = 0;
  private disposed = false;
  private endedHandler = () => this.onDeviceLost();

  constructor(private readonly deps: MicCaptureDeps) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  snapshot(): MicSnapshot {
    const elapsed = this.state === "recording" ? Math.max(0, (this.now() - this.startedAt) / 1000) : this.frozenElapsed;
    const s: MicSnapshot = { state: this.state, elapsedSeconds: elapsed, level: this.state === "recording" ? this.level : 0 };
    if (this.problem) s.problem = this.problem;
    if (this.take) s.take = this.take;
    if (this.mimeType) s.mimeType = this.mimeType;
    return s;
  }

  subscribe(listener: (s: MicSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit() {
    const s = this.snapshot();
    for (const l of [...this.listeners]) l(s);
  }

  private fail(message: string) {
    this.state = "error";
    this.problem = { message };
    this.level = 0;
    this.emit();
  }

  start(): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    if (this.starting) return this.starting;
    if (this.state === "recording") return Promise.resolve(true);
    if (this.state === "stopping") return Promise.resolve(false);
    const run = this.doStart().finally(() => {
      if (this.starting === run) this.starting = undefined;
    });
    this.starting = run;
    return run;
  }

  retry(): Promise<boolean> {
    return this.start();
  }

  private async doStart(): Promise<boolean> {
    const gen = ++this.generation;
    this.take = undefined;
    this.problem = undefined;
    this.chunks = [];
    this.frozenElapsed = 0;
    this.level = 0;
    this.mimeType = undefined;
    this.state = "requesting";
    this.emit();

    let stream: Stream;
    try {
      stream = await this.deps.getUserMedia({ audio: true, video: false });
    } catch (err) {
      if (gen !== this.generation || this.disposed) return false;
      this.fail(describeMediaError(err));
      return false;
    }
    if (gen !== this.generation || this.disposed) {
      stopTracks(stream);
      return false;
    }

    const type = PREFERRED_TYPES.find((t) => safeSupported(this.deps, t));
    let recorder: RecorderLike;
    try {
      recorder = this.deps.createRecorder(stream, type ? { mimeType: type } : {});
    } catch (err) {
      stopTracks(stream);
      this.fail(`Recording is not available in this browser${detail(err)}.`);
      return false;
    }

    this.stream = stream;
    this.recorder = recorder;
    this.mimeType = recorder.mimeType || type;
    recorder.ondataavailable = (e) => {
      if (this.recorder === recorder && e.data && e.data.size > 0) this.chunks.push(e.data);
    };
    recorder.onerror = (e) => {
      if (this.recorder === recorder) this.onRecorderFailure(`Recording failed${detail(e?.error)}.`);
    };
    for (const t of stream.getAudioTracks()) t.addEventListener?.("ended", this.endedHandler);

    try {
      recorder.start(250);
    } catch (err) {
      this.release();
      this.fail(`Recording could not start${detail(err)}.`);
      return false;
    }
    if (this.deps.createLevelMeter) {
      try {
        this.meter = this.deps.createLevelMeter(stream, (peak) => {
          if (this.state !== "recording") return;
          this.level = clamp01(peak);
          this.emit();
        });
      } catch {
        this.meter = undefined; // level display is optional
      }
    }
    this.startedAt = this.now();
    this.state = "recording";
    this.emit();
    return true;
  }

  stop(): Promise<Take | undefined> {
    if (this.stopping) return this.stopping;
    if (this.state !== "recording" || !this.recorder) return Promise.resolve(undefined);
    const recorder = this.recorder;
    this.frozenElapsed = Math.max(0, (this.now() - this.startedAt) / 1000);
    this.state = "stopping";
    this.level = 0;
    this.emit();
    const run = new Promise<Take | undefined>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve(this.finalize(recorder));
      };
      recorder.onstop = finish;
      try {
        if (recorder.state === "inactive") finish();
        else recorder.stop();
      } catch {
        finish();
      }
    }).finally(() => {
      this.stopping = undefined;
    });
    this.stopping = run;
    return run;
  }

  private finalize(recorder: RecorderLike): Take | undefined {
    if (this.recorder !== recorder) return undefined; // discarded or disposed meanwhile
    const type = recorder.mimeType || this.mimeType || "audio/webm";
    const chunks = this.chunks;
    this.chunks = [];
    this.release();
    const blob = new Blob(chunks, { type });
    if (blob.size === 0) {
      this.fail("Nothing was recorded. Check your microphone and try again.");
      return undefined;
    }
    this.mimeType = type;
    this.take = { blob, mimeType: type, durationSeconds: this.frozenElapsed };
    this.state = "stopped";
    this.emit();
    return this.take;
  }

  async discard(): Promise<void> {
    if (this.disposed) return;
    if (this.state === "idle") return;
    this.generation++;
    this.abortRecorder();
    this.release();
    this.chunks = [];
    this.take = undefined;
    this.problem = undefined;
    this.frozenElapsed = 0;
    this.level = 0;
    this.mimeType = undefined;
    this.state = "idle";
    this.emit();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.generation++;
    this.abortRecorder();
    this.release();
    this.chunks = [];
    this.level = 0;
    this.listeners.clear();
  }

  private abortRecorder() {
    const r = this.recorder;
    if (!r) return;
    r.ondataavailable = null;
    r.onerror = null;
    r.onstop = null;
    try {
      if (r.state !== "inactive") r.stop();
    } catch {
      // already stopped
    }
  }

  private release() {
    try {
      this.meter?.close();
    } catch {
      // ignore
    }
    this.meter = undefined;
    if (this.stream) {
      for (const t of this.stream.getAudioTracks()) t.removeEventListener?.("ended", this.endedHandler);
      stopTracks(this.stream);
    }
    this.stream = undefined;
    this.recorder = undefined;
  }

  private onDeviceLost() {
    this.onRecorderFailure("The microphone was disconnected.");
  }

  private onRecorderFailure(message: string) {
    if (this.state !== "recording") return;
    this.frozenElapsed = Math.max(0, (this.now() - this.startedAt) / 1000);
    this.abortRecorder();
    this.chunks = [];
    this.release();
    this.fail(message);
  }
}

function stopTracks(stream: Stream) {
  const tracks = new Set([...stream.getTracks(), ...stream.getAudioTracks()]);
  for (const t of tracks) {
    try {
      t.stop();
    } catch {
      // ignore
    }
  }
}

function safeSupported(deps: MicCaptureDeps, type: string): boolean {
  try {
    return deps.isTypeSupported(type);
  } catch {
    return false;
  }
}

function detail(err: unknown): string {
  const m = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return m ? ` (${m})` : "";
}

function describeMediaError(err: unknown): string {
  const name = (err as { name?: string } | undefined)?.name;
  if (name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError")
    return "Microphone access was denied. Allow it in your browser settings, then try again.";
  if (name === "NotFoundError" || name === "OverconstrainedError")
    return "No microphone was found. Connect one and try again.";
  if (name === "NotReadableError") return "The microphone is in use by another application.";
  return `The microphone could not be opened${detail(err)}.`;
}
