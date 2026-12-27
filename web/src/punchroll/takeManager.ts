// The takes recorded for a punch-in: their names, lengths, trims and uploads, and which one is selected.
// No React, no DOM and no audio: whoever records keeps each take's audio under the take's id, reports how
// the recording went, and hands in the upload. Unit tested in takeManager.test.ts.

/**
 * A take is "recording" until it is completed ("local": finished, but only in this browser) or cut off
 * ("interrupted"). A finished take goes from "uploading" to "uploaded", or to "failed", to be tried again.
 */
export type TakeStatus = "recording" | "interrupted" | "local" | "uploading" | "uploaded" | "failed";

export interface Take {
  id: string;
  name: string;
  status: TakeStatus;
  mimeType?: string;
  /** Seconds, without the lead-in and cue that were recorded before it. 0 until the take is completed. */
  durationSeconds: number;
  /** The part of the take to use, in seconds from where the take starts. All of it until it is trimmed. */
  trimStartSeconds: number;
  trimEndSeconds: number;
  /** Why the upload failed, when status is "failed". */
  error?: string;
}

export interface TakeManagerDeps {
  /** Sends a take's audio. Rejects when it did not arrive. */
  upload(take: Take): Promise<void>;
  /** An id for a new take. A random one when left out. */
  createId?(): string;
}

/** A recording as it was measured, with whatever was picked up before the take itself. */
export interface CompletedRecording {
  recordedDurationSeconds: number;
  leadInSeconds?: number;
  cueSeconds?: number;
  mimeType?: string;
}

/** Whether a take was recorded to its end. Only then is there something to select, trim and upload. */
export const isFinished = (take: Take) => take.status !== "recording" && take.status !== "interrupted";

const ms = (x: number) => Math.round(x * 1000) / 1000;

/** A length to the millisecond, never negative. */
function seconds(x: number): number {
  if (!Number.isFinite(x)) throw new RangeError("A take's length must be a number of seconds.");
  return Math.max(0, ms(x));
}

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error ?? "")) || "The upload failed.";

export class TakeManager {
  /** By id, oldest first. Only copies are handed out, so a take changes through the methods here alone. */
  private readonly takes = new Map<string, Take>();
  private current?: Take;
  /** The latest upload of each take, so that asking again while it runs joins it. */
  private readonly uploads = new WeakMap<Take, Promise<Take>>();
  private readonly listeners = new Set<() => void>();

  constructor(private readonly deps: TakeManagerDeps) {}

  /**
   * The takes as serialize() left them, for a page that was reloaded. What was under way then has stopped: a
   * take that was being recorded comes back interrupted, and one that was being uploaded failed. Throws when
   * the JSON cannot be read.
   */
  static deserialize(json: string, deps: TakeManagerDeps): TakeManager {
    const saved = JSON.parse(json) as { takes: Take[]; selectedId?: string };
    const manager = new TakeManager(deps);
    for (const take of saved.takes) {
      if (take.status === "recording") take.status = "interrupted";
      else if (take.status === "uploading") {
        take.status = "failed";
        take.error = "The page was closed before the upload finished.";
      }
      manager.takes.set(take.id, take);
    }
    if (saved.selectedId !== undefined) manager.current = manager.takes.get(saved.selectedId);
    return manager;
  }

  /** The takes and the selection, to bring back after a reload. The audio is not in it. */
  serialize(): string {
    return JSON.stringify({ takes: this.list(), selectedId: this.current?.id });
  }

  /** Calls `listener` after every change, an upload finishing included. Returns the way to stop. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Every take, oldest first. */
  list(): Take[] {
    return [...this.takes.values()].map((take) => ({ ...take }));
  }

  /** The take to use, once one is chosen. */
  selected(): Take | undefined {
    return this.current && { ...this.current };
  }

  /** Selects a finished take. The selection moves only here, and is cleared when its take is discarded. */
  select(id: string): Take {
    this.current = this.finished(id);
    return this.changed(this.current);
  }

  /** Adds a take whose recording is starting. */
  beginTake(name?: string): Take {
    return this.add(name, "recording", 0);
  }

  /**
   * Finishes a take that was being recorded. The lead-in and cue before it are not part of it: its length and trim
   * count from where they end. Audio that has them at its front must have them cut off before it is played or
   * uploaded, or the trim falls in the wrong place.
   */
  completeTake(id: string, { recordedDurationSeconds, leadInSeconds = 0, cueSeconds = 0, mimeType }: CompletedRecording): Take {
    const take = this.recording(id);
    const duration = seconds(recordedDurationSeconds - seconds(leadInSeconds) - seconds(cueSeconds));
    take.status = "local";
    take.durationSeconds = take.trimEndSeconds = duration;
    if (mimeType) take.mimeType = mimeType;
    return this.changed(take);
  }

  /** Marks a take whose recording was cut off: the microphone went away, or the page was left. */
  interruptTake(id: string): Take {
    const take = this.recording(id);
    take.status = "interrupted";
    return this.changed(take);
  }

  /** Adds a take that is already finished. */
  addTake({ name, durationSeconds, mimeType }: { name?: string; durationSeconds: number; mimeType?: string }): Take {
    return this.add(name, "local", seconds(durationSeconds), mimeType);
  }

  /** Renames a take. A blank name changes nothing. */
  rename(id: string, name: string): Take {
    const take = this.get(id);
    take.name = name.trim() || take.name;
    return this.changed(take);
  }

  /** Sets the part of the take to use, kept inside the take. The edges may come in either order. */
  setTrim(id: string, startSeconds: number, endSeconds: number): Take {
    const take = this.get(id);
    if (Number.isNaN(startSeconds) || Number.isNaN(endSeconds)) throw new RangeError("A trim must be numbers of seconds.");
    const inside = (x: number) => ms(Math.min(Math.max(x, 0), take.durationSeconds));
    take.trimStartSeconds = inside(Math.min(startSeconds, endSeconds));
    take.trimEndSeconds = inside(Math.max(startSeconds, endSeconds));
    return this.changed(take);
  }

  /** Removes a take. An upload under way is left to finish, which does not bring the take back. */
  discard(id: string): void {
    const take = this.get(id);
    this.takes.delete(id);
    if (this.current === take) this.current = undefined;
    this.changed(take);
  }

  /**
   * Uploads a finished take, and resolves with it as the upload left it: uploaded, or failed with the reason. One
   * that is uploading or uploaded already is not sent again. Rejects when there is nothing to upload.
   */
  async uploadTake(id: string): Promise<Take> {
    const take = this.finished(id);
    if (take.status === "uploaded") return { ...take };
    if (take.status !== "uploading") {
      this.uploads.set(take, this.send(take));
      this.changed(take);
    }
    return this.uploads.get(take)!;
  }

  /** Tries a failed upload again. */
  retryUpload(id: string): Promise<Take> {
    return this.uploadTake(id);
  }

  /** One upload. It touches its own take and nothing else: not the selection, nor the list the take may have left. */
  private async send(take: Take): Promise<Take> {
    take.status = "uploading";
    delete take.error;
    try {
      await this.deps.upload({ ...take });
      take.status = "uploaded";
    } catch (error) {
      take.status = "failed";
      take.error = reason(error);
    }
    return this.changed(take);
  }

  private add(name: string | undefined, status: TakeStatus, durationSeconds: number, mimeType?: string): Take {
    const take: Take = {
      id: this.newId(), name: name?.trim() || this.nextName(), status, ...(mimeType ? { mimeType } : {}),
      durationSeconds, trimStartSeconds: 0, trimEndSeconds: durationSeconds,
    };
    this.takes.set(take.id, take);
    return this.changed(take);
  }

  /** An id no take has, even when createId starts counting again after a reload. */
  private newId(): string {
    const id = this.deps.createId?.() ?? crypto.randomUUID();
    let free = id;
    for (let n = 2; this.takes.has(free); n++) free = `${id}-${n}`;
    return free;
  }

  /** "Take 3": counted on from the takes there are, so discarding one does not give two the same name. */
  private nextName(): string {
    const numbers = [...this.takes.values()].map(({ name }) => Number(/^Take (\d+)$/.exec(name)?.[1] ?? 0));
    return `Take ${Math.max(this.takes.size, ...numbers) + 1}`;
  }

  private get(id: string): Take {
    const take = this.takes.get(id);
    if (!take) throw new Error(`There is no take with the id "${id}".`);
    return take;
  }

  private recording(id: string): Take {
    const take = this.get(id);
    if (take.status !== "recording") throw new Error(`${take.name} is not being recorded.`);
    return take;
  }

  private finished(id: string): Take {
    const take = this.get(id);
    if (!isFinished(take)) throw new Error(`${take.name} ${take.status === "recording" ? "is still being recorded" : "was cut off while recording"}, so it cannot be used.`);
    return take;
  }

  /** Tells the listeners, and returns the take as it was changed. */
  private changed(take: Take): Take {
    const copy = { ...take };
    for (const listener of this.listeners) listener();
    return copy;
  }
}
