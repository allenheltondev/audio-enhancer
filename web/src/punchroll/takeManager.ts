// The takes recorded for a passage: their names, how much of each to use, whether each is uploaded,
// and which one is chosen. No React, no DOM and no audio: the recorder says when a take begins and how
// it ends, and `upload` finds the audio by the take's id. Unit tested in takeManager.test.ts.
//
// Nothing here announces a change: read list() and selected() again after a call, and once more when
// an upload settles.
//
// Times are seconds, kept to the millisecond as edits are, and count from where the take itself starts.
// The lead-in and the cue that come before it are in neither its length nor its trim.

export type TakeStatus = "recording" | "interrupted" | "local" | "uploading" | "uploaded" | "failed";

export interface Take {
  id: string;
  name: string;
  /** "interrupted" is a recording that never finished; "local" is a finished one that is not uploaded yet. */
  status: TakeStatus;
  mimeType?: string;
  /** 0 until the recording finishes. */
  durationSeconds: number;
  /** The part to use: all of the take until setTrim narrows it. */
  trimStartSeconds: number;
  trimEndSeconds: number;
  /** Why the upload failed, when status is "failed". */
  error?: string;
}

export interface TakeManagerDeps {
  /** Sends a take's audio. The take is as it stands when the upload starts. Rejecting marks it failed. */
  upload(take: Take): Promise<void>;
  /** A random UUID unless given. */
  createId?: () => string;
}

/** What the recorder captured, and how much of its start was lead-in and cue rather than the take. */
export interface Recorded {
  recordedDurationSeconds: number;
  leadInSeconds?: number;
  cueSeconds?: number;
  mimeType?: string;
}

/** What serialize() writes. */
interface Saved {
  version: 1;
  takes: Take[];
  selectedId?: string;
  made: number;
}

const ms = (seconds: number) => Math.round(seconds * 1000) / 1000;

/** Refuses what can't be a length, such as the Infinity some browsers give for a file MediaRecorder just made. */
function checkLength(seconds: number): number {
  if (!Number.isFinite(seconds) || seconds < 0) throw new RangeError(`A length must be zero or more seconds, not ${seconds}.`);
  return seconds;
}

export class TakeManager {
  /** By id, in the order they were made. */
  private readonly takes = new Map<string, Take>();
  private chosen?: Take;
  /** How many takes were ever made: a discarded take's number is not given out again. */
  private made = 0;
  /** The latest upload of each take, to share while it is under way. */
  private readonly uploads = new WeakMap<Take, Promise<Take>>();

  constructor(private readonly deps: TakeManagerDeps) {}

  /**
   * The takes as serialize() saved them. An upload or a recording that was under way ended with the
   * page: the upload comes back failed, to be retried, and the recording interrupted.
   */
  static deserialize(json: string, deps: TakeManagerDeps): TakeManager {
    const saved = JSON.parse(json) as Saved | null;
    if (saved?.version !== 1 || !Array.isArray(saved.takes)) throw new Error("This is not a saved list of takes.");
    const manager = new TakeManager(deps);
    for (const take of saved.takes) {
      if (take.status === "recording") take.status = "interrupted";
      if (take.status === "uploading") {
        take.status = "failed";
        take.error = "The page closed before the upload finished. Try again.";
      }
      manager.takes.set(take.id, take);
    }
    if (saved.selectedId !== undefined) manager.chosen = manager.takes.get(saved.selectedId);
    manager.made = saved.made;
    return manager;
  }

  /** The takes, their trims and the selection, to restore after a reload. The audio is not in it. */
  serialize(): string {
    const saved: Saved = { version: 1, takes: this.list(), selectedId: this.chosen?.id, made: this.made };
    return JSON.stringify(saved);
  }

  /** Lists a take whose recording is starting. Without a name it is "Take 1", "Take 2" and so on. */
  beginTake(name?: string): Take {
    return this.add("recording", 0, name);
  }

  /**
   * The recording finished. The take starts after the lead-in and the cue, and does not say how long they
   * were: if they are in the audio, cut them off before uploading it, or the trim lands early.
   */
  completeTake(id: string, { recordedDurationSeconds, leadInSeconds = 0, cueSeconds = 0, mimeType }: Recorded): Take {
    const take = this.find(id);
    if (take.status !== "recording") throw new Error(`“${take.name}” is not being recorded.`);
    const kept = checkLength(recordedDurationSeconds) - checkLength(leadInSeconds) - checkLength(cueSeconds);
    take.durationSeconds = Math.max(0, ms(kept));
    take.trimStartSeconds = 0;
    take.trimEndSeconds = take.durationSeconds;
    take.status = "local";
    if (mimeType) take.mimeType = mimeType;
    return { ...take };
  }

  /** The recording broke off, so there is no take to use. Safe to repeat: a recorder may report one failure twice. */
  interruptTake(id: string): Take {
    const take = this.find(id);
    if (take.status !== "recording" && take.status !== "interrupted") throw new Error(`“${take.name}” is already recorded.`);
    take.status = "interrupted";
    return { ...take };
  }

  /** Lists a take that is already recorded. */
  addTake({ name, durationSeconds, mimeType }: { name?: string; durationSeconds: number; mimeType?: string }): Take {
    return this.add("local", ms(checkLength(durationSeconds)), name, mimeType);
  }

  /** Every take, oldest first. These are copies: changing one changes nothing here. */
  list(): Take[] {
    return Array.from(this.takes.values(), (take) => ({ ...take }));
  }

  /** The chosen take. Only select() changes which one that is, and discarding it leaves none. */
  selected(): Take | undefined {
    return this.chosen && { ...this.chosen };
  }

  /** Chooses a take. One that is still recording or was interrupted can't be chosen. */
  select(id: string): Take {
    this.chosen = this.usable(id);
    return { ...this.chosen };
  }

  /** A blank name changes nothing. */
  rename(id: string, name: string): Take {
    const take = this.find(id);
    take.name = name.trim() || take.name;
    return { ...take };
  }

  /** Chooses the part of the take to use, kept within the take. The two ends may come in either order. */
  setTrim(id: string, startSeconds: number, endSeconds: number): Take {
    const take = this.find(id);
    if (Number.isNaN(startSeconds) || Number.isNaN(endSeconds)) throw new RangeError("A trim needs a start and an end, in seconds.");
    const within = (seconds: number) => Math.max(0, Math.min(take.durationSeconds, ms(seconds)));
    take.trimStartSeconds = within(Math.min(startSeconds, endSeconds));
    take.trimEndSeconds = within(Math.max(startSeconds, endSeconds));
    return { ...take };
  }

  /** Removes a take, whatever it was doing. An upload under way is not stopped, but it cannot bring the take back. */
  discard(id: string): void {
    const take = this.find(id);
    this.takes.delete(id);
    if (this.chosen === take) this.chosen = undefined;
  }

  /**
   * Uploads a take and resolves with it once that is over, "failed" included: the reason is in its
   * `error`. A take that is uploading or uploaded is not sent again. Rejects only when there is nothing
   * to send: the id is unknown, or the take is still recording or was interrupted.
   */
  async uploadTake(id: string): Promise<Take> {
    const take = this.usable(id);
    if (take.status === "uploaded") return { ...take };
    if (take.status !== "uploading") this.uploads.set(take, this.send(take));
    return this.uploads.get(take)!;
  }

  /** Uploads a failed take again. Like uploadTake, it sends nothing for one that is uploading or uploaded. */
  retryUpload(id: string): Promise<Take> {
    return this.uploadTake(id);
  }

  /** Works on the take itself, not on whatever has its id later, so an upload that ends late changes nothing else. */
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

  private add(status: TakeStatus, durationSeconds: number, name?: string, mimeType?: string): Take {
    const id = this.newId();
    this.made++;
    const take: Take = {
      id, name: name?.trim() || `Take ${this.made}`, status, ...(mimeType ? { mimeType } : {}),
      durationSeconds, trimStartSeconds: 0, trimEndSeconds: durationSeconds,
    };
    this.takes.set(id, take);
    return { ...take };
  }

  /** An id no take here has: a createId that counts starts over after a reload, and must not replace a restored take. */
  private newId(): string {
    // With n ids in use, one of n + 1 different ones is free. Past that, createId is repeating itself.
    for (let tries = 0; tries <= this.takes.size; tries++) {
      const id = this.deps.createId?.() ?? crypto.randomUUID();
      if (!this.takes.has(id)) return id;
    }
    throw new Error("createId only gives ids that are in use.");
  }

  private find(id: string): Take {
    const take = this.takes.get(id);
    if (!take) throw new Error(`There is no take with the id “${id}”.`);
    return take;
  }

  /** A take with audio to use: not one still recording, or interrupted. */
  private usable(id: string): Take {
    const take = this.find(id);
    if (take.status === "recording") throw new Error(`“${take.name}” is still recording.`);
    if (take.status === "interrupted") throw new Error(`The recording of “${take.name}” was interrupted.`);
    return take;
  }
}
