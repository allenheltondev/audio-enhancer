export interface Finding {
  category: string;
  startSeconds: number;
  endSeconds: number;
  [key: string]: unknown;
}

export interface ChunkDescriptor {
  index: number;
  startSeconds: number;
  endSeconds: number;
}

export interface CheckContext {
  sourceId: string;
  revision: number | string;
  durationSeconds: number;
  chunks: ChunkDescriptor[];
  isCancelled(): boolean;
  reportProgress(fraction: number): void;
}

export interface InspectionCheck {
  id: string;
  run(ctx: CheckContext): Promise<Finding[]>;
}

export type InspectionState = 'idle' | 'running' | 'done' | 'cancelled' | 'error';

export interface Snapshot {
  state: InspectionState;
  sourceId: string | null;
  revision: number | string | null;
  progress: number;
  results: Record<string, Finding[]>;
  failedChecks: string[];
  summary: { total: number; byCategory: Record<string, number>; partial: boolean };
  stale: boolean;
}

export interface StartOptions {
  sourceId: string;
  revision: number | string;
  durationSeconds: number;
  chunkSeconds?: number;
}

const DEFAULT_CHUNK_SECONDS = 30;
const DEFAULT_MAX_FINDINGS = 1000;

export function buildChunks(durationSeconds: number, chunkSeconds: number): ChunkDescriptor[] {
  const chunks: ChunkDescriptor[] = [];
  if (!(durationSeconds > 0)) return chunks;
  const size = chunkSeconds > 0 ? chunkSeconds : DEFAULT_CHUNK_SECONDS;
  const count = Math.ceil(durationSeconds / size);
  for (let i = 0; i < count; i++) {
    chunks.push({ index: i, startSeconds: i * size, endSeconds: Math.min(durationSeconds, (i + 1) * size) });
  }
  return chunks;
}

export class InspectionRunner {
  private readonly checks: InspectionCheck[];
  private readonly maxFindings: number;
  private opts: (StartOptions & { chunkSeconds: number }) | null = null;
  private runId = 0;
  private state: InspectionState = 'idle';
  private sourceId: string | null = null;
  private revision: number | string | null = null;
  private results: Record<string, Finding[]> = {};
  private failed: string[] = [];
  private checkProgress: Record<string, number> = {};
  private stale = false;

  constructor(deps: { checks: InspectionCheck[]; maxFindingsPerCheck?: number }) {
    this.checks = deps.checks;
    const m = deps.maxFindingsPerCheck;
    this.maxFindings = Math.max(0, Math.min(m !== undefined && Number.isFinite(m) ? Math.floor(m) : DEFAULT_MAX_FINDINGS, DEFAULT_MAX_FINDINGS));
  }

  start(options: StartOptions): Promise<Snapshot> {
    this.opts = { ...options, chunkSeconds: options.chunkSeconds ?? DEFAULT_CHUNK_SECONDS };
    this.sourceId = options.sourceId;
    this.revision = options.revision;
    this.results = {};
    this.failed = [];
    this.checkProgress = {};
    this.stale = false;
    return this.execute(this.checks);
  }

  retry(): Promise<Snapshot> {
    if (!this.opts || this.stale || this.state === 'running') return Promise.resolve(this.snapshot());
    const toRun = this.checks.filter((c) => this.failed.includes(c.id) || (this.state === 'cancelled' && !(c.id in this.results)));
    if (toRun.length === 0) return Promise.resolve(this.snapshot());
    for (const c of toRun) delete this.checkProgress[c.id];
    this.failed = this.failed.filter((id) => !toRun.some((c) => c.id === id));
    return this.execute(toRun);
  }

  cancel(): void {
    if (this.state !== 'running') return;
    this.runId++;
    this.state = 'cancelled';
    this.pendingResolve?.();
  }

  invalidate(newRevision?: number | string): void {
    this.runId++;
    this.pendingResolve?.();
    if (newRevision !== undefined) this.revision = newRevision;
    this.results = {};
    this.failed = [];
    this.checkProgress = {};
    this.stale = true;
    if (this.state === 'running') this.state = 'cancelled';
    else if (this.state === 'done' || this.state === 'error') this.state = 'idle';
  }

  snapshot(): Snapshot {
    const byCategory: Record<string, number> = {};
    let total = 0;
    const results: Record<string, Finding[]> = {};
    for (const [id, list] of Object.entries(this.results)) {
      results[id] = list.slice();
      for (const f of list) {
        byCategory[f.category] = (byCategory[f.category] ?? 0) + 1;
        total++;
      }
    }
    const hasResults = Object.keys(this.results).length > 0;
    return {
      state: this.state,
      sourceId: this.sourceId,
      revision: this.revision,
      progress: this.progress(),
      results,
      failedChecks: this.failed.slice(),
      summary: { total, byCategory, partial: this.failed.length > 0 && hasResults },
      stale: this.stale,
    };
  }

  private pendingResolve: (() => void) | null = null;

  private progress(): number {
    if (this.state === 'done') return 1;
    if (this.checks.length === 0) return 0;
    let sum = 0;
    for (const c of this.checks) sum += c.id in this.results ? 1 : (this.checkProgress[c.id] ?? 0);
    return Math.min(1, sum / this.checks.length);
  }

  private async execute(toRun: InspectionCheck[]): Promise<Snapshot> {
    // Supersede any earlier run: its late results are discarded by the id check.
    this.pendingResolve?.();
    const id = ++this.runId;
    const o = this.opts!;
    this.state = 'running';
    const chunks = buildChunks(o.durationSeconds, o.chunkSeconds);
    const live = () => id === this.runId;

    const cancelled = new Promise<void>((resolve) => {
      this.pendingResolve = resolve;
    });

    const runOne = async (check: InspectionCheck) => {
      const ctx: CheckContext = {
        sourceId: o.sourceId,
        revision: o.revision,
        durationSeconds: o.durationSeconds,
        chunks,
        isCancelled: () => !live(),
        reportProgress: (f) => {
          if (!live() || !Number.isFinite(f)) return;
          this.checkProgress[check.id] = Math.max(this.checkProgress[check.id] ?? 0, Math.min(1, Math.max(0, f)));
        },
      };
      try {
        const found = await check.run(ctx);
        if (!live()) return;
        this.results[check.id] = (Array.isArray(found) ? found : []).slice(0, this.maxFindings);
      } catch {
        if (!live()) return;
        if (!this.failed.includes(check.id)) this.failed.push(check.id);
      }
    };

    await Promise.race([Promise.all(toRun.map(runOne)), cancelled]);

    if (live()) {
      this.pendingResolve = null;
      this.state = this.failed.length > 0 && Object.keys(this.results).length === 0 ? 'error' : 'done';
    }
    return this.snapshot();
  }
}
