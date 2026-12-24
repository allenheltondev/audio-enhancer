// Captures one microphone take at a time, with no framework and no browser globals: everything it
// touches is handed in (see browserCapture.ts for the real ones), so it can be run on a fake device.
//
// The microphone is asked for only by start() and retry(), and every track is stopped as soon as
// the take ends, fails or is thrown away: nothing stays open between takes.

export interface CaptureTrack {
  stop(): void;
  addEventListener?(type: "ended", fn: () => void): void;
  removeEventListener?(type: "ended", fn: () => void): void;
}

export interface CaptureStream {
  getTracks(): CaptureTrack[];
  getAudioTracks(): CaptureTrack[];
}

/** The part of MediaRecorder that capture uses. */
export interface CaptureRecorder {
  readonly mimeType: string;
  readonly state: string;
  start(timesliceMs?: number): void;
  stop(): void;
  ondataavailable: ((e: { data: Blob }) => void) | null;
  onstop: (() => void) | null;
  onerror: ((e: { error?: unknown }) => void) | null;
}

export interface CaptureDeps {
  getUserMedia(constraints: MediaStreamConstraints): Promise<CaptureStream>;
  createRecorder(stream: unknown, options: { mimeType?: string }): CaptureRecorder;
  isTypeSupported(mimeType: string): boolean;
  createLevelMeter?(stream: unknown, onLevel: (peak: number) => void): { close(): void };
  /** Milliseconds. */
  now?(): number;
}

export type CaptureState = "idle" | "requesting" | "recording" | "stopping" | "stopped" | "error";

export interface CaptureTake {
  blob: Blob;
  mimeType: string;
  durationSeconds: number;
}

export interface CaptureSnapshot {
  state: CaptureState;
  /** What went wrong, when state is "error". */
  problem?: { message: string };
  /** The finished take. A take cut short by a failure is kept here too, beside the problem. */
  take?: CaptureTake;
  elapsedSeconds: number;
  /** The input's latest peak, 0 to 1, while recording. */
  level: number;
  mimeType?: string;
}

/** Recording formats in order of preference. When none is supported the recorder picks its own. */
const MIME_TYPES = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"];
/** How often the recorder hands over audio, which also keeps the elapsed time moving. */
const TIMESLICE_MS = 1000;

// Raw, as the recorder page opens it: the browser's processing changes the voice before enhancement gets it.
const CONSTRAINTS: MediaStreamConstraints = {
  audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
  video: false,
};

const EMPTY = "Nothing was recorded. Check the microphone, then try again.";
const DISCONNECTED = "The microphone was disconnected. Plug it in, then try again.";
const INTERRUPTED = "Recording stopped unexpectedly. Check the microphone, then try again.";

function explain(error: unknown): string {
  const { name, message } = (error ?? {}) as { name?: unknown; message?: unknown };
  if (name === "NotAllowedError" || name === "SecurityError") return "The browser is blocking the microphone for this site. Allow it from the address bar, then try again.";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "No microphone was found. Plug one in, then try again.";
  if (name === "NotReadableError") return "The microphone is in use by another app, or the system is not letting the browser use it. Close the other app, then try again.";
  return `The microphone could not be opened: ${typeof message === "string" && message ? message : String(error)}`;
}

function stopTracks(stream: CaptureStream): void {
  for (const track of stream.getTracks()) {
    try { track.stop(); } catch { /* already gone: the others still have to be stopped */ }
  }
}

/** One attempt at a take, from asking for the microphone to the recorder handing over the audio. */
interface Session {
  stream?: CaptureStream;
  recorder?: CaptureRecorder;
  meter?: { close(): void };
  requestedType?: string;
  chunks: Blob[];
  startedAt: number;
  /** The take was ended from here (stop or a failure), so the recorder stopping is expected. */
  halted: boolean;
  failure?: string;
  onEnded(): void;
  started: Promise<boolean>;
  settleStarted(ok: boolean): void;
  done: Promise<CaptureTake | undefined>;
  settleDone(take: CaptureTake | undefined): void;
}

export class MicCapture {
  private state: CaptureState = "idle";
  private problem?: string;
  private take?: CaptureTake;
  private elapsed = 0;
  private level = 0;
  private mimeType?: string;
  /** The attempt in progress; undefined once its audio is in, or it was abandoned. */
  private session?: Session;
  private disposed = false;
  private readonly listeners = new Set<(s: CaptureSnapshot) => void>();

  constructor(private readonly deps: CaptureDeps) {}

  snapshot(): CaptureSnapshot {
    return {
      state: this.state,
      ...(this.problem ? { problem: { message: this.problem } } : {}),
      ...(this.take ? { take: this.take } : {}),
      elapsedSeconds: this.state === "recording" && this.session ? this.secondsSince(this.session.startedAt) : this.elapsed,
      level: this.level,
      ...(this.mimeType ? { mimeType: this.mimeType } : {}),
    };
  }

  subscribe(listener: (s: CaptureSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /**
   * Opens the microphone and starts a new take, replacing the last one. Resolves false when there is
   * no recording: the reason is in the snapshot, unless the request was canceled. Calling it again
   * while requesting or recording changes nothing, and so does calling it while a take is stopping.
   */
  start(): Promise<boolean> {
    if (this.disposed || this.state === "stopping") return Promise.resolve(false);
    if (this.session && (this.state === "requesting" || this.state === "recording")) return this.session.started;
    this.abandon();
    const session = this.newSession();
    this.session = session;
    this.reset("requesting");
    this.emit();
    void this.open(session).then(session.settleStarted);
    return session.started;
  }

  /** Ends the take. Resolves with it, or with undefined when nothing was recorded. */
  stop(): Promise<CaptureTake | undefined> {
    const session = this.session;
    if (this.state === "requesting") {
      void this.discard();
      return Promise.resolve(undefined);
    }
    // Already ending (a second stop, or a failure whose audio is still arriving), or already over.
    if (!session || this.state !== "recording") return session ? session.done : Promise.resolve(this.take);
    this.freeze(session);
    this.state = "stopping";
    this.emit();
    this.halt(session);
    return session.done;
  }

  /** Throws away the take, in progress or finished, and releases the microphone. */
  discard(): Promise<void> {
    if (this.disposed || (this.state === "idle" && !this.session)) return Promise.resolve();
    this.abandon();
    this.reset("idle");
    this.emit();
    return Promise.resolve();
  }

  /** Discards and starts again. */
  retry(): Promise<boolean> {
    // Still waiting for the microphone: there is nothing to throw away yet.
    if (this.state === "requesting" && this.session) return this.session.started;
    this.abandon();
    this.reset("idle");
    return this.start();
  }

  /** Releases everything for good. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.abandon();
    this.reset("idle");
    this.listeners.clear();
  }

  private async open(session: Session): Promise<boolean> {
    if (this.session !== session) return false; // a listener canceled it already
    try {
      const stream = await this.deps.getUserMedia(CONSTRAINTS);
      // Canceled while the browser was asking: the microphone that arrives must not stay open.
      if (this.session !== session) { stopTracks(stream); return false; }
      session.stream = stream;
      const tracks = stream.getAudioTracks();
      if (tracks.length === 0) throw { name: "NotFoundError" };
      for (const track of tracks) track.addEventListener?.("ended", session.onEnded);
      const recorder = this.createRecorder(session, stream);
      session.recorder = recorder;
      recorder.ondataavailable = ({ data }) => {
        if (this.session !== session || data.size === 0) return;
        session.chunks.push(data);
        if (this.state === "recording") this.emit();
      };
      recorder.onstop = () => this.finish(session);
      recorder.onerror = ({ error }) => {
        const message = (error as { message?: string } | undefined)?.message;
        this.fail(session, message ? `Recording failed: ${message}` : INTERRUPTED);
      };
      recorder.start(TIMESLICE_MS);
      session.startedAt = this.now();
      this.mimeType = recorder.mimeType || session.requestedType;
    } catch (error) {
      if (this.session !== session) return false;
      this.abandon();
      this.reset("error");
      this.problem = explain(error);
      this.emit();
      return false;
    }
    try {
      session.meter = this.deps.createLevelMeter?.(session.stream, (peak) => {
        if (this.session !== session || this.state !== "recording") return;
        this.level = peak > 0 ? Math.min(1, peak) : 0;
        this.emit();
      });
    } catch { /* no meter: recording still works */ }
    this.state = "recording";
    this.emit();
    return true;
  }

  private createRecorder(session: Session, stream: CaptureStream): CaptureRecorder {
    const mimeType = MIME_TYPES.find((type) => {
      try { return this.deps.isTypeSupported(type); } catch { return false; }
    });
    if (mimeType) {
      try {
        const recorder = this.deps.createRecorder(stream, { mimeType });
        session.requestedType = mimeType;
        return recorder;
      } catch { /* claimed but refused: the recorder's own choice is better than no take */ }
    }
    return this.deps.createRecorder(stream, {});
  }

  /** The device went away or the recorder broke: report it now, and keep whatever audio still arrives. */
  private fail(session: Session, message: string): void {
    if (this.session !== session || session.failure) return;
    session.failure = message;
    if (this.state === "recording") this.freeze(session);
    this.state = "error";
    this.problem = message;
    this.halt(session);
    this.emit();
  }

  /** Stops the recorder, which hands over the rest of the audio through finish(), and the microphone. */
  private halt(session: Session): void {
    if (this.session !== session) return; // abandoned by a listener, or already finished
    session.halted = true;
    try {
      // An inactive recorder has stopped by itself, and its stop event is on the way.
      if (session.recorder!.state !== "inactive") session.recorder!.stop();
    } catch {
      this.finish(session); // no stop event is coming: make the take from what arrived
    }
    this.release(session);
  }

  /** The recorder has stopped and all of its audio is in. */
  private finish(session: Session): void {
    if (this.session !== session) return;
    if (!session.halted) {
      this.freeze(session);
      session.failure = INTERRUPTED;
    }
    this.session = undefined;
    this.release(session);
    const mimeType = session.recorder!.mimeType || session.chunks[0]?.type || session.requestedType || "";
    const blob = new Blob(session.chunks, { type: mimeType });
    this.take = blob.size > 0 ? { blob, mimeType, durationSeconds: this.elapsed } : undefined;
    this.mimeType = mimeType || undefined;
    this.problem = session.failure ?? (this.take ? undefined : EMPTY);
    this.state = this.problem ? "error" : "stopped";
    session.settleDone(this.take);
    this.emit();
  }

  /** Drops the attempt in progress, if any, along with its audio. */
  private abandon(): void {
    const session = this.session;
    if (!session) return;
    this.session = undefined;
    const recorder = session.recorder;
    if (recorder) {
      recorder.ondataavailable = recorder.onstop = recorder.onerror = null;
      try { if (recorder.state !== "inactive") recorder.stop(); } catch { /* nothing left to stop */ }
    }
    this.release(session);
    session.settleStarted(false);
    session.settleDone(undefined);
  }

  /** Lets go of the microphone and the meter. Safe to repeat. */
  private release(session: Session): void {
    const { stream, meter } = session;
    session.stream = session.meter = undefined;
    try { meter?.close(); } catch { /* the tracks still have to be stopped */ }
    if (!stream) return;
    for (const track of stream.getAudioTracks()) track.removeEventListener?.("ended", session.onEnded);
    stopTracks(stream);
  }

  private newSession(): Session {
    let settleStarted!: Session["settleStarted"];
    let settleDone!: Session["settleDone"];
    const session: Session = {
      chunks: [],
      startedAt: 0,
      halted: false,
      onEnded: () => this.fail(session, DISCONNECTED),
      started: new Promise((resolve) => { settleStarted = resolve; }),
      done: new Promise((resolve) => { settleDone = resolve; }),
      settleStarted: (ok) => settleStarted(ok),
      settleDone: (take) => settleDone(take),
    };
    return session;
  }

  private reset(state: CaptureState): void {
    this.state = state;
    this.problem = undefined;
    this.take = undefined;
    this.mimeType = undefined;
    this.elapsed = 0;
    this.level = 0;
  }

  /** Fixes the elapsed time at the moment the take ends. */
  private freeze(session: Session): void {
    this.elapsed = this.secondsSince(session.startedAt);
    this.level = 0;
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : performance.now();
  }

  private secondsSince(startedAt: number): number {
    return Math.max(0, (this.now() - startedAt) / 1000);
  }

  private emit(): void {
    for (const listener of this.listeners) listener(this.snapshot());
  }
}
