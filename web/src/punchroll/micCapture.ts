// One microphone take at a time, for punch and roll. Framework-free: the browser's media APIs are
// handed in (see browserMic.ts), so it runs against a fake device in tests.
//
// The microphone is opened only by start() and retry(), and released as soon as the take ends: on
// stop, discard, device loss, any failure, and dispose(). Refusals and failures are reported in the
// snapshot, never thrown.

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

export interface LevelMeter { close(): void }

export interface MicCaptureDeps {
  getUserMedia(constraints: MediaStreamConstraints): Promise<CaptureStream>;
  createRecorder(stream: unknown, options: { mimeType?: string }): CaptureRecorder;
  isTypeSupported(mimeType: string): boolean;
  createLevelMeter?(stream: unknown, onLevel: (peak: number) => void): LevelMeter;
  /** Milliseconds, for the elapsed time. */
  now?(): number;
}

export type CaptureState = "idle" | "requesting" | "recording" | "stopping" | "stopped" | "error";

export interface Take { blob: Blob; mimeType: string; durationSeconds: number }

export interface CaptureSnapshot {
  state: CaptureState;
  problem?: { message: string };
  /** The finished take. After a device is lost mid-take, what was recorded until then. */
  take?: Take;
  elapsedSeconds: number;
  /** Input peak, 0 to 1, while recording. */
  level: number;
  mimeType?: string;
}

/**
 * Formats to ask the recorder for, best first. MP4 leads because the upload API accepts it and does
 * not accept WebM or Ogg. When none is supported the recorder picks its own.
 */
export const PREFERRED_TYPES = [
  "audio/mp4;codecs=mp4a.40.2", "audio/mp4", "audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus",
];

/** The microphone raw, as the recorder opens it: processing would change the voice before enhancement. */
const CONSTRAINTS: MediaStreamConstraints = {
  audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
  video: false,
};

/** The recorder hands over data this often, so little is lost if the device goes away. */
const TIMESLICE_MS = 1000;
/** Subscribers hear of the elapsed time this often while recording. */
const TICK_MS = 250;

const LOST = "The microphone was disconnected or stopped working. Check it, then try again.";
const EMPTY = "Nothing was recorded. Check the microphone, then try again.";

function explain(error: unknown): string {
  const name = (error as { name?: unknown } | undefined)?.name;
  if (name === "NotAllowedError" || name === "SecurityError") return "The browser is blocking the microphone for this site. Allow it from the address bar, then try again.";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "No microphone was found. Plug one in, then try again.";
  if (name === "NotReadableError") return "The microphone is in use by another app, or the system is not letting the browser use it. Close the other app, then try again.";
  const message = (error as { message?: unknown } | undefined)?.message;
  return `Recording could not start: ${typeof message === "string" && message ? message : String(error)}`;
}

/** An open microphone and what has been recorded from it. */
interface Session {
  stream: CaptureStream;
  recorder?: CaptureRecorder;
  meter?: LevelMeter;
  ticker?: ReturnType<typeof setInterval>;
  chunks: Blob[];
  /** The format asked for; undefined when the recorder chose. */
  requested?: string;
  startedAt: number;
  onEnded: () => void;
  /** Why the take ended, when it was not stopped on purpose. */
  failure?: string;
  /** Set once the take is ending: resolves when the recorder has handed over everything. */
  ended?: Promise<Take | undefined>;
  resolve?: (take: Take | undefined) => void;
}

export class MicCapture {
  #deps: MicCaptureDeps;
  #listeners = new Set<(snapshot: CaptureSnapshot) => void>();
  #state: CaptureState = "idle";
  #problem?: string;
  #take?: Take;
  #elapsed = 0;
  #level = 0;
  #mimeType?: string;
  #session?: Session;
  /** The request for the microphone in flight. Replaced or cleared to abandon it. */
  #request?: { started?: Promise<boolean> };
  #disposed = false;

  constructor(deps: MicCaptureDeps) {
    this.#deps = deps;
  }

  snapshot(): CaptureSnapshot {
    const session = this.#session;
    return {
      state: this.#state,
      ...(this.#problem ? { problem: { message: this.#problem } } : {}),
      ...(this.#take ? { take: this.#take } : {}),
      elapsedSeconds: this.#state === "recording" && session ? this.#since(session.startedAt) : this.#elapsed,
      level: this.#level,
      ...(this.#mimeType ? { mimeType: this.#mimeType } : {}),
    };
  }

  /** Calls `listener` on every change. Returns the way to unsubscribe. */
  subscribe(listener: (snapshot: CaptureSnapshot) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  /**
   * Asks for the microphone and starts a new take, replacing any finished one. Resolves true once
   * recording. Calling it again meanwhile opens nothing more.
   */
  start(): Promise<boolean> {
    if (this.#disposed || this.#state === "stopping") return Promise.resolve(false);
    if (this.#state === "recording") return Promise.resolve(true);
    if (this.#state === "requesting" && this.#request?.started) return this.#request.started;
    this.#clear("requesting");
    const request: { started?: Promise<boolean> } = {};
    this.#request = request;
    request.started = this.#open(request);
    this.#emit();
    return request.started;
  }

  /**
   * Ends the take and resolves with it, or with undefined when nothing was captured. Once a take has
   * ended, resolves with that same take. While the microphone is still being asked for, cancels.
   */
  stop(): Promise<Take | undefined> {
    if (this.#state === "requesting") {
      this.#clear("idle");
      this.#emit();
    }
    const session = this.#session;
    return session ? this.#end(session) : Promise.resolve(this.#take);
  }

  /** Throws away the take, finished or in progress, and releases the microphone. */
  discard(): Promise<void> {
    if (!this.#disposed) this.#reset();
    return Promise.resolve();
  }

  /** Discards whatever there is and starts over. */
  retry(): Promise<boolean> {
    if (this.#state === "requesting") return this.start();
    if (!this.#disposed) this.#reset();
    return this.start();
  }

  /** Releases the microphone for good. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#listeners.clear();
    this.#reset();
  }

  async #open(request: object): Promise<boolean> {
    let stream: CaptureStream | undefined;
    try {
      stream = await this.#deps.getUserMedia(CONSTRAINTS);
      // Stopped, discarded or disposed while the browser was asking: hand the microphone straight back.
      if (this.#request !== request) {
        stream.getTracks().forEach((track) => track.stop());
        return false;
      }
      if (stream.getAudioTracks().length === 0) throw Object.assign(new Error("no audio input"), { name: "NotFoundError" });
      this.#record(stream);
      return true;
    } catch (error) {
      if (this.#request !== request) return false;
      if (this.#session) this.#release(this.#session);
      else stream?.getTracks().forEach((track) => track.stop());
      this.#clear("error");
      this.#problem = explain(error);
      this.#emit();
      return false;
    }
  }

  #record(stream: CaptureStream): void {
    const session: Session = {
      stream, chunks: [], startedAt: 0,
      onEnded: () => {
        if (this.#session === session) void this.#end(session, LOST);
      },
    };
    this.#session = session;
    stream.getAudioTracks().forEach((track) => track.addEventListener?.("ended", session.onEnded));

    const preferred = PREFERRED_TYPES.find((type) => this.#deps.isTypeSupported(type));
    try {
      this.#begin(session, preferred);
    } catch (error) {
      // A browser can claim a format and then refuse it: let the recorder choose instead.
      if (preferred === undefined) throw error;
      this.#begin(session, undefined);
    }

    session.startedAt = this.#now();
    this.#request = undefined;
    this.#state = "recording";
    this.#mimeType = session.recorder!.mimeType || session.requested;
    session.ticker = setInterval(() => this.#emit(), TICK_MS);
    try {
      session.meter = this.#deps.createLevelMeter?.(stream, (peak) => {
        if (this.#session !== session || this.#state !== "recording") return;
        this.#level = peak > 0 ? Math.min(1, peak) : 0;
        this.#emit();
      });
    } catch {
      // No meter: the take matters more than the level display.
    }
    this.#emit();
  }

  #begin(session: Session, mimeType: string | undefined): void {
    const recorder = this.#deps.createRecorder(session.stream, mimeType === undefined ? {} : { mimeType });
    recorder.ondataavailable = ({ data }) => { if (data.size > 0) session.chunks.push(data); };
    recorder.onerror = () => { if (this.#session === session) void this.#end(session, LOST); };
    recorder.onstop = () => {
      // Stopping on its own, unasked, is what a recorder does when its device goes away.
      if (!session.ended) session.failure = LOST;
      this.#finish(session);
    };
    recorder.start(TIMESLICE_MS);
    session.recorder = recorder;
    session.requested = mimeType;
  }

  /** Asks the recorder to stop; the take is put together in #finish once it has. */
  #end(session: Session, failure?: string): Promise<Take | undefined> {
    if (session.ended) return session.ended;
    this.#freeze(session);
    session.failure = failure;
    const ended = new Promise<Take | undefined>((resolve) => { session.resolve = resolve; });
    session.ended = ended;
    this.#state = "stopping";
    this.#emit();
    if (this.#session !== session) return ended; // a subscriber discarded it
    const recorder = session.recorder!;
    try {
      // Already inactive means it stopped by itself and its last events are queued: let them run first.
      if (recorder.state === "inactive") setTimeout(() => this.#finish(session), 0);
      else recorder.stop();
    } catch {
      this.#finish(session);
    }
    return ended;
  }

  #finish(session: Session): void {
    if (this.#session !== session) return;
    this.#freeze(session);
    const mimeType = session.recorder?.mimeType || session.chunks[0]?.type || session.requested || "";
    const blob = new Blob(session.chunks, { type: mimeType });
    this.#release(session);
    const take = blob.size > 0 ? { blob, mimeType, durationSeconds: this.#elapsed } : undefined;
    this.#take = take;
    this.#mimeType = take ? mimeType || undefined : undefined;
    if (session.failure) {
      this.#state = "error";
      this.#problem = take ? `${session.failure} What was recorded until then is kept.` : session.failure;
    } else {
      this.#state = take ? "stopped" : "error";
      this.#problem = take ? undefined : EMPTY;
    }
    this.#emit();
    session.resolve?.(take);
  }

  /** Fixes the elapsed time and stops the meter and clock, the first time a take ends. */
  #freeze(session: Session): void {
    if (this.#state === "recording") this.#elapsed = this.#since(session.startedAt);
    this.#level = 0;
    clearInterval(session.ticker);
    const meter = session.meter;
    session.meter = undefined;
    try { meter?.close(); } catch { /* already closed */ }
  }

  /** Lets go of everything the session holds: recorder, meter, clock and every track of the stream. */
  #release(session: Session): void {
    this.#session = undefined;
    this.#freeze(session);
    const recorder = session.recorder;
    if (recorder) {
      recorder.ondataavailable = null;
      recorder.onstop = null;
      recorder.onerror = null;
      try { if (recorder.state !== "inactive") recorder.stop(); } catch { /* already stopped */ }
    }
    session.stream.getAudioTracks().forEach((track) => track.removeEventListener?.("ended", session.onEnded));
    session.stream.getTracks().forEach((track) => track.stop());
  }

  /** Back to nothing captured, releasing any open microphone and abandoning any request for one. */
  #clear(state: CaptureState): void {
    this.#request = undefined;
    const session = this.#session;
    if (session) this.#release(session);
    this.#state = state;
    this.#problem = undefined;
    this.#take = undefined;
    this.#mimeType = undefined;
    this.#elapsed = 0;
    this.#level = 0;
    session?.resolve?.(undefined);
  }

  #reset(): void {
    this.#clear("idle");
    this.#emit();
  }

  #since(startedAt: number): number {
    return Math.max(0, (this.#now() - startedAt) / 1000);
  }

  #now(): number {
    return this.#deps.now ? this.#deps.now() : performance.now();
  }

  #emit(): void {
    for (const listener of this.#listeners) listener(this.snapshot());
  }
}
