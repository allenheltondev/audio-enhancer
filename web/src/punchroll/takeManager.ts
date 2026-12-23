export type TakeStatus = "recording" | "interrupted" | "local" | "uploading" | "uploaded" | "failed";

export type Take = {
  id: string;
  name: string;
  status: TakeStatus;
  mimeType?: string;
  durationSeconds: number;
  trimStartSeconds: number;
  trimEndSeconds: number;
  error?: string;
};

export type TakeManagerDeps = {
  upload(take: Take): Promise<void>;
  createId?: () => string;
};

type State = { takes: Take[]; selectedId?: string; counter: number };

const num = (n: unknown): number => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0);
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const copy = (t: Take): Take => ({ ...t });
const selectable = (t: Take) => t.status !== "recording" && t.status !== "interrupted";
const STATUSES: TakeStatus[] = ["recording", "interrupted", "local", "uploading", "uploaded", "failed"];

export class TakeManager {
  private takes: Take[] = [];
  private selectedId?: string;
  private counter = 0;
  private inflight = new Map<string, Promise<Take>>();
  private fallbackId = 0;

  constructor(private readonly deps: TakeManagerDeps) {}

  /** Starts a take. Audio recorded before the cue (lead-in/cue) is reported on completion and excluded. */
  beginTake(name?: string): Take {
    const take = this.create(name, "recording", 0);
    return copy(take);
  }

  completeTake(
    id: string,
    info: { recordedDurationSeconds: number; leadInSeconds?: number; cueSeconds?: number; mimeType?: string },
  ): Take {
    const take = this.get(id);
    if (take.status !== "recording") throw new Error(`Take ${id} is not recording`);
    const duration = Math.max(
      0,
      num(info.recordedDurationSeconds) - num(info.leadInSeconds) - num(info.cueSeconds),
    );
    take.durationSeconds = duration;
    take.trimStartSeconds = 0;
    take.trimEndSeconds = duration;
    if (info.mimeType) take.mimeType = info.mimeType;
    take.status = "local";
    if (!this.selectedId) this.selectedId = id;
    return copy(take);
  }

  interruptTake(id: string): Take {
    const take = this.get(id);
    if (take.status === "recording") take.status = "interrupted";
    return copy(take);
  }

  addTake(info: { name?: string; durationSeconds: number; mimeType?: string }): Take {
    const take = this.create(info.name, "local", num(info.durationSeconds), info.mimeType);
    if (!this.selectedId) this.selectedId = take.id;
    return copy(take);
  }

  list(): Take[] {
    return this.takes.map(copy);
  }

  selected(): Take | undefined {
    return this.selectedId ? copy(this.get(this.selectedId)) : undefined;
  }

  select(id: string): Take {
    const take = this.get(id);
    if (!selectable(take)) throw new Error(`Take ${id} is ${take.status} and cannot be selected`);
    this.selectedId = id;
    return copy(take);
  }

  rename(id: string, name: string): Take {
    const take = this.get(id);
    const trimmed = name.trim();
    if (trimmed) take.name = trimmed;
    return copy(take);
  }

  setTrim(id: string, startSeconds: number, endSeconds: number): Take {
    const take = this.get(id);
    const d = take.durationSeconds;
    const start = clamp(Number.isFinite(startSeconds) ? startSeconds : 0, 0, d);
    const end = clamp(Number.isFinite(endSeconds) ? endSeconds : d, 0, d);
    take.trimStartSeconds = start;
    take.trimEndSeconds = Math.max(start, end);
    return copy(take);
  }

  discard(id: string): void {
    this.get(id);
    this.takes = this.takes.filter((t) => t.id !== id);
    if (this.selectedId === id) {
      this.selectedId = this.takes.find(selectable)?.id;
    }
  }

  /** Resolves with the take after the attempt. A failed upload resolves with status "failed" and `error`. */
  async uploadTake(id: string): Promise<Take> {
    const take = this.get(id);
    if (!selectable(take)) throw new Error(`Take ${id} is ${take.status} and cannot be uploaded`);
    if (take.status === "uploaded") return copy(take);
    const running = this.inflight.get(id);
    if (running) return running.then(copy);
    const run = this.runUpload(take);
    this.inflight.set(id, run);
    return run.then(copy);
  }

  retryUpload(id: string): Promise<Take> {
    return this.uploadTake(id);
  }

  serialize(): string {
    const takes = this.takes.map((t) => {
      const c = copy(t);
      if (c.status === "uploading") {
        c.status = "failed";
        c.error = "Upload interrupted";
      } else if (c.status === "recording") {
        c.status = "interrupted";
      }
      return c;
    });
    const state: State = { takes, selectedId: this.selectedId, counter: this.counter };
    return JSON.stringify(state);
  }

  static deserialize(json: string, deps: TakeManagerDeps): TakeManager {
    const mgr = new TakeManager(deps);
    const raw = JSON.parse(json) as Partial<State>;
    const seen = new Set<string>();
    for (const r of Array.isArray(raw.takes) ? raw.takes : []) {
      if (!r || typeof r.id !== "string" || seen.has(r.id) || !STATUSES.includes(r.status)) continue;
      seen.add(r.id);
      const d = num(r.durationSeconds);
      const take: Take = {
        id: r.id,
        name: typeof r.name === "string" ? r.name : "Take",
        status: r.status,
        durationSeconds: d,
        trimStartSeconds: clamp(num(r.trimStartSeconds), 0, d),
        trimEndSeconds: clamp(typeof r.trimEndSeconds === "number" ? r.trimEndSeconds : d, 0, d),
      };
      take.trimEndSeconds = Math.max(take.trimStartSeconds, take.trimEndSeconds);
      if (typeof r.mimeType === "string") take.mimeType = r.mimeType;
      if (typeof r.error === "string") take.error = r.error;
      if (take.status === "uploading") {
        take.status = "failed";
        take.error = take.error ?? "Upload interrupted";
      } else if (take.status === "recording") {
        take.status = "interrupted";
      }
      mgr.takes.push(take);
    }
    mgr.counter = Math.max(num(raw.counter), mgr.takes.length);
    const sel = mgr.takes.find((t) => t.id === raw.selectedId);
    mgr.selectedId = sel && selectable(sel) ? sel.id : undefined;
    return mgr;
  }

  private async runUpload(take: Take): Promise<Take> {
    take.status = "uploading";
    delete take.error;
    const snapshot = copy(take);
    try {
      await this.deps.upload(snapshot);
      // Only touch the take if it still exists (it may have been discarded meanwhile).
      if (this.takes.includes(take)) {
        take.status = "uploaded";
        delete take.error;
      }
    } catch (e) {
      if (this.takes.includes(take)) {
        take.status = "failed";
        take.error = e instanceof Error ? e.message : String(e);
      }
    } finally {
      this.inflight.delete(take.id);
    }
    return take;
  }

  private create(name: string | undefined, status: TakeStatus, duration: number, mimeType?: string): Take {
    this.counter += 1;
    const id = this.deps.createId ? this.deps.createId() : this.defaultId();
    if (this.takes.some((t) => t.id === id)) throw new Error(`Duplicate take id ${id}`);
    const take: Take = {
      id,
      name: name?.trim() || `Take ${this.counter}`,
      status,
      durationSeconds: duration,
      trimStartSeconds: 0,
      trimEndSeconds: duration,
    };
    if (mimeType) take.mimeType = mimeType;
    this.takes.push(take);
    return take;
  }

  private defaultId(): string {
    let id: string;
    do {
      this.fallbackId += 1;
      id = `take-${this.counter}-${this.fallbackId}`;
    } while (this.takes.some((t) => t.id === id));
    return id;
  }

  private get(id: string): Take {
    const take = this.takes.find((t) => t.id === id);
    if (!take) throw new Error(`Unknown take ${id}`);
    return take;
  }
}
