// The takes of a punch and roll recording: their names, lengths, trims and uploads, and which one is
// selected. No React, no DOM. Unit tested in takeManager.test.ts.
//
// It holds no audio and no microphone. Whoever records calls beginTake() when the recorder starts and
// completeTake() or interruptTake() when it ends, keeps the audio under the take's id, and sends it
// when `upload` is called. After a reload the audio has to be found by that id again.

const STATUSES = ["recording", "interrupted", "local", "uploading", "uploaded", "failed"] as const;
/** "interrupted": the recording was cut off. "local": recorded, but not uploaded yet. */
export type TakeStatus = (typeof STATUSES)[number];

/** Times are in seconds from the start of the take, which is after any lead-in and cue in the recorded file. */
export interface Take {
  id: string;
  name: string;
  status: TakeStatus;
  mimeType?: string;
  /** 0 until the take is complete. */
  durationSeconds: number;
  /** The part of the take to use. */
  trimStartSeconds: number;
  trimEndSeconds: number;
  /** Why the upload failed, when status is "failed". */
  error?: string;
}

export interface TakeManagerDeps {
  /** Sends the take's audio. Rejects if it could not be sent. */
  upload(take: Take): Promise<void>;
  /** A random UUID by default. */
  createId?(): string;
}

export interface TakeRecording {
  /** The whole recording, with any lead-in and cue that were recorded before the take. */
  recordedDurationSeconds: number;
  leadInSeconds?: number;
  cueSeconds?: number;
  mimeType?: string;
}

const ms = (x: number) => Math.round(x * 1000) / 1000;

function seconds(x: number): number {
  if (!Number.isFinite(x) || x < 0) throw new RangeError("A take's length, lead-in and cue must be zero or more seconds.");
  return x;
}

/**
 * Every take handed out is a copy: one already on screen does not change by itself, and changing it
 * changes nothing here. An id that is not in the list throws, or rejects where a promise is returned.
 */
export class TakeManager {
  /** By id, in the order they were made. */
  private readonly takes = new Map<string, Take>();
  /** Each take's latest upload, so that asking again while it runs waits for the same one. */
  private readonly uploads = new WeakMap<Take, Promise<Take>>();
  private selectedId?: string;

  constructor(private readonly deps: TakeManagerDeps) {}

  /** Adds a take that is now being recorded. Without a name it becomes "Take 1", "Take 2" and so on. */
  beginTake(name?: string): Take {
    return this.add(name, "recording", 0);
  }

  /** Ends a take that was recorded to the end. Its length and its trim leave out the lead-in and the cue. */
  completeTake(id: string, { recordedDurationSeconds, leadInSeconds = 0, cueSeconds = 0, mimeType }: TakeRecording): Take {
    const take = this.get(id);
    if (take.status !== "recording") throw new Error(`${take.name} is not being recorded.`);
    // Stopped before the cue was over: nothing of the take itself was recorded.
    take.durationSeconds = Math.max(0, ms(seconds(recordedDurationSeconds) - seconds(leadInSeconds) - seconds(cueSeconds)));
    take.trimStartSeconds = 0;
    take.trimEndSeconds = take.durationSeconds;
    if (mimeType) take.mimeType = mimeType;
    take.status = "local";
    return { ...take };
  }

  /** Ends a take whose recording was cut off. It stays in the list, but cannot be selected or uploaded. */
  interruptTake(id: string): Take {
    const take = this.get(id);
    // A recorder may report one failure more than once, so an interrupted take can be interrupted again.
    if (take.status !== "recording" && take.status !== "interrupted") throw new Error(`${take.name} is not being recorded.`);
    take.status = "interrupted";
    return { ...take };
  }

  /** Adds a take that is already recorded. */
  addTake({ name, durationSeconds, mimeType }: { name?: string; durationSeconds: number; mimeType?: string }): Take {
    return this.add(name, "local", seconds(durationSeconds), mimeType);
  }

  /** The takes, oldest first. */
  list(): Take[] {
    return [...this.takes.values()].map((take) => ({ ...take }));
  }

  selected(): Take | undefined {
    const take = this.selectedId === undefined ? undefined : this.takes.get(this.selectedId);
    return take && { ...take };
  }

  select(id: string): Take {
    const take = this.recorded(id);
    this.selectedId = id;
    return { ...take };
  }

  rename(id: string, name: string): Take {
    const take = this.get(id);
    if (!name.trim()) throw new Error("A take needs a name.");
    take.name = name.trim();
    return { ...take };
  }

  /** Sets the part of the take to use, kept inside the take. The two times can come in either order. */
  setTrim(id: string, startSeconds: number, endSeconds: number): Take {
    const take = this.get(id);
    const clamp = (time: number) => Math.min(take.durationSeconds, Math.max(0, time));
    const start = clamp(Math.min(startSeconds, endSeconds));
    const end = clamp(Math.max(startSeconds, endSeconds));
    if (Number.isNaN(start)) throw new RangeError("A trim needs a start and an end in seconds."); // NaN in either makes both NaN
    take.trimStartSeconds = start;
    take.trimEndSeconds = end;
    return { ...take };
  }

  /** Removes a take, whatever its status. An upload under way is not stopped, but does not bring it back. */
  discard(id: string): void {
    this.get(id);
    this.takes.delete(id);
    if (this.selectedId === id) this.selectedId = undefined;
  }

  /**
   * Uploads a take. Resolves with the take once that has ended, well or not: a failure is its status and
   * error. A take that is uploading or uploaded is not sent again.
   */
  async uploadTake(id: string): Promise<Take> {
    const take = this.recorded(id);
    if (take.status === "uploaded") return { ...take };
    if (take.status !== "uploading") this.uploads.set(take, this.send(take));
    return this.uploads.get(take)!;
  }

  /** Uploads a take again after it failed. Otherwise the same as uploadTake. */
  retryUpload(id: string): Promise<Take> {
    return this.uploadTake(id);
  }

  /** The takes and the selection as text, to keep over a reload. */
  serialize(): string {
    return JSON.stringify({ version: 1, takes: [...this.takes.values()], selectedId: this.selectedId });
  }

  /** The takes as they were serialized, except that what was under way then has stopped. Throws if they cannot be read. */
  static deserialize(json: string, deps: TakeManagerDeps): TakeManager {
    const saved = JSON.parse(json) as { version?: unknown; takes?: unknown; selectedId?: string } | null;
    if (saved?.version !== 1 || !Array.isArray(saved.takes) || !saved.takes.every(isTake)) throw new Error("The saved takes could not be read.");
    const manager = new TakeManager(deps);
    for (const take of saved.takes) manager.takes.set(take.id, stopped(take));
    manager.selectedId = saved.selectedId;
    return manager;
  }

  private add(name: string | undefined, status: TakeStatus, durationSeconds: number, mimeType?: string): Take {
    const take: Take = {
      id: this.nextId(), name: name?.trim() || this.nextName(), status, ...(mimeType ? { mimeType } : {}),
      durationSeconds, trimStartSeconds: 0, trimEndSeconds: durationSeconds,
    };
    this.takes.set(take.id, take);
    return { ...take };
  }

  private get(id: string): Take {
    const take = this.takes.get(id);
    if (!take) throw new Error(`There is no take with the id "${id}".`);
    return take;
  }

  /** A take that was recorded to the end: only those can be selected or uploaded. */
  private recorded(id: string): Take {
    const take = this.get(id);
    if (take.status === "recording") throw new Error(`${take.name} is still being recorded.`);
    if (take.status === "interrupted") throw new Error(`${take.name} was cut off while recording. Record another take.`);
    return take;
  }

  /** Changes nothing but this take's status and error: by the end it may be renamed, trimmed or discarded, and another one selected. */
  private async send(take: Take): Promise<Take> {
    take.status = "uploading";
    delete take.error;
    try {
      await this.deps.upload({ ...take });
      take.status = "uploaded";
    } catch (error) {
      take.status = "failed";
      take.error = (error instanceof Error ? error.message : String(error ?? "")) || "The upload failed.";
    }
    return { ...take };
  }

  /** Numbered by place in the list, skipping numbers in use: discarding "Take 1" does not make a second "Take 2". */
  private nextName(): string {
    const names = new Set([...this.takes.values()].map((take) => take.name));
    let n = this.takes.size + 1;
    while (names.has(`Take ${n}`)) n++;
    return `Take ${n}`;
  }

  /** A `createId` that starts over after a reload (a counter) must not replace a restored take. */
  private nextId(): string {
    const id = this.deps.createId?.() ?? crypto.randomUUID();
    let free = id;
    for (let n = 2; this.takes.has(free); n++) free = `${id}-${n}`;
    return free;
  }
}

function isTake(value: unknown): value is Take {
  const take = (value ?? {}) as Partial<Take>;
  return typeof take.id === "string" && typeof take.name === "string" && STATUSES.includes(take.status as TakeStatus)
    && [take.durationSeconds, take.trimStartSeconds, take.trimEndSeconds].every(Number.isFinite);
}

/** A saved take after a reload, which ended its recording or upload. */
function stopped(take: Take): Take {
  if (take.status === "recording") return { ...take, status: "interrupted" };
  if (take.status === "uploading") return { ...take, status: "failed", error: "The upload was interrupted. Try again." };
  return take;
}
