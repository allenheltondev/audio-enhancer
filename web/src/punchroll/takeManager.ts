// Takes for punch-and-roll recording: a take is one recorded pass, named, with its own duration, trim
// window and upload status. Pure TypeScript: no React, no DOM. Unit tested in takeManager.test.ts.
//
// A take starts "recording" (beginTake) and ends "local" (completeTake) or "interrupted" (interruptTake,
// when the pass breaks off). Recording and interrupted takes cannot be selected or uploaded. Local takes
// upload through the deps' upload function: "uploading" while it runs, then "uploaded", or "failed" with
// the error when it rejects — retryUpload tries again. Asking to upload the same take twice uploads it
// once.
//
// Times are take time. A recorded pass can carry a rehearsal lead-in at its head and cue audio at its
// tail; completeTake subtracts both from the recorded duration, so durationSeconds and the default trim
// window cover only the performed take, and setTrim clamps to [0, durationSeconds].
//
// serialize() writes the takes, the selection and the trims as JSON for a reload. A take still recording
// or uploading comes back as "interrupted" or "failed" — its outcome is unknown after a reload, never
// "uploaded". An upload that finishes late only ever updates its own take: it does not move the
// selection, and a take discarded mid-upload stays discarded.

export type TakeStatus = "recording" | "interrupted" | "local" | "uploading" | "uploaded" | "failed";

export interface Take {
  id: string;
  name: string;
  status: TakeStatus;
  mimeType?: string;
  /** The take's own length: the recorded pass without its lead-in and cue seconds. */
  durationSeconds: number;
  trimStartSeconds: number;
  trimEndSeconds: number;
  /** Why the last upload failed, while status is "failed". */
  error?: string;
}

export interface TakeManagerDeps {
  /** Stores one take. Resolves when it is stored, rejects with the reason when it is not. */
  upload(take: Take): Promise<void>;
  /** Makes take ids; time-and-random ids when absent. */
  createId?: () => string;
}

export interface CompleteTakeOptions {
  /** The whole recorded pass, lead-in and cue included. */
  recordedDurationSeconds: number;
  /** Rehearsal lead-in at the head of the pass; not part of the take. */
  leadInSeconds?: number;
  /** Cue audio at the tail of the pass; not part of the take. */
  cueSeconds?: number;
  mimeType?: string;
}

export interface AddTakeOptions {
  name?: string;
  durationSeconds: number;
  mimeType?: string;
}

/** A take id, or the take itself, whose id is used. */
export type TakeRef = string | Take;

const STATUSES: readonly TakeStatus[] = ["recording", "interrupted", "local", "uploading", "uploaded", "failed"];

/** Seconds as a finite non-negative number; anything else counts as 0. */
const seconds = (value: number | undefined): number =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;

const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value));

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The status a take reloads with: a pass or an upload in progress has an unknown outcome. */
function restoredStatus(status: TakeStatus): TakeStatus {
  if (status === "uploading") return "failed";
  if (status === "recording") return "interrupted";
  return status;
}

export class TakeManager {
  private readonly deps: TakeManagerDeps;
  private readonly createId: () => string;
  private readonly takes = new Map<string, Take>();
  private readonly inflight = new Map<string, Promise<Take>>();
  private selectedId: string | undefined;

  constructor(deps: TakeManagerDeps) {
    this.deps = deps;
    let n = 0;
    this.createId =
      deps.createId ?? (() => `take-${Date.now().toString(36)}-${(++n).toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
  }

  /** Starts a take recording. It cannot be selected or uploaded until completeTake ends it. */
  beginTake(name?: string): Take {
    const take: Take = {
      id: this.createId(),
      name: name ?? `Take ${this.takes.size + 1}`,
      status: "recording",
      durationSeconds: 0,
      trimStartSeconds: 0,
      trimEndSeconds: 0,
    };
    this.takes.set(take.id, take);
    return take;
  }

  /**
   * Ends a recording take. The lead-in and cue seconds come off the recorded pass, so the take's
   * duration and its default trim window cover only what was performed.
   */
  completeTake(ref: TakeRef, options: CompleteTakeOptions): Take {
    const take = this.require(ref);
    if (take.status !== "recording") return take;
    const duration = Math.max(
      0,
      seconds(options.recordedDurationSeconds) - seconds(options.leadInSeconds) - seconds(options.cueSeconds),
    );
    take.durationSeconds = duration;
    take.trimStartSeconds = 0;
    take.trimEndSeconds = duration;
    if (options.mimeType !== undefined) take.mimeType = options.mimeType;
    take.status = "local";
    return take;
  }

  /** Breaks off a recording take. What was captured stays listed as "interrupted" and cannot be used. */
  interruptTake(ref: TakeRef): Take {
    const take = this.require(ref);
    if (take.status === "recording") take.status = "interrupted";
    return take;
  }

  /** Lists a take that already exists — a finished pass or a recovered recording — ready to use. */
  addTake(options: AddTakeOptions): Take {
    const duration = seconds(options.durationSeconds);
    const take: Take = {
      id: this.createId(),
      name: options.name ?? `Take ${this.takes.size + 1}`,
      status: "local",
      durationSeconds: duration,
      trimStartSeconds: 0,
      trimEndSeconds: duration,
      ...(options.mimeType !== undefined ? { mimeType: options.mimeType } : {}),
    };
    this.takes.set(take.id, take);
    return take;
  }

  /** Every take, in the order the takes were begun or added. */
  list(): Take[] {
    return [...this.takes.values()];
  }

  /** The selected take, when one is selected. */
  selected(): Take | undefined {
    return this.selectedId === undefined ? undefined : this.takes.get(this.selectedId);
  }

  /** Selects a take. Recording and interrupted takes cannot be selected. */
  select(ref: TakeRef): Take {
    const take = this.require(ref);
    if (take.status === "recording" || take.status === "interrupted") {
      throw new Error(`Cannot select take "${take.id}": it is ${take.status}.`);
    }
    this.selectedId = take.id;
    return take;
  }

  rename(ref: TakeRef, name: string): Take {
    const take = this.require(ref);
    take.name = name;
    return take;
  }

  /** Sets the trim window, clamped to the take's own duration. */
  setTrim(ref: TakeRef, startSeconds: number, endSeconds: number): Take {
    const take = this.require(ref);
    take.trimStartSeconds = clamp(seconds(startSeconds), 0, take.durationSeconds);
    take.trimEndSeconds = clamp(seconds(endSeconds), 0, take.durationSeconds);
    return take;
  }

  /**
   * Removes a take. Discarding one that is uploading does not cancel the upload, but its completion
   * later does not bring the take back.
   */
  discard(ref: TakeRef): void {
    const take = this.require(ref);
    this.takes.delete(take.id);
    if (this.selectedId === take.id) this.selectedId = undefined;
  }

  /**
   * Uploads a local take. Asking again while the upload runs, or once it has finished, does not upload
   * a second time; a failed take is uploaded again with retryUpload. Resolves with the take in its new
   * state — "uploaded", or "failed" with the error when the upload rejected.
   */
  async uploadTake(ref: TakeRef): Promise<Take> {
    const take = this.require(ref);
    this.requireUploadable(take);
    const running = this.inflight.get(take.id);
    if (running) return running;
    if (take.status === "uploaded" || take.status === "failed") return take;
    return this.startUpload(take);
  }

  /** Uploads a take again after a failure. */
  async retryUpload(ref: TakeRef): Promise<Take> {
    const take = this.require(ref);
    this.requireUploadable(take);
    const running = this.inflight.get(take.id);
    if (running) return running;
    if (take.status === "uploaded") return take;
    return this.startUpload(take);
  }

  /**
   * The takes, the selection and the trims as JSON, for a reload. A take still recording or uploading
   * is written as "interrupted" or "failed": after a reload its outcome is unknown.
   */
  serialize(): string {
    const takes = [...this.takes.values()].map((take) => ({ ...take, status: restoredStatus(take.status) }));
    return JSON.stringify({ takes, selectedId: this.selectedId ?? null });
  }

  /** The manager that a serialize() string reloads into. */
  static deserialize(json: string, deps: TakeManagerDeps): TakeManager {
    const data: unknown = JSON.parse(json);
    const manager = new TakeManager(deps);
    const container = Array.isArray(data) ? undefined : (data as Record<string, unknown>);
    const rows = Array.isArray(data) ? data : container?.takes;
    if (Array.isArray(rows)) {
      for (const row of rows) {
        const raw = (row ?? {}) as Partial<Take>;
        const status = restoredStatus(raw.status as TakeStatus);
        const take: Take = {
          id: String(raw.id),
          name: typeof raw.name === "string" ? raw.name : "",
          status: STATUSES.includes(status) ? status : "local",
          durationSeconds: seconds(raw.durationSeconds),
          trimStartSeconds: seconds(raw.trimStartSeconds),
          trimEndSeconds: seconds(raw.trimEndSeconds),
          ...(typeof raw.mimeType === "string" ? { mimeType: raw.mimeType } : {}),
          ...(typeof raw.error === "string" ? { error: raw.error } : {}),
        };
        manager.takes.set(take.id, take);
      }
    }
    const rawSelected: unknown = container?.selectedId ?? container?.selected;
    let selectedId: unknown;
    if (typeof rawSelected === "string") selectedId = rawSelected;
    else if (rawSelected !== null && typeof rawSelected === "object") selectedId = (rawSelected as { id?: unknown }).id;
    if (typeof selectedId === "string") {
      const take = manager.takes.get(selectedId);
      // A take that reloads as recording or interrupted cannot hold the selection.
      if (take && take.status !== "recording" && take.status !== "interrupted") manager.selectedId = selectedId;
    }
    return manager;
  }

  /** The take a ref names; throws when no take has that id. */
  private require(ref: TakeRef): Take {
    const id: string | undefined = typeof ref === "string" ? ref : ref?.id;
    const take = id === undefined ? undefined : this.takes.get(id);
    if (!take) throw new Error(`Unknown take id "${String(id)}".`);
    return take;
  }

  private requireUploadable(take: Take): void {
    if (take.status === "recording" || take.status === "interrupted") {
      throw new Error(`Cannot upload take "${take.id}": it is ${take.status}.`);
    }
  }

  /** Marks the take uploading and runs the upload. The outcome only ever touches this take. */
  private startUpload(take: Take): Promise<Take> {
    take.status = "uploading";
    delete take.error;
    let result: Promise<void>;
    try {
      result = this.deps.upload(take);
    } catch (error) {
      result = Promise.reject(error);
    }
    const flight = result
      .then(
        () => this.finishUpload(take, true),
        (error: unknown) => this.finishUpload(take, false, error),
      )
      .finally(() => {
        this.inflight.delete(take.id);
      });
    this.inflight.set(take.id, flight);
    return flight;
  }

  /**
   * Applies an upload's outcome to its own take only. The take may have been discarded while the
   * upload ran — its completion then changes nothing — and the selection is never touched.
   */
  private finishUpload(take: Take, ok: boolean, error?: unknown): Take {
    if (this.takes.get(take.id) === take) {
      if (ok) {
        take.status = "uploaded";
        delete take.error;
      } else {
        take.status = "failed";
        take.error = errorMessage(error);
      }
    }
    return take;
  }
}
