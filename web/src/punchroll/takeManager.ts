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
  upload(take: Take): Promise<void>;
  createId?: () => string;
}

export interface CompleteTakeInput {
  recordedDurationSeconds: number;
  leadInSeconds?: number;
  cueSeconds?: number;
  mimeType?: string;
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const nonNeg = (n: number | undefined) => (Number.isFinite(n) && (n as number) > 0 ? (n as number) : 0);
const STATUSES: TakeStatus[] = ["recording", "interrupted", "local", "uploading", "uploaded", "failed"];

export class TakeManager {
  private takes: Take[] = [];
  private selectedId: string | null = null;
  private inflight = new Map<string, Promise<Take>>();
  private counter = 0;
  private readonly deps: TakeManagerDeps;

  constructor(deps: TakeManagerDeps) {
    this.deps = deps;
  }

  private newId(): string {
    if (this.deps.createId) return this.deps.createId();
    let id: string;
    do {
      this.counter += 1;
      id = `take-${this.counter}`;
    } while (this.takes.some((t) => t.id === id));
    return id;
  }

  private get(id: string): Take {
    const t = this.takes.find((x) => x.id === id);
    if (!t) throw new Error(`Unknown take: ${id}`);
    return t;
  }

  private nextName(): string {
    return `Take ${this.takes.length + 1}`;
  }

  private static copy(t: Take): Take {
    return { ...t };
  }

  private static selectable(t: Take): boolean {
    return t.status !== "recording" && t.status !== "interrupted";
  }

  beginTake(name?: string): Take {
    const id = this.newId();
    if (this.takes.some((t) => t.id === id)) throw new Error(`Duplicate take id: ${id}`);
    const take: Take = {
      id,
      name: name?.trim() || this.nextName(),
      status: "recording",
      durationSeconds: 0,
      trimStartSeconds: 0,
      trimEndSeconds: 0,
    };
    this.takes.push(take);
    return TakeManager.copy(take);
  }

  completeTake(id: string, input: CompleteTakeInput): Take {
    const t = this.get(id);
    if (t.status !== "recording") throw new Error(`Take ${id} is not recording`);
    const duration = Math.max(
      0,
      nonNeg(input.recordedDurationSeconds) - nonNeg(input.leadInSeconds) - nonNeg(input.cueSeconds),
    );
    t.durationSeconds = duration;
    t.trimStartSeconds = 0;
    t.trimEndSeconds = duration;
    if (input.mimeType) t.mimeType = input.mimeType;
    t.status = "local";
    if (this.selectedId === null) this.selectedId = t.id;
    return TakeManager.copy(t);
  }

  interruptTake(id: string): Take {
    const t = this.get(id);
    if (t.status !== "recording") throw new Error(`Take ${id} is not recording`);
    t.status = "interrupted";
    return TakeManager.copy(t);
  }

  addTake(input: { name?: string; durationSeconds: number; mimeType?: string }): Take {
    const id = this.newId();
    if (this.takes.some((t) => t.id === id)) throw new Error(`Duplicate take id: ${id}`);
    const duration = nonNeg(input.durationSeconds);
    const take: Take = {
      id,
      name: input.name?.trim() || this.nextName(),
      status: "local",
      durationSeconds: duration,
      trimStartSeconds: 0,
      trimEndSeconds: duration,
    };
    if (input.mimeType) take.mimeType = input.mimeType;
    this.takes.push(take);
    if (this.selectedId === null) this.selectedId = id;
    return TakeManager.copy(take);
  }

  list(): Take[] {
    return this.takes.map(TakeManager.copy);
  }

  selected(): Take | undefined {
    if (this.selectedId === null) return undefined;
    const t = this.takes.find((x) => x.id === this.selectedId);
    return t ? TakeManager.copy(t) : undefined;
  }

  select(id: string): Take {
    const t = this.get(id);
    if (!TakeManager.selectable(t)) throw new Error(`Take ${id} is ${t.status} and cannot be selected`);
    this.selectedId = id;
    return TakeManager.copy(t);
  }

  rename(id: string, name: string): Take {
    const t = this.get(id);
    const trimmed = name.trim();
    if (!trimmed) throw new Error("Take name must not be empty");
    t.name = trimmed;
    return TakeManager.copy(t);
  }

  setTrim(id: string, startSeconds: number, endSeconds: number): Take {
    const t = this.get(id);
    if (!Number.isFinite(startSeconds) || !Number.isFinite(endSeconds)) throw new Error("Trim must be finite");
    const start = clamp(startSeconds, 0, t.durationSeconds);
    const end = clamp(endSeconds, start, t.durationSeconds);
    t.trimStartSeconds = start;
    t.trimEndSeconds = end;
    return TakeManager.copy(t);
  }

  discard(id: string): void {
    this.get(id);
    this.takes = this.takes.filter((t) => t.id !== id);
    this.inflight.delete(id);
    if (this.selectedId === id) this.selectedId = null;
  }

  uploadTake(id: string): Promise<Take> {
    let t: Take;
    try {
      t = this.get(id);
    } catch (e) {
      return Promise.reject(e);
    }
    if (!TakeManager.selectable(t)) {
      return Promise.reject(new Error(`Take ${id} is ${t.status} and cannot be uploaded`));
    }
    const running = this.inflight.get(id);
    if (running) return running;
    if (t.status === "uploaded") return Promise.resolve(TakeManager.copy(t));

    t.status = "uploading";
    delete t.error;
    const snapshot = TakeManager.copy(t);
    const runRef: { p?: Promise<Take> } = {};
    const run: Promise<Take> = (async () => {
      let failure: string | undefined;
      try {
        await this.deps.upload(snapshot);
      } catch (e) {
        failure = e instanceof Error ? e.message : String(e);
        if (!failure) failure = "Upload failed";
      }
      // Only touch the take this upload belongs to, and only if it still exists.
      const current = this.takes.find((x) => x === t);
      if (current) {
        if (failure === undefined) {
          current.status = "uploaded";
          delete current.error;
        } else {
          current.status = "failed";
          current.error = failure;
        }
      }
      if (this.inflight.get(id) === runRef.p) this.inflight.delete(id);
      return TakeManager.copy(t);
    })();
    runRef.p = run;
    this.inflight.set(id, run);
    return run;
  }

  retryUpload(id: string): Promise<Take> {
    let t: Take;
    try {
      t = this.get(id);
    } catch (e) {
      return Promise.reject(e);
    }
    if (t.status === "uploading") return this.uploadTake(id);
    if (t.status !== "failed") return Promise.reject(new Error(`Take ${id} is ${t.status} and cannot be retried`));
    return this.uploadTake(id);
  }

  serialize(): string {
    const takes = this.takes.map((t) => {
      const c = TakeManager.copy(t);
      if (c.status === "recording") c.status = "interrupted";
      else if (c.status === "uploading") {
        c.status = "failed";
        c.error = "Upload interrupted";
      }
      return c;
    });
    const sel = takes.find((t) => t.id === this.selectedId);
    return JSON.stringify({ version: 1, takes, selectedId: sel && TakeManager.selectable(sel) ? sel.id : null });
  }

  static deserialize(json: string, deps: TakeManagerDeps): TakeManager {
    const data = JSON.parse(json);
    if (!data || !Array.isArray(data.takes)) throw new Error("Invalid take data");
    const m = new TakeManager(deps);
    const seen = new Set<string>();
    for (const raw of data.takes) {
      if (!raw || typeof raw.id !== "string" || seen.has(raw.id) || !STATUSES.includes(raw.status)) {
        throw new Error("Invalid take data");
      }
      seen.add(raw.id);
      const duration = nonNeg(raw.durationSeconds);
      const start = clamp(Number(raw.trimStartSeconds) || 0, 0, duration);
      const end = clamp(Number.isFinite(Number(raw.trimEndSeconds)) ? Number(raw.trimEndSeconds) : duration, start, duration);
      let status: TakeStatus = raw.status;
      let error: string | undefined = typeof raw.error === "string" ? raw.error : undefined;
      if (status === "recording") status = "interrupted";
      if (status === "uploading") {
        status = "failed";
        error = error ?? "Upload interrupted";
      }
      const take: Take = {
        id: raw.id,
        name: typeof raw.name === "string" ? raw.name : `Take ${m.takes.length + 1}`,
        status,
        durationSeconds: duration,
        trimStartSeconds: start,
        trimEndSeconds: end,
      };
      if (typeof raw.mimeType === "string") take.mimeType = raw.mimeType;
      if (status === "failed" && error) take.error = error;
      m.takes.push(take);
    }
    const sel = m.takes.find((t) => t.id === data.selectedId);
    if (sel && TakeManager.selectable(sel)) m.selectedId = sel.id;
    return m;
  }
}
