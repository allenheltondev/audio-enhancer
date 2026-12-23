// Punch and roll: the takes of one narration session and where each one stands.
//
// A take is recorded (beginTake), finished (completeTake) or lost (interruptTake), then kept
// locally until it is uploaded. Lead-in (the count-in) and cue audio are not part of a take:
// completeTake subtracts them from the recorded duration, and the trim window, always within
// [0, durationSeconds], never covers them. Recording and interrupted takes can neither be
// selected nor uploaded. An upload that finishes late touches only its own take: it never moves
// the selection, and it does not bring back a take that was discarded mid-upload. serialize()
// saves the session for a reload; a take still recording or uploading at that point comes back
// as interrupted or failed, never as uploaded.
//
// Pure TypeScript: no React, no DOM. Unit tested in takeManager.test.ts.

/** Where a take stands. */
export type TakeStatus = "recording" | "interrupted" | "local" | "uploading" | "uploaded" | "failed";

export interface Take {
  id: string;
  name: string;
  status: TakeStatus;
  mimeType?: string;
  /** Seconds of usable audio: the recording without its lead-in and cue. */
  durationSeconds: number;
  /** The kept window, always within [0, durationSeconds]. */
  trimStartSeconds: number;
  trimEndSeconds: number;
  /** Why the upload failed, when status is "failed". */
  error?: string;
}

export interface TakeManagerDeps {
  /** Uploads a take's audio. Resolves when it is stored; rejects with the reason. */
  upload(take: Take): Promise<void>;
  /** Makes take ids. Defaults to a time- and random-based id. */
  createId?: () => string;
}

/** A take or its id: every method that takes an id also accepts the take itself. */
export type TakeRef = string | Take;

export interface CompleteTakeInfo {
  /** Length of the whole recording, lead-in and cue included. */
  recordedDurationSeconds: number;
  leadInSeconds?: number;
  cueSeconds?: number;
  mimeType?: string;
}

export interface AddTakeInfo {
  name?: string;
  durationSeconds: number;
  mimeType?: string;
}

const STATUSES: readonly TakeStatus[] = ["recording", "interrupted", "local", "uploading", "uploaded", "failed"];

const clamp = (value: number, low: number, high: number): number => Math.min(Math.max(value, low), high);

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class TakeManager {
  private readonly deps: TakeManagerDeps;
  private readonly takes = new Map<string, Take>();
  /** Uploads in flight, by take id: a second upload of the same take joins the first. */
  private readonly inflight = new Map<string, Promise<Take>>();
  private selectedId: string | undefined;
  /** Takes created so far, for default names and ids. */
  private created = 0;

  constructor(deps: TakeManagerDeps) {
    this.deps = deps;
  }

  /** Starts a take recording. Not selected: a recording take cannot be selected. */
  beginTake(name?: string): Take {
    return this.create(name, "recording", 0);
  }

  /**
   * Finishes a recording take, which becomes local. Lead-in and cue seconds are excluded from
   * the duration and from the default trim window, which then covers the whole take.
   */
  completeTake(ref: TakeRef, info: CompleteTakeInfo): Take {
    const take = this.require(ref);
    if (take.status !== "recording") throw new Error(`Take "${take.id}" is not recording.`);
    const duration = Math.max(0, info.recordedDurationSeconds - (info.leadInSeconds ?? 0) - (info.cueSeconds ?? 0));
    take.status = "local";
    take.durationSeconds = duration;
    take.trimStartSeconds = 0;
    take.trimEndSeconds = duration;
    if (info.mimeType !== undefined) take.mimeType = info.mimeType;
    return take;
  }

  /** Marks a recording take as interrupted, e.g. the tab was closed mid-take. */
  interruptTake(ref: TakeRef): Take {
    const take = this.require(ref);
    if (take.status !== "recording") throw new Error(`Take "${take.id}" is not recording.`);
    take.status = "interrupted";
    return take;
  }

  /** Adds a take that already exists, e.g. an import or audio recovered after a crash. */
  addTake(info: AddTakeInfo): Take {
    return this.create(info.name, "local", Math.max(0, info.durationSeconds), info.mimeType);
  }

  /** Every take, in creation order. */
  list(): Take[] {
    return [...this.takes.values()];
  }

  /** The selected take, or undefined when nothing is selected. */
  selected(): Take | undefined {
    return this.selectedId === undefined ? undefined : this.takes.get(this.selectedId);
  }

  /** Selects a take. Recording and interrupted takes cannot be selected. */
  select(ref: TakeRef): Take {
    const take = this.require(ref);
    if (take.status === "recording" || take.status === "interrupted") {
      throw new Error(`Take "${take.id}" is ${take.status} and cannot be selected.`);
    }
    this.selectedId = take.id;
    return take;
  }

  rename(ref: TakeRef, name: string): Take {
    const take = this.require(ref);
    take.name = name;
    return take;
  }

  /**
   * Sets the kept window. Both ends clamp to [0, durationSeconds], and the end never lands
   * before the start.
   */
  setTrim(ref: TakeRef, startSeconds: number, endSeconds: number): Take {
    const take = this.require(ref);
    const start = clamp(startSeconds, 0, take.durationSeconds);
    take.trimStartSeconds = start;
    take.trimEndSeconds = clamp(endSeconds, start, take.durationSeconds);
    return take;
  }

  /** Removes a take. An upload in flight finishes, but does not bring the take back. */
  discard(ref: TakeRef): void {
    const take = this.require(ref);
    this.takes.delete(take.id);
    this.inflight.delete(take.id);
    if (this.selectedId === take.id) this.selectedId = undefined;
  }

  /** Uploads a take. A take already uploading or uploaded is not uploaded again. */
  async uploadTake(ref: TakeRef): Promise<Take> {
    return this.startUpload(ref);
  }

  /** Uploads a failed take again; otherwise the same as uploadTake. */
  async retryUpload(ref: TakeRef): Promise<Take> {
    return this.startUpload(ref);
  }

  /** The session as JSON, to survive a reload. */
  serialize(): string {
    return JSON.stringify({ takes: [...this.takes.values()], selectedId: this.selectedId ?? null });
  }

  /**
   * Restores a session saved with serialize(). A take that was recording comes back interrupted
   * and one that was uploading comes back failed: neither survived the reload, and neither is
   * ever restored as uploaded.
   */
  static deserialize(json: string, deps: TakeManagerDeps): TakeManager {
    const data: unknown = JSON.parse(json);
    if (typeof data !== "object" || data === null) throw new Error("Invalid serialized takes.");
    const { takes, selectedId } = data as { takes?: unknown; selectedId?: unknown };
    if (!Array.isArray(takes)) throw new Error("Invalid serialized takes.");
    const manager = new TakeManager(deps);
    for (const entry of takes) {
      const take = manager.restore(entry);
      manager.takes.set(take.id, take);
    }
    manager.created = manager.takes.size;
    if (typeof selectedId === "string") {
      const take = manager.takes.get(selectedId);
      // Only a take that could have been selected is restored as selected.
      if (take && take.status !== "recording" && take.status !== "interrupted") manager.selectedId = take.id;
    }
    return manager;
  }

  private create(name: string | undefined, status: TakeStatus, durationSeconds: number, mimeType?: string): Take {
    this.created += 1;
    const take: Take = {
      id: this.deps.createId?.() ?? `take-${this.created}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      name: name ?? `Take ${this.created}`,
      status,
      durationSeconds,
      trimStartSeconds: 0,
      trimEndSeconds: durationSeconds,
    };
    if (mimeType !== undefined) take.mimeType = mimeType;
    this.takes.set(take.id, take);
    return take;
  }

  private require(ref: TakeRef): Take {
    const id = typeof ref === "string" ? ref : ref.id;
    const take = this.takes.get(id);
    if (!take) throw new Error(`Unknown take "${id}".`);
    return take;
  }

  private async startUpload(ref: TakeRef): Promise<Take> {
    const take = this.require(ref);
    if (take.status === "recording" || take.status === "interrupted") {
      throw new Error(`Take "${take.id}" is ${take.status} and cannot be uploaded.`);
    }
    const pending = this.inflight.get(take.id);
    if (pending) return pending;
    if (take.status === "uploaded") return take;
    take.status = "uploading";
    delete take.error;
    const promise = (async () => {
      try {
        await this.deps.upload(take);
      } catch (error) {
        // The take may have been discarded while the upload ran. Updating it either way is
        // safe: a discarded take is no longer in the manager, so nothing is brought back.
        take.status = "failed";
        take.error = message(error);
        throw error;
      }
      take.status = "uploaded";
      delete take.error;
      return take;
    })();
    this.inflight.set(take.id, promise);
    const clear = () => { if (this.inflight.get(take.id) === promise) this.inflight.delete(take.id); };
    void promise.then(clear, clear);
    return promise;
  }

  /** Reads one serialized take, mapping the states a reload interrupts. */
  private restore(entry: unknown): Take {
    if (typeof entry !== "object" || entry === null) throw new Error("Invalid serialized take.");
    const raw = entry as Record<string, unknown>;
    if (typeof raw.id !== "string" || raw.id === "") throw new Error("Invalid serialized take: no id.");
    if (typeof raw.status !== "string" || !STATUSES.includes(raw.status as TakeStatus)) {
      throw new Error(`Invalid serialized take "${raw.id}": unknown status.`);
    }
    let status = raw.status as TakeStatus;
    if (status === "recording") status = "interrupted";
    else if (status === "uploading") status = "failed";
    const duration = typeof raw.durationSeconds === "number" ? Math.max(0, raw.durationSeconds) : 0;
    const take: Take = {
      id: raw.id,
      name: typeof raw.name === "string" ? raw.name : "Take",
      status,
      durationSeconds: duration,
      trimStartSeconds: clamp(typeof raw.trimStartSeconds === "number" ? raw.trimStartSeconds : 0, 0, duration),
      trimEndSeconds: clamp(typeof raw.trimEndSeconds === "number" ? raw.trimEndSeconds : duration, 0, duration),
    };
    if (take.trimEndSeconds < take.trimStartSeconds) take.trimEndSeconds = take.trimStartSeconds;
    if (typeof raw.mimeType === "string") take.mimeType = raw.mimeType;
    if (typeof raw.error === "string") take.error = raw.error;
    return take;
  }
}
