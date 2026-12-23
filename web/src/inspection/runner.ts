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

export interface StartParams {
  sourceId: string;
  revision: number | string;
  durationSeconds: number;
  chunkSeconds?: number;
}

export type RunnerState = 'idle' | 'running' | 'done' | 'cancelled' | 'error';

export interface Snapshot {
  state: RunnerState;
  sourceId: string;
  revision: number | string;
  progress: number;
  results: Record<string, Finding[]>;
  failedChecks: string[];
  summary: { total: number; byCategory: Record<string, number>; partial: boolean };
  stale: boolean;
}

export const DEFAULT_CHUNK_SECONDS = 30;
export const DEFAULT_MAX_FINDINGS_PER_CHECK = 1000;
const MAX_CHUNKS = 5000;

export function buildChunks(durationSeconds: number, chunkSeconds = DEFAULT_CHUNK_SECONDS): Chunk[] {
  const duration = Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds : 0;
  let size = Number.isFinite(chunkSeconds) && chunkSeconds > 0 ? chunkSeconds : DEFAULT_CHUNK_SECONDS;
  size = Math.max(size, duration / MAX_CHUNKS);
  const chunks: Chunk[] = [];
  for (let i = 0, start = 0; start < duration; i++, start = i * size) {
    chunks.push({ index: i, startSeconds: start, endSeconds: Math.min(duration, start + size) });
  }
  return chunks;
}

export class InspectionRunner {
  private readonly checks: InspectionCheck[];
  private readonly maxFindings: number;
  private runId = 0;
  private params: StartParams | null = null;
  private state: RunnerState = 'idle';
  private sourceId = '';
  private revision: number | string = 0;
  private results: Record<string, Finding[]> = {};
  private failed: string[] = [];
  private stale = false;
  private checkProgress: Record<string, number> = {};

  constructor(deps: { checks: InspectionCheck[]; maxFindingsPerCheck?: number }) {
    this.checks = deps.checks;
    const max = deps.maxFindingsPerCheck;
    this.maxFindings =
      max !== undefined && Number.isFinite(max) && max >= 0
        ? Math.min(Math.floor(max), DEFAULT_MAX_FINDINGS_PER_CHECK)
        : DEFAULT_MAX_FINDINGS_PER_CHECK;
  }

  start(params: StartParams): Promise<Snapshot> {
    this.params = { ...params };
    this.sourceId = params.sourceId;
    this.revision = params.revision;
    this.results = {};
    this.failed = [];
    this.stale = false;
    return this.execute(this.checks);
  }

  retry(): Promise<Snapshot> {
    if (!this.params) return Promise.resolve(this.snapshot());
    if (this.stale) {
      this.params = { ...this.params, revision: this.revision };
      this.results = {};
      this.failed = [];
      this.stale = false;
      return this.execute(this.checks);
    }
    const ids = new Set(this.failed);
    const toRun = this.state === 'cancelled' || this.state === 'running'
      ? this.checks.filter((c) => !(c.id in this.results))
      : this.checks.filter((c) => ids.has(c.id));
    return this.execute(toRun);
  }

  cancel(): void {
    if (this.state !== 'running') return;
    this.runId++;
    this.state = 'cancelled';
  }

  invalidate(revision?: number | string): void {
    this.runId++;
    if (revision !== undefined) this.revision = revision;
    this.results = {};
    this.failed = [];
    this.checkProgress = {};
    this.stale = true;
    if (this.state === 'running') this.state = 'cancelled';
    else if (this.state === 'done' || this.state === 'error') this.state = 'idle';
  }

  snapshot(): Snapshot {
    const results: Record<string, Finding[]> = {};
    const byCategory: Record<string, number> = {};
    let total = 0;
    for (const [id, list] of Object.entries(this.results)) {
      results[id] = list.slice();
      for (const f of list) {
        byCategory[f.category] = (byCategory[f.category] ?? 0) + 1;
        total++;
      }
    }
    return {
      state: this.state,
      sourceId: this.sourceId,
      revision: this.revision,
      progress: this.progress(),
      results,
      failedChecks: this.failed.slice(),
      summary: { total, byCategory, partial: this.failed.length > 0 },
      stale: this.stale,
    };
  }

  private progress(): number {
    if (this.state === 'done') return 1;
    const n = this.checks.length;
    if (n === 0) return this.state === 'idle' ? 0 : 1;
    let sum = 0;
    for (const c of this.checks) sum += c.id in this.results || c.id in this.checkProgress
      ? (c.id in this.results ? 1 : this.checkProgress[c.id] ?? 0)
      : 0;
    return Math.min(1, Math.max(0, sum / n));
  }

  private async execute(toRun: InspectionCheck[]): Promise<Snapshot> {
    const id = ++this.runId;
    const params = this.params!;
    const live = () => id === this.runId;
    this.state = 'running';
    this.failed = [];
    for (const c of toRun) delete this.checkProgress[c.id];
    const chunks = buildChunks(params.durationSeconds, params.chunkSeconds);

    await Promise.all(
      toRun.map(async (check) => {
        const ctx: CheckContext = {
          sourceId: params.sourceId,
          revision: params.revision,
          durationSeconds: params.durationSeconds,
          chunks,
          isCancelled: () => !live(),
          reportProgress: (fraction) => {
            if (!live() || !Number.isFinite(fraction)) return;
            this.checkProgress[check.id] = Math.min(1, Math.max(0, fraction));
          },
        };
        try {
          const found = await check.run(ctx);
          if (!live()) return;
          this.results[check.id] = (Array.isArray(found) ? found : []).slice(0, this.maxFindings);
        } catch {
          if (!live()) return;
          this.failed.push(check.id);
        }
      }),
    );

    if (live()) {
      this.checkProgress = {};
      this.state = this.checks.length > 0 && this.failed.length === this.checks.length ? 'error' : 'done';
    }
    return this.snapshot();
  }
}
