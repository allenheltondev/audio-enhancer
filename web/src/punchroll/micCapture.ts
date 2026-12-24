// One microphone take at a time for punch and roll, with no framework and no browser globals: the
// microphone, the recorder and the level meter are handed in (browserDeps.ts has the real ones).
//
// Nothing touches the microphone until start() or retry(). The stream is held only while a take is
// being recorded: stopping, discarding, a failure and dispose() all release every track. Refusals
// and failures are not thrown; they show up as state "error" with a problem to read.

export type CaptureState = "idle" | "requesting" | "recording" | "stopping" | "stopped" | "error";

export interface CaptureTake { blob: Blob; mimeType: string; durationSeconds: number }

export interface CaptureSnapshot {
  state: CaptureState;
  /** Why there is no take, or why the one there is ended early. */
  problem?: { message: string };
  take?: CaptureTake;
  elapsedSeconds: number;
  /** Input peak, 0 to 1, while recording. */
  level: number;
  mimeType?: string;
}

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
  ondataavailable: ((event: { data: Blob }) => void) | null;
  onstop: (() => void) | null;
  onerror: ((event: { error?: unknown }) => void) | null;
}

export interface CaptureDeps {
  getUserMedia(constraints: MediaStreamConstraints): Promise<CaptureStream>;
  createRecorder(stream: unknown, options: { mimeType?: string }): CaptureRecorder;
  isTypeSupported(mimeType: string): boolean;
  createLevelMeter?(stream: unknown, onLevel: (peak: number) => void): { close(): void };
  /** Milliseconds. */
  now?(): number;
}

/** In order of preference; when none is supported the recorder picks its own. */
const MIME_TYPES = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"];
/** Audio arrives this often, so most of a take is in hand if the recorder fails. */
const TIMESLICE_MS = 1000;
/** How often subscribers hear the elapsed time while recording. */
const TICK_MS = 200;

/** Raw, like the full recorder: the browser's processing changes the voice before enhancement gets it. */
const CONSTRAINTS: MediaStreamConstraints = {
  audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
  video: false,
};

const EMPTY = "Nothing was recorded. Check the microphone, then try again.";
const NO_MICROPHONE = "No microphone was found. Plug one in, then try again.";

function explain(error: unknown): string {
  const { name, message } = (error ?? {}) as { name?: string; message?: string };
  if (name === "NotAllowedError" || name === "SecurityError") return "The browser is blocking the microphone for this site. Allow it from the address bar, then try again.";
  if (name === "NotFoundError" || name === "OverconstrainedError") return NO_MICROPHONE;
  if (name === "NotReadableError") return "The microphone is in use by another app, or the system is not letting the browser use it. Close the other app, then try again.";
  return `Recording could not start: ${message || String(error)}`;
}

/** Everything belonging to one start(). Once it is no longer the current one, its events are ignored. */
interface Attempt {
  started(ok: boolean): void;
  starting: Promise<boolean>;
  tracks: CaptureTrack[];
  recorder?: CaptureRecorder;
  meter?: { close(): void };
  timer?: ReturnType<typeof setInterval>;
  onEnded?: () => void;
  /** The type asked of the recorder, if any. */
  requested?: string;
  chunks: Blob[];
  startedAt: number;
  /** Why the take ended, when the user did not end it. */
  failure?: string;
  stopping?: Promise<CaptureTake | undefined>;
  stopped?: (take: CaptureTake | undefined) => void;
}

export class MicCapture {
  private readonly deps: CaptureDeps;
  private readonly listeners = new Set<(snapshot: CaptureSnapshot) => void>();
  private state: CaptureState = "idle";
  private problem?: string;
  private take?: CaptureTake;
  private elapsed = 0;
  private level = 0;
  private mimeType?: string;
  private attempt?: Attempt;
  private disposed = false;

  constructor(deps: CaptureDeps) {
    this.deps = deps;
  }

  snapshot(): CaptureSnapshot {
    const live = this.state === "recording" && this.attempt;
    return {
      state: this.state,
      ...(this.problem ? { problem: { message: this.problem } } : {}),
      ...(this.take ? { take: this.take } : {}),
      elapsedSeconds: live ? this.secondsSince(live.startedAt) : this.elapsed,
      level: this.level,
      ...(this.mimeType ? { mimeType: this.mimeType } : {}),
    };
  }

  /** Calls `listener` on every change. Returns the way to stop listening. */
  subscribe(listener: (snapshot: CaptureSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Opens the microphone and records. Resolves false if that was refused, failed or was called off. */
  start(): Promise<boolean> {
    if (this.disposed || this.state === "stopping") return Promise.resolve(false);
    if (this.state === "recording") return Promise.resolve(true);
    if (this.state === "requesting") return this.attempt!.starting;
    let started!: (ok: boolean) => void;
    const starting = new Promise<boolean>((resolve) => { started = resolve; });
    const attempt: Attempt = { started, starting, tracks: [], chunks: [], startedAt: 0 };
    this.reset("requesting");
    this.attempt = attempt;
    this.emit();
    void this.open(attempt);
    return starting;
  }

  /** Ends the take. Resolves undefined when there is none, including when nothing was captured. */
  stop(): Promise<CaptureTake | undefined> {
    const attempt = this.attempt;
    if (this.state === "requesting") {
      this.cancel();
      this.emit();
    } else if (attempt && this.state === "recording") {
      return this.end(attempt);
    } else if (attempt?.stopping) {
      return attempt.stopping;
    }
    return Promise.resolve(this.take);
  }

  /** Throws away the take, or the one being recorded, and releases the microphone. */
  discard(): Promise<void> {
    if (!this.disposed && this.state !== "idle") {
      this.cancel();
      this.emit();
    }
    return Promise.resolve();
  }

  /** Discards whatever there is and records again. */
  retry(): Promise<boolean> {
    if (this.state === "requesting") return this.start();
    void this.discard();
    return this.start();
  }

  /** Releases everything, for good. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancel();
    this.listeners.clear();
  }

  private async open(attempt: Attempt): Promise<void> {
    try {
      const stream = await this.deps.getUserMedia(CONSTRAINTS);
      attempt.tracks = stream.getTracks();
      // Called off while the browser was asking: the stream arrives anyway, and is closed.
      if (this.attempt !== attempt) return this.release(attempt);
      const audio = stream.getAudioTracks();
      if (audio.length === 0) return this.fail(attempt, NO_MICROPHONE);
      this.record(attempt, stream);
      attempt.onEnded = () => this.lose(attempt, "The microphone was disconnected.");
      for (const track of audio) track.addEventListener?.("ended", attempt.onEnded);
      attempt.meter = this.meter(attempt, stream);
      attempt.timer = setInterval(() => this.emit(), TICK_MS);
      this.state = "recording";
      this.mimeType = attempt.recorder!.mimeType || attempt.requested;
      attempt.started(true);
      this.emit();
    } catch (error) {
      if (this.attempt === attempt) this.fail(attempt, explain(error));
    }
  }

  /** Makes and starts a recorder in the first type that works, ending with the recorder's own choice. */
  private record(attempt: Attempt, stream: CaptureStream): void {
    const types = [...MIME_TYPES.filter((type) => this.deps.isTypeSupported(type)), undefined];
    for (const type of types) {
      try {
        const recorder = this.deps.createRecorder(stream, type ? { mimeType: type } : {});
        recorder.ondataavailable = ({ data }) => { if (this.attempt === attempt && data.size > 0) attempt.chunks.push(data); };
        recorder.onstop = () => {
          if (this.attempt !== attempt) return;
          if (this.state === "recording") this.lose(attempt, "Recording stopped unexpectedly. The microphone may have been disconnected.", true);
          else this.finish(attempt);
        };
        recorder.onerror = ({ error }) => {
          if (this.attempt !== attempt) return;
          const reason = (error as { message?: string } | undefined)?.message;
          this.lose(attempt, `Recording failed${reason ? `: ${reason}` : "."}`, true);
        };
        attempt.startedAt = this.now();
        recorder.start(TIMESLICE_MS);
        attempt.recorder = recorder;
        attempt.requested = type;
        return;
      } catch (error) {
        // isTypeSupported can say yes to a type the recorder then refuses.
        if (type === undefined) throw error;
      }
    }
  }

  private meter(attempt: Attempt, stream: CaptureStream): { close(): void } | undefined {
    try {
      return this.deps.createLevelMeter?.(stream, (peak) => {
        if (this.attempt !== attempt || (this.state !== "requesting" && this.state !== "recording")) return;
        this.level = Number.isFinite(peak) ? Math.min(1, Math.max(0, peak)) : 0;
        if (this.state === "recording") this.emit();
      });
    } catch {
      return undefined; // The meter is only a meter: record without it.
    }
  }

  /** Asks the recorder to stop; the take is put together once it has handed over the last audio. */
  private end(attempt: Attempt): Promise<CaptureTake | undefined> {
    const stopping = new Promise<CaptureTake | undefined>((resolve) => { attempt.stopped = resolve; });
    attempt.stopping = stopping;
    this.elapsed = this.secondsSince(attempt.startedAt);
    this.state = "stopping";
    this.quiet(attempt);
    this.emit();
    if (this.attempt !== attempt) return stopping;
    try {
      // An inactive recorder has stopped by itself and its onstop is on the way.
      if (attempt.recorder!.state !== "inactive") attempt.recorder!.stop();
    } catch {
      this.finish(attempt);
    }
    return stopping;
  }

  /** The take ended without being asked to. What was captured is kept. */
  private lose(attempt: Attempt, reason: string, now = false): void {
    if (this.attempt !== attempt) return;
    attempt.failure ??= reason;
    if (now) {
      if (this.state === "recording") this.elapsed = this.secondsSince(attempt.startedAt);
      this.finish(attempt);
    } else if (this.state === "recording") {
      void this.end(attempt);
    }
  }

  private finish(attempt: Attempt): void {
    const mimeType = attempt.recorder?.mimeType || attempt.chunks[0]?.type || attempt.requested || "";
    const blob = new Blob(attempt.chunks, { type: mimeType });
    this.release(attempt);
    this.attempt = undefined;
    this.level = 0;
    this.mimeType = mimeType || undefined;
    if (blob.size === 0) {
      this.state = "error";
      this.problem = attempt.failure ?? EMPTY;
    } else {
      this.take = { blob, mimeType, durationSeconds: this.elapsed };
      this.state = attempt.failure ? "error" : "stopped";
      this.problem = attempt.failure && `${attempt.failure} What was recorded before that is kept.`;
    }
    attempt.stopped?.(this.take);
    this.emit();
  }

  private fail(attempt: Attempt, message: string): void {
    this.release(attempt);
    this.reset("error");
    this.problem = message;
    attempt.started(false);
    this.emit();
  }

  /** Drops the current attempt and any take, and goes back to idle. */
  private cancel(): void {
    const attempt = this.attempt;
    this.reset("idle");
    if (!attempt) return;
    this.release(attempt);
    attempt.started(false);
    attempt.stopped?.(undefined);
  }

  private reset(state: CaptureState): void {
    this.attempt = undefined;
    this.state = state;
    this.problem = undefined;
    this.take = undefined;
    this.mimeType = undefined;
    this.elapsed = 0;
    this.level = 0;
  }

  /** Stops the clock and the meter. */
  private quiet(attempt: Attempt): void {
    clearInterval(attempt.timer);
    this.level = 0;
    const meter = attempt.meter;
    attempt.meter = undefined;
    try { meter?.close(); } catch { /* already closed */ }
  }

  /** Lets go of the recorder and every track of the stream. Safe to repeat. */
  private release(attempt: Attempt): void {
    this.quiet(attempt);
    const recorder = attempt.recorder;
    if (recorder) {
      recorder.ondataavailable = recorder.onstop = recorder.onerror = null;
      try { if (recorder.state !== "inactive") recorder.stop(); } catch { /* the device is gone */ }
    }
    for (const track of attempt.tracks) {
      if (attempt.onEnded) track.removeEventListener?.("ended", attempt.onEnded);
      track.stop();
    }
    attempt.tracks = [];
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : performance.now();
  }

  private secondsSince(start: number): number {
    return Math.max(0, (this.now() - start) / 1000);
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener(this.snapshot());
  }
}
