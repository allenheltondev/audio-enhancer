export interface Finding {
  category: string;
  startSeconds: number;
  endSeconds: number;
  [key: string]: unknown;
}

export interface Chunk {
  index: number;
  startSeconds: number;
  endSeconds: number;
}

export interface CheckContext {
  sourceId: string;
  revision: number | string;
  durationSeconds: number;
  chunks: Chunk[];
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
  sourceId: string;
  revision: number | string;
  progress: number;
  results: Record<string, Finding[]>;
  failedChecks: string[];
  summary: { total: number; byCategory: Record<string, number>; partial: boolean };
  stale: boolean;
}

export interface StartParams {
  sourceId: string;
  revision: number | string;
  durationSeconds: number;
  chunkSeconds?: number;
}

export const DEFAULT_CHUNK_SECONDS = 30;
export const DEFAULT_MAX_FINDINGS_PER_CHECK = 1000;

export function buildChunks(durationSeconds: number, chunkSeconds: number): Chunk[] {
  const duration = Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds : 0;
  const size = Number.isFinite(chunkSeconds) && chunkSeconds > 0 ? chunkSeconds : DEFAULT_CHUNK_SECONDS;
  const count = Math.ceil(duration / size);
  const chunks: Chunk[] = [];
  for (let index = 0; index < count; index++) {
    chunks.push({ index, startSeconds: index * size, endSeconds: Math.min(duration, (index + 1) * size) });
  }
  return chunks;
}

const clamp01 = (n: number) => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0);

export class InspectionRunner {
  private readonly checks: InspectionCheck[];
  private readonly maxFindings: number;
  private params: StartParams | null = null;
  private runId = 0;
  private state: InspectionState = 'idle';
  private sourceId = '';
  private revision: number | string = '';
  private stale = false;
  private results: Record<string, Finding[]> = {};
  private failed: string[] = [];
  private checkProgress: Record<string, number> = {};
  private listeners = new Set<() => void>();

  constructor(deps: { checks: InspectionCheck[]; maxFindingsPerCheck?: number }) {
    this.checks = deps.checks;
    const max = deps.maxFindingsPerCheck;
    this.maxFindings = Math.min(
      DEFAULT_MAX_FINDINGS_PER_CHECK,
      typeof max === 'number' && Number.isFinite(max) && max >= 0 ? Math.floor(max) : DEFAULT_MAX_FINDINGS_PER_CHECK,
    );
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  start(params: StartParams): Promise<Snapshot> {
    this.params = { ...params };
    this.sourceId = params.sourceId;
    this.revision = params.revision;
    this.stale = false;
    this.results = {};
    this.failed = [];
    this.checkProgress = {};
    return this.execute(this.checks);
  }

  retry(): Promise<Snapshot> {
    if (!this.params) return Promise.resolve(this.snapshot());
    this.params = { ...this.params, sourceId: this.sourceId, revision: this.revision };
    const toRun = this.stale
      ? this.checks
      : this.checks.filter((c) => !(c.id in this.results));
    if (this.stale) {
      this.results = {};
      this.checkProgress = {};
    }
    this.stale = false;
    this.failed = this.failed.filter((id) => !toRun.some((c) => c.id === id));
    return this.execute(toRun);
  }

  cancel(): void {
    if (this.state !== 'running') return;
    this.runId++;
    this.state = 'cancelled';
    this.emit();
  }

  invalidate(revision?: number | string): void {
    this.runId++;
    if (revision !== undefined) this.revision = revision;
    this.results = {};
    this.failed = [];
    this.checkProgress = {};
    this.stale = true;
    this.state = 'idle';
    this.emit();
  }

  snapshot(): Snapshot {
    const results: Record<string, Finding[]> = {};
    const byCategory: Record<string, number> = {};
    let total = 0;
    for (const [id, findings] of Object.entries(this.results)) {
      results[id] = findings.slice();
      for (const f of findings) {
        total++;
        byCategory[f.category] = (byCategory[f.category] ?? 0) + 1;
      }
    }
    const incomplete =
      this.state === 'cancelled' || (this.state === 'running' && Object.keys(this.results).length > 0);
    return {
      state: this.state,
      sourceId: this.sourceId,
      revision: this.revision,
      progress: this.progress(),
      results,
      failedChecks: this.failed.slice(),
      summary: { total, byCategory, partial: this.failed.length > 0 || incomplete },
      stale: this.stale,
    };
  }

  private progress(): number {
    if (this.state === 'done') return 1;
    if (this.checks.length === 0) return 0;
    let sum = 0;
    for (const c of this.checks) sum += c.id in this.results ? 1 : this.checkProgress[c.id] ?? 0;
    return sum / this.checks.length;
  }

  private emit(): void {
    for (const l of this.listeners) l();
  }

  private async execute(toRun: InspectionCheck[]): Promise<Snapshot> {
    const id = ++this.runId;
    const params = this.params!;
    const current = () => id === this.runId;
    const chunks = buildChunks(params.durationSeconds, params.chunkSeconds ?? DEFAULT_CHUNK_SECONDS);
    this.state = 'running';
    this.emit();

    await Promise.all(
      toRun.map(async (check) => {
        const ctx: CheckContext = {
          sourceId: params.sourceId,
          revision: params.revision,
          durationSeconds: params.durationSeconds,
          chunks,
          isCancelled: () => !current(),
          reportProgress: (fraction) => {
            if (!current()) return;
            this.checkProgress[check.id] = clamp01(fraction);
            this.emit();
          },
        };
        try {
          const found = await check.run(ctx);
          if (!current()) return;
          this.results[check.id] = (Array.isArray(found) ? found : []).slice(0, this.maxFindings);
        } catch {
          if (!current()) return;
          if (!this.failed.includes(check.id)) this.failed.push(check.id);
        }
      }),
    );

    if (current()) {
      this.state = this.failed.length > 0 && Object.keys(this.results).length === 0 ? 'error' : 'done';
      this.emit();
    }
    return this.snapshot();
  }
}
