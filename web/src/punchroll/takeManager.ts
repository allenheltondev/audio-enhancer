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

export type CompleteTakeInput = {
  recordedDurationSeconds: number;
  leadInSeconds?: number;
  cueSeconds?: number;
  mimeType?: string;
};

type Snapshot = { takes: Take[]; selectedId: string | null; counter: number };

const STATUSES: TakeStatus[] = ["recording", "interrupted", "local", "uploading", "uploaded", "failed"];

const finite = (n: number | undefined): number => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0);

const errorMessage = (e: unknown): string => (e instanceof Error && e.message ? e.message : String(e || "Upload failed"));

let fallbackCounter = 0;
const defaultId = () =>
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `take-${Date.now().toString(36)}-${(fallbackCounter++).toString(36)}`;

export class TakeManager {
  private takes: Take[] = [];
  private selectedId: string | null = null;
  private counter = 0;
  private inflight = new Map<string, Promise<Take>>();
  private readonly deps: TakeManagerDeps;

  constructor(deps: TakeManagerDeps) {
    this.deps = deps;
  }

  beginTake(name?: string): Take {
    const take: Take = {
      id: this.newId(),
      name: this.nameFor(name),
      status: "recording",
      durationSeconds: 0,
      trimStartSeconds: 0,
      trimEndSeconds: 0,
    };
    this.takes.push(take);
    return { ...take };
  }

  completeTake(id: string, input: CompleteTakeInput): Take {
    const take = this.get(id);
    if (take.status !== "recording") throw new Error(`Take ${id} is not recording`);
    const usable = finite(input.recordedDurationSeconds) - finite(input.leadInSeconds) - finite(input.cueSeconds);
    take.durationSeconds = Math.max(0, usable);
    take.trimStartSeconds = 0;
    take.trimEndSeconds = take.durationSeconds;
    if (input.mimeType) take.mimeType = input.mimeType;
    take.status = "local";
    return { ...take };
  }

  interruptTake(id: string): Take {
    const take = this.get(id);
    if (take.status !== "recording") throw new Error(`Take ${id} is not recording`);
    take.status = "interrupted";
    return { ...take };
  }

  addTake(input: { name?: string; durationSeconds: number; mimeType?: string }): Take {
    const duration = finite(input.durationSeconds);
    const take: Take = {
      id: this.newId(),
      name: this.nameFor(input.name),
      status: "local",
      durationSeconds: duration,
      trimStartSeconds: 0,
      trimEndSeconds: duration,
    };
    if (input.mimeType) take.mimeType = input.mimeType;
    this.takes.push(take);
    return { ...take };
  }

  list(): Take[] {
    return this.takes.map((t) => ({ ...t }));
  }

  selected(): Take | undefined {
    const take = this.takes.find((t) => t.id === this.selectedId);
    return take ? { ...take } : undefined;
  }

  select(id: string): Take {
    const take = this.get(id);
    if (take.status === "recording" || take.status === "interrupted") {
      throw new Error(`Take ${id} is ${take.status} and cannot be selected`);
    }
    this.selectedId = id;
    return { ...take };
  }

  rename(id: string, name: string): Take {
    const take = this.get(id);
    const trimmed = name.trim();
    if (!trimmed) throw new Error("Take name is required");
    take.name = trimmed;
    return { ...take };
  }

  setTrim(id: string, startSeconds: number, endSeconds: number): Take {
    const take = this.get(id);
    if (take.status === "recording" || take.status === "interrupted") {
      throw new Error(`Take ${id} is ${take.status} and cannot be trimmed`);
    }
    const clamp = (n: number) => (Number.isFinite(n) ? Math.min(Math.max(n, 0), take.durationSeconds) : 0);
    const start = clamp(startSeconds);
    take.trimStartSeconds = start;
    take.trimEndSeconds = Math.max(start, clamp(endSeconds));
    return { ...take };
  }

  discard(id: string): void {
    this.get(id);
    this.takes = this.takes.filter((t) => t.id !== id);
    this.inflight.delete(id);
    if (this.selectedId === id) this.selectedId = null;
  }

  uploadTake(id: string): Promise<Take> {
    let take: Take;
    try {
      take = this.get(id);
    } catch (e) {
      return Promise.reject(e);
    }
    if (take.status === "recording" || take.status === "interrupted") {
      return Promise.reject(new Error(`Take ${id} is ${take.status} and cannot be uploaded`));
    }
    const running = this.inflight.get(id);
    if (running) return running;
    if (take.status === "uploaded") return Promise.resolve({ ...take });

    take.status = "uploading";
    delete take.error;
    const promise = this.run(take);
    this.inflight.set(id, promise);
    return promise;
  }

  retryUpload(id: string): Promise<Take> {
    return this.uploadTake(id);
  }

  serialize(): string {
    const takes = this.takes.map((t) => {
      const copy = { ...t };
      if (copy.status === "recording") copy.status = "interrupted";
      else if (copy.status === "uploading") {
        copy.status = "failed";
        copy.error = "Upload interrupted";
      }
      return copy;
    });
    const selectedId = takes.some((t) => t.id === this.selectedId) ? this.selectedId : null;
    const snapshot: Snapshot = { takes, selectedId, counter: this.counter };
    return JSON.stringify(snapshot);
  }

  static deserialize(json: string, deps: TakeManagerDeps): TakeManager {
    const manager = new TakeManager(deps);
    let data: Partial<Snapshot>;
    try {
      data = JSON.parse(json) as Partial<Snapshot>;
    } catch {
      throw new Error("Invalid take data");
    }
    if (!data || !Array.isArray(data.takes)) throw new Error("Invalid take data");
    const seen = new Set<string>();
    for (const raw of data.takes) {
      if (!raw || typeof raw.id !== "string" || seen.has(raw.id) || !STATUSES.includes(raw.status)) {
        throw new Error("Invalid take data");
      }
      seen.add(raw.id);
      const duration = finite(raw.durationSeconds);
      const start = Math.min(finite(raw.trimStartSeconds), duration);
      const take: Take = {
        id: raw.id,
        name: typeof raw.name === "string" ? raw.name : "Take",
        status: raw.status,
        durationSeconds: duration,
        trimStartSeconds: start,
        trimEndSeconds: Math.max(start, Math.min(finite(raw.trimEndSeconds), duration)),
      };
      if (typeof raw.mimeType === "string") take.mimeType = raw.mimeType;
      if (typeof raw.error === "string") take.error = raw.error;
      if (take.status === "recording") take.status = "interrupted";
      if (take.status === "uploading") {
        take.status = "failed";
        take.error = take.error || "Upload interrupted";
      }
      manager.takes.push(take);
    }
    manager.counter = Math.max(finite(data.counter), manager.takes.length);
    const sel = manager.takes.find((t) => t.id === data.selectedId);
    if (sel && sel.status !== "interrupted") manager.selectedId = sel.id;
    return manager;
  }

  private async run(take: Take): Promise<Take> {
    const id = take.id;
    let error: string | undefined;
    try {
      await this.deps.upload({ ...take });
    } catch (e) {
      error = errorMessage(e);
    }
    // Only touch this take, and only if it is still the upload we started.
    const current = this.takes.find((t) => t.id === id);
    if (current && current.status === "uploading") {
      if (error === undefined) {
        current.status = "uploaded";
        delete current.error;
      } else {
        current.status = "failed";
        current.error = error;
      }
    }
    this.inflight.delete(id);
    const result = current ?? take;
    return { ...result };
  }

  private get(id: string): Take {
    const take = this.takes.find((t) => t.id === id);
    if (!take) throw new Error(`Unknown take ${id}`);
    return take;
  }

  private newId(): string {
    const make = this.deps.createId ?? defaultId;
    let id = make();
    while (this.takes.some((t) => t.id === id)) id = make();
    return id;
  }

  private nameFor(name?: string): string {
    this.counter += 1;
    const trimmed = name?.trim();
    return trimmed ? trimmed : `Take ${this.counter}`;
  }
}
