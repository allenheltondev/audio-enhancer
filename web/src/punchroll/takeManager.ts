// Takes for punch-and-roll recording: one pass of the read per take, each with its own trim
// window and upload status, so a narration can be recorded in several attempts and the best
// one kept. Framework-free (no React, no DOM): the recorder page drives this class, and
// takeManager.test.ts covers it.
//
// Lead-in and cue audio never belong to a take: completeTake subtracts them from the recorded
// duration, so durationSeconds and the trim window ([0, durationSeconds]) cover only the read
// itself. A reload (serialize/deserialize) restores takes, selection and trims; a take caught
// mid-recording or mid-upload comes back as interrupted or failed, never uploaded.
//
// Takes are live objects: a reference kept from list() or beginTake() reflects later changes.
// Selection changes only through select() and through discarding the selected take; an upload
// finishing never moves it.

export type TakeStatus = "recording" | "interrupted" | "local" | "uploading" | "uploaded" | "failed";

export interface Take {
  id: string;
  name: string;
  status: TakeStatus;
  mimeType?: string;
  durationSeconds: number;
  trimStartSeconds: number;
  trimEndSeconds: number;
  error?: string;
}

export interface TakeManagerDeps {
  /** Uploads a take. Called with the live take when its upload starts. */
  upload: (take: Take) => Promise<void>;
  createId?: () => string;
}

/** What the recorder reports when a take stops recording. */
export interface CompleteTakeInput {
  /** Length of the whole capture, lead-in and cue included. */
  recordedDurationSeconds: number;
  leadInSeconds?: number;
  cueSeconds?: number;
  mimeType?: string;
}

/** A take that already exists (for example restored from the recorder's store). */
export interface AddTakeInput {
  name?: string;
  durationSeconds: number;
  mimeType?: string;
}

/** A duration in seconds: finite and never negative. */
const seconds = (value: number): number => (Number.isFinite(value) ? Math.max(0, value) : 0);

/** A trim position kept inside [0, duration]; NaN counts as 0. */
const clampSeconds = (value: number, duration: number): number => {
  if (Number.isNaN(value)) return 0;
  return Math.max(0, Math.min(duration, value));
};

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

let idCounter = 0;
/** Unique ids when the caller does not supply createId. */
const defaultCreateId = (): string => {
  idCounter += 1;
  return `take-${Date.now().toString(36)}-${idCounter.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
};

export class TakeManager {
  private readonly upload: (take: Take) => Promise<void>;
  private readonly createId: () => string;
  private readonly takes = new Map<string, Take>();
  /** Take id -> the promise of its in-flight upload. */
  private readonly uploads = new Map<string, Promise<Take>>();
  private selectedId: string | undefined;
  private created = 0;

  constructor(deps: TakeManagerDeps) {
    this.upload = deps.upload;
    this.createId = deps.createId ?? defaultCreateId;
  }

  /** Starts a take recording. It is not selectable or uploadable until completeTake. */
  beginTake(name?: string): Take {
    const take: Take = {
      id: this.newId(),
      name: name ?? this.nextName(),
      status: "recording",
      durationSeconds: 0,
      trimStartSeconds: 0,
      trimEndSeconds: 0,
    };
    this.takes.set(take.id, take);
    return take;
  }

  /**
   * Stops a take recording. Lead-in and cue seconds are excluded from durationSeconds and
   * from the default trim window, which is the whole take: [0, durationSeconds].
   */
  completeTake(id: string, input: CompleteTakeInput): Take {
    const take = this.require(id);
    if (take.status !== "recording") throw new Error(`Take "${take.name}" is ${take.status}, not recording.`);
    const duration = seconds(input.recordedDurationSeconds - seconds(input.leadInSeconds ?? 0) - seconds(input.cueSeconds ?? 0));
    take.status = "local";
    take.durationSeconds = duration;
    take.trimStartSeconds = 0;
    take.trimEndSeconds = duration;
    if (input.mimeType !== undefined) take.mimeType = input.mimeType;
    delete take.error;
    return take;
  }

  /** Marks a recording take as interrupted: the capture stopped before it was completed. */
  interruptTake(id: string): Take {
    const take = this.require(id);
    if (take.status !== "recording") throw new Error(`Take "${take.name}" is ${take.status}, not recording.`);
    take.status = "interrupted";
    return take;
  }

  /** Adds a take that was recorded outside this manager, ready to trim and upload. */
  addTake(input: AddTakeInput): Take {
    const duration = seconds(input.durationSeconds);
    const take: Take = {
      id: this.newId(),
      name: input.name ?? this.nextName(),
      status: "local",
      durationSeconds: duration,
      trimStartSeconds: 0,
      trimEndSeconds: duration,
    };
    if (input.mimeType !== undefined) take.mimeType = input.mimeType;
    this.takes.set(take.id, take);
    return take;
  }

  /** All takes, in the order they were added. The takes are live references. */
  list(): Take[] {
    return [...this.takes.values()];
  }

  /** The selected take, or undefined when there is none. */
  selected(): Take | undefined {
    return this.selectedId === undefined ? undefined : this.takes.get(this.selectedId);
  }

  /** Selects a take. Recording and interrupted takes cannot be selected. */
  select(id: string): Take {
    const take = this.require(id);
    if (take.status === "recording" || take.status === "interrupted") {
      throw new Error(`Take "${take.name}" is ${take.status} and cannot be selected.`);
    }
    this.selectedId = id;
    return take;
  }

  rename(id: string, name: string): Take {
    const take = this.require(id);
    take.name = name;
    return take;
  }

  /**
   * Sets the trim window, both ends clamped to [0, durationSeconds]. When the start would
   * fall after the end the two are swapped, so the window between them is kept.
   */
  setTrim(id: string, startSeconds: number, endSeconds: number): Take {
    const take = this.require(id);
    let start = clampSeconds(startSeconds, take.durationSeconds);
    let end = clampSeconds(endSeconds, take.durationSeconds);
    if (start > end) [start, end] = [end, start];
    take.trimStartSeconds = start;
    take.trimEndSeconds = end;
    return take;
  }

  /**
   * Removes a take. If it was selected the selection clears. An upload still in flight
   * finishes without touching the manager: the discard is not undone.
   */
  discard(id: string): void {
    this.require(id);
    this.takes.delete(id);
    this.uploads.delete(id);
    if (this.selectedId === id) this.selectedId = undefined;
  }

  /**
   * Uploads a take once: a second call while the upload runs returns the same promise, and
   * an uploaded or failed take is returned as it is (retryUpload re-uploads a failed take).
   * Resolves with the take in its new state — uploaded, or failed with error set when the
   * upload failed. Rejects only for an unknown id or a recording/interrupted take.
   */
  uploadTake(id: string): Promise<Take> {
    const take = this.takes.get(id);
    if (!take) return Promise.reject(new Error(`Unknown take "${id}".`));
    if (take.status === "recording" || take.status === "interrupted") {
      return Promise.reject(new Error(`Take "${take.name}" is ${take.status} and cannot be uploaded.`));
    }
    const inFlight = this.uploads.get(id);
    if (inFlight) return inFlight;
    if (take.status !== "local") return Promise.resolve(take);
    return this.startUpload(take);
  }

  /**
   * Uploads a take again: a failed take loses its error and is uploaded, a local take is
   * uploaded like uploadTake, an uploaded take is returned as it is. Rejects only for an
   * unknown id or a recording/interrupted take.
   */
  retryUpload(id: string): Promise<Take> {
    const take = this.takes.get(id);
    if (!take) return Promise.reject(new Error(`Unknown take "${id}".`));
    if (take.status === "recording" || take.status === "interrupted") {
      return Promise.reject(new Error(`Take "${take.name}" is ${take.status} and cannot be uploaded.`));
    }
    const inFlight = this.uploads.get(id);
    if (inFlight) return inFlight;
    if (take.status === "uploading" || take.status === "uploaded") return Promise.resolve(take);
    return this.startUpload(take);
  }

  /**
   * The manager as JSON, for reloading. A take uploading or recording now is written as
   * failed or interrupted: an upload that had not finished never comes back uploaded.
   */
  serialize(): string {
    const takes = this.list().map((take) => {
      const copy = { ...take };
      if (copy.status === "uploading") copy.status = "failed";
      else if (copy.status === "recording") copy.status = "interrupted";
      return copy;
    });
    return JSON.stringify({ takes, selectedId: this.selectedId });
  }

  /** Restores a manager from serialize()'s JSON, with fresh deps for future uploads. */
  static deserialize(json: string, deps: TakeManagerDeps): TakeManager {
    const parsed = JSON.parse(json) as { takes?: Take[]; selectedId?: string } | null;
    const data: { takes?: Take[]; selectedId?: string } = parsed ?? {};
    const manager = new TakeManager(deps);
    for (const raw of Array.isArray(data.takes) ? data.takes : []) {
      const take: Take = {
        id: raw.id,
        name: raw.name,
        status: raw.status,
        durationSeconds: raw.durationSeconds ?? 0,
        trimStartSeconds: raw.trimStartSeconds ?? 0,
        trimEndSeconds: raw.trimEndSeconds ?? raw.durationSeconds ?? 0,
      };
      if (raw.mimeType !== undefined) take.mimeType = raw.mimeType;
      if (raw.error !== undefined) take.error = raw.error;
      // Same rule as serialize, for JSON written by hand or by an older version.
      if (take.status === "uploading") take.status = "failed";
      else if (take.status === "recording") take.status = "interrupted";
      manager.takes.set(take.id, take);
    }
    manager.created = manager.takes.size;
    const selected = data.selectedId === undefined ? undefined : manager.takes.get(data.selectedId);
    if (selected && selected.status !== "recording" && selected.status !== "interrupted") {
      manager.selectedId = selected.id;
    }
    return manager;
  }

  private startUpload(take: Take): Promise<Take> {
    take.status = "uploading";
    delete take.error;
    // The upload itself runs in a microtask, so the in-flight entry below is in place
    // before the deps' code can call back into the manager.
    const promise: Promise<Take> = Promise.resolve()
      .then(() => this.upload(take))
      .then(
        () => {
          if (this.isCurrentUpload(take, promise)) take.status = "uploaded";
          return take;
        },
        (err: unknown) => {
          if (this.isCurrentUpload(take, promise)) {
            take.status = "failed";
            take.error = errorMessage(err);
          }
          return take;
        },
      );
    this.uploads.set(take.id, promise);
    void promise.then(() => {
      if (this.uploads.get(take.id) === promise) this.uploads.delete(take.id);
    });
    return promise;
  }

  /**
   * Whether the upload settling now is still this take's current one: the take was not
   * discarded, is still uploading, and no newer upload replaced this promise. A late
   * completion that fails the check changes nothing — in particular never the selection.
   */
  private isCurrentUpload(take: Take, promise: Promise<Take>): boolean {
    return this.takes.get(take.id) === take && take.status === "uploading" && this.uploads.get(take.id) === promise;
  }

  private require(id: string): Take {
    const take = this.takes.get(id);
    if (!take) throw new Error(`Unknown take "${id}".`);
    return take;
  }

  private newId(): string {
    const id = this.createId();
    if (!this.takes.has(id)) return id;
    for (let suffix = 2; ; suffix++) {
      const candidate = `${id}-${suffix}`;
      if (!this.takes.has(candidate)) return candidate;
    }
  }

  private nextName(): string {
    this.created += 1;
    return `Take ${this.created}`;
  }
}
