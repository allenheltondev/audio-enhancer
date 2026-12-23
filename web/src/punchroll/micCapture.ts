export type Track = {
  stop(): void;
  addEventListener?(type: "ended", fn: () => void): void;
  removeEventListener?(type: "ended", fn: () => void): void;
};
export type Stream = { getTracks(): Track[]; getAudioTracks(): Track[] };
export type Recorder = {
  readonly mimeType: string;
  readonly state: string;
  start(timesliceMs?: number): void;
  stop(): void;
  ondataavailable: ((e: { data: Blob }) => void) | null;
  onstop: (() => void) | null;
  onerror: ((e: { error?: unknown }) => void) | null;
};
export type Take = { blob: Blob; mimeType: string; durationSeconds: number };
export type MicState = "idle" | "requesting" | "recording" | "stopping" | "stopped" | "error";
export type MicSnapshot = {
  state: MicState;
  problem?: { message: string };
  take?: Take;
  elapsedSeconds: number;
  level: number;
  mimeType?: string;
};
export type MicDeps = {
  getUserMedia(constraints: MediaStreamConstraints): Promise<Stream>;
  createRecorder(stream: unknown, options: { mimeType?: string }): Recorder;
  isTypeSupported(mimeType: string): boolean;
  createLevelMeter?(stream: unknown, onLevel: (peak: number) => void): { close(): void };
  now?(): number;
};

// audio/mp4 is listed so Safari, which cannot record webm, is still served.
const PREFERRED_TYPES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
const TICK_MS = 250;

function describeError(err: unknown): string {
  const name = (err as { name?: string } | null)?.name;
  if (name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError") {
    return "Microphone access was denied. Allow it in your browser settings and try again.";
  }
  if (name === "NotFoundError" || name === "OverconstrainedError" || name === "DevicesNotFoundError") {
    return "No microphone was found. Connect one and try again.";
  }
  if (name === "NotReadableError" || name === "AbortError") {
    return "The microphone could not be opened. It may be in use by another app.";
  }
  return "Could not start recording from the microphone.";
}

export class MicCapture {
  private readonly deps: MicDeps;
  private state: MicState = "idle";
  private problem?: { message: string };
  private take?: Take;
  private level = 0;
  private mimeType?: string;
  private frozenElapsed = 0;
  private startedAt = 0;
  private stream?: Stream;
  private recorder?: Recorder;
  private meter?: { close(): void };
  private chunks: Blob[] = [];
  private timer?: ReturnType<typeof setInterval>;
  private listeners = new Set<(s: MicSnapshot) => void>();
  private startPromise?: Promise<boolean>;
  private stopPromise?: Promise<Take | undefined>;
  private resolveStop?: (t: Take | undefined) => void;
  private generation = 0;
  private disposed = false;
  private trackEnded = () => this.onDeviceLost();

  constructor(deps: MicDeps) {
    this.deps = deps;
  }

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

  private pickMimeType(): string | undefined {
    for (const t of PREFERRED_TYPES) {
      try {
        if (this.deps.isTypeSupported(t)) return t;
      } catch {
        /* treat as unsupported */
      }
    }
    return undefined;
  }

  start(): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    if (this.startPromise) return this.startPromise;
    if (this.state === "recording") return Promise.resolve(true);
    if (this.state === "stopping" && this.stopPromise) {
      return this.stopPromise.then(() => this.start());
    }
    const p = this.doStart().finally(() => {
      if (this.startPromise === p) this.startPromise = undefined;
    });
    this.startPromise = p;
    return p;
  }

  private async doStart(): Promise<boolean> {
    this.release();
    this.take = undefined;
    this.problem = undefined;
    this.frozenElapsed = 0;
    this.level = 0;
    this.mimeType = undefined;
    this.state = "requesting";
    const gen = ++this.generation;
    this.emit();

    let stream: Stream;
    try {
      stream = await this.deps.getUserMedia({ audio: true, video: false });
    } catch (err) {
      if (gen !== this.generation) return false;
      this.fail(describeError(err));
      return false;
    }
    if (gen !== this.generation || this.disposed) {
      this.stopStream(stream);
      return false;
    }
    this.stream = stream;

    try {
      const mimeType = this.pickMimeType();
      const recorder = this.deps.createRecorder(stream, mimeType ? { mimeType } : {});
      this.recorder = recorder;
      this.mimeType = recorder.mimeType || mimeType;
      this.chunks = [];
      recorder.ondataavailable = (e) => {
        if (this.recorder === recorder && e.data && e.data.size > 0) this.chunks.push(e.data);
      };
      recorder.onstop = () => {
        if (this.recorder === recorder) this.finishStop();
      };
      recorder.onerror = (e) => {
        if (this.recorder === recorder) this.onRecorderError(e?.error);
      };
      for (const t of stream.getAudioTracks()) t.addEventListener?.("ended", this.trackEnded);
      if (this.deps.createLevelMeter) {
        this.meter = this.deps.createLevelMeter(stream, (peak) => {
          this.level = Math.min(1, Math.max(0, Number.isFinite(peak) ? peak : 0));
          if (this.state === "recording") this.emit();
        });
      }
      this.startedAt = this.now();
      recorder.start(TICK_MS * 4);
    } catch (err) {
      this.fail(describeError(err));
      return false;
    }
    this.state = "recording";
    this.timer = setInterval(() => this.emit(), TICK_MS);
    this.emit();
    return true;
  }

  stop(): Promise<Take | undefined> {
    if (this.stopPromise) return this.stopPromise;
    if (this.state !== "recording" || !this.recorder) return Promise.resolve(undefined);
    this.frozenElapsed = Math.max(0, (this.now() - this.startedAt) / 1000);
    this.state = "stopping";
    this.clearTimer();
    this.emit();
    const p = new Promise<Take | undefined>((resolve) => {
      this.resolveStop = resolve;
    });
    this.stopPromise = p;
    try {
      this.recorder.stop();
    } catch (err) {
      this.fail(describeError(err));
    }
    return p;
  }

  private finishStop() {
    if (this.state !== "stopping") return;
    const type = this.recorder?.mimeType || this.mimeType || "audio/webm";
    const blob = new Blob(this.chunks, { type });
    const duration = this.frozenElapsed;
    this.release();
    if (blob.size === 0) {
      this.fail("Nothing was recorded. Check your microphone and try again.");
      return;
    }
    this.take = { blob, mimeType: type, durationSeconds: duration };
    this.mimeType = type;
    this.state = "stopped";
    this.settleStop(this.take);
    this.emit();
  }

  private onRecorderError(error: unknown) {
    this.fail(describeError(error));
  }

  private onDeviceLost() {
    if (this.state === "recording" || this.state === "stopping") {
      this.fail("The microphone was disconnected. Retry to record again.");
    }
  }

  private settleStop(t: Take | undefined) {
    const r = this.resolveStop;
    this.resolveStop = undefined;
    this.stopPromise = undefined;
    r?.(t);
  }

  private fail(message: string) {
    this.generation++;
    if (this.state === "recording") this.frozenElapsed = Math.max(0, (this.now() - this.startedAt) / 1000);
    this.release();
    this.level = 0;
    this.take = undefined;
    this.problem = { message };
    this.state = "error";
    this.settleStop(undefined);
    this.emit();
  }

  async discard(): Promise<void> {
    if (this.disposed) return;
    if (this.state === "idle") return;
    this.generation++;
    this.release();
    this.take = undefined;
    this.problem = undefined;
    this.frozenElapsed = 0;
    this.level = 0;
    this.mimeType = undefined;
    this.state = "idle";
    this.settleStop(undefined);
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
    this.release();
    this.settleStop(undefined);
    this.listeners.clear();
  }

  private clearTimer() {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  private stopStream(stream: Stream) {
    for (const t of stream.getTracks()) {
      try {
        t.removeEventListener?.("ended", this.trackEnded);
        t.stop();
      } catch {
        /* already stopped */
      }
    }
  }

  // Detaches handlers, stops the recorder if live, closes the meter, stops every track.
  private release() {
    this.clearTimer();
    const recorder = this.recorder;
    this.recorder = undefined;
    if (recorder) {
      recorder.ondataavailable = null;
      recorder.onstop = null;
      recorder.onerror = null;
      try {
        if (recorder.state !== "inactive") recorder.stop();
      } catch {
        /* already stopped */
      }
    }
    try {
      this.meter?.close();
    } catch {
      /* ignore */
    }
    this.meter = undefined;
    const stream = this.stream;
    this.stream = undefined;
    if (stream) this.stopStream(stream);
    this.chunks = [];
  }
}
