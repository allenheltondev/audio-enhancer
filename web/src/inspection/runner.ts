// Pure inspection run logic: no React, no DOM. Unit tested in runner.test.ts.
//
// An InspectionRunner runs a set of checks over one source (a track, at one revision of its
// edits) and holds the results. A check is a plain object with an id and an async run(ctx); the
// runner gives each check the source id, the revision, the duration and the chunk descriptors —
// never sample arrays, so an hour-long track is duration/chunkSeconds small objects and memory
// stays bounded — plus isCancelled() and reportProgress(fraction) to cooperate with cancel and
// the progress bar. Checks all start at once and the runner only awaits them, so the UI thread
// stays responsive.
//
// Results are tagged with the source and revision they were produced for. invalidate() marks
// them stale and clears them when the source or its edits change; start() on another source or
// revision, cancel() and invalidate() supersede any run in flight, and late results from a
// superseded run are discarded, never merged into the current snapshot.
//
// One check failing does not fail the run: its id lands in failedChecks, the other checks'
// results stand and summary.partial is true. The state is "error" only when no check produced
// results. retry() reruns just the failed checks of the last finished run. Findings per check
// are capped (maxFindingsPerCheck, default 1000) so a noisy check cannot grow memory without
// bound.
//
// Where the contract leaves a choice, this module takes the literal reading: cancel() discards
// the run's results (state "cancelled", progress frozen where it stopped); invalidate() leaves
// the state alone unless it superseded a run (then "cancelled"), resets progress and retags the
// revision when given one; retry() is a no-op when the last finished run had no failures;
// progress is the mean of the checks' reported fractions (a settled check counts 1) and is 1
// once a run finishes.

/** A revision of the source being inspected: any value that changes when the source or its edits do. */
export type Revision = string | number;

export type InspectionState = "idle" | "running" | "done" | "cancelled" | "error";

/** One thing a check found. Checks may add fields; the runner only reads these three. */
export interface Finding {
  category: string;
  startSeconds: number;
  endSeconds: number;
  [key: string]: unknown;
}

/** A stretch of the source to analyze. Descriptors only, never sample arrays. */
export interface ChunkDescriptor {
  index: number;
  startSeconds: number;
  endSeconds: number;
}

/** What a check gets for one run. */
export interface CheckContext {
  sourceId: string;
  revision: Revision;
  durationSeconds: number;
  chunks: ChunkDescriptor[];
  /** True once this run was cancelled, superseded or invalidated: stop and return. */
  isCancelled(): boolean;
  /** This check's progress, 0-1; the runner averages it over the checks of the run. */
  reportProgress(fraction: number): void;
}

export interface InspectionCheck {
  id: string;
  run(ctx: CheckContext): Promise<Finding[]>;
}

/** The runner's view of a run, at any moment. Results belong to sourceId + revision. */
export interface Snapshot {
  state: InspectionState;
  /** Null before the first start(). */
  sourceId: string | null;
  revision: Revision | null;
  /** 0-1, the mean of the current run's checks; 1 once a run finishes. Frozen by cancel(). */
  progress: number;
  results: { [checkId: string]: Finding[] };
  failedChecks: string[];
  summary: {
    total: number;
    byCategory: { [category: string]: number };
    /** True when at least one check failed. */
    partial: boolean;
  };
  /** True after invalidate(): the source changed and the results were cleared. */
  stale: boolean;
}

export interface StartParams {
  sourceId: string;
  revision: Revision;
  durationSeconds: number;
  /** Length of one chunk, in seconds. Defaults to DEFAULT_CHUNK_SECONDS. */
  chunkSeconds?: number;
}

export interface RunnerDeps {
  checks: readonly InspectionCheck[];
  /** Most findings kept per check, per run. Defaults to DEFAULT_MAX_FINDINGS_PER_CHECK. */
  maxFindingsPerCheck?: number;
}

/** Chunk length when start() is not given chunkSeconds: an hour-long track is 120 descriptors. */
export const DEFAULT_CHUNK_SECONDS = 30;
/** Most findings kept per check unless maxFindingsPerCheck says otherwise. */
export const DEFAULT_MAX_FINDINGS_PER_CHECK = 1000;

interface Run {
  gen: number;
  params: StartParams;
  chunks: ChunkDescriptor[];
  checks: readonly InspectionCheck[];
  fractions: Map<InspectionCheck, number>;
  settled: Set<InspectionCheck>;
  resolve(snapshot: Snapshot): void;
}

/** The last finished run: what retry() reruns the failed checks of. */
interface SettledRun {
  params: StartParams;
  chunks: ChunkDescriptor[];
  results: { [checkId: string]: Finding[] };
  failedChecks: string[];
}

export class InspectionRunner {
  private readonly checks: readonly InspectionCheck[];
  private readonly maxFindings: number;
  /** Incremented whenever a run is superseded; a run's late results are dropped once its gen is stale. */
  private gen = 0;
  private state: InspectionState = "idle";
  private sourceId: string | null = null;
  private revision: Revision | null = null;
  private progress = 0;
  private results: { [checkId: string]: Finding[] } = {};
  private failedChecks: string[] = [];
  private stale = false;
  private active: Run | null = null;
  private lastSettled: SettledRun | null = null;

  constructor(deps: RunnerDeps) {
    this.checks = deps.checks;
    const cap = deps.maxFindingsPerCheck;
    this.maxFindings =
      typeof cap === "number" && Number.isFinite(cap) ? Math.max(0, Math.floor(cap)) : DEFAULT_MAX_FINDINGS_PER_CHECK;
  }

  /**
   * Runs every check over the source at `params.revision`, superseding any run in flight (its
   * promise resolves with a "cancelled" snapshot and its late results are discarded). Resolves
   * with the final snapshot once every check has settled.
   */
  start(params: StartParams): Promise<Snapshot> {
    const gen = ++this.gen;
    this.supersedeActive();
    this.lastSettled = null;
    this.state = "running";
    this.sourceId = params.sourceId;
    this.revision = params.revision;
    this.progress = 0;
    this.results = {};
    this.failedChecks = [];
    this.stale = false;
    const chunks = buildChunks(params.durationSeconds, params.chunkSeconds ?? DEFAULT_CHUNK_SECONDS);
    return this.launch(gen, params, chunks, this.checks);
  }

  /**
   * Stops the run in flight, if any: the state becomes "cancelled", its results are discarded
   * and its late results are dropped; its start() promise resolves with the cancelled snapshot.
   * A no-op when no run is in flight.
   */
  cancel(): void {
    if (!this.active) return;
    ++this.gen;
    this.supersedeActive();
    this.state = "cancelled";
    this.results = {};
    this.failedChecks = [];
    this.lastSettled = null;
  }

  /**
   * Reruns the failed checks of the last finished run, keeping the results the other checks
   * produced. A no-op, resolving with the current snapshot, when that run had no failures or
   * there is no finished run to retry.
   */
  retry(): Promise<Snapshot> {
    const last = this.lastSettled;
    if (!last || last.failedChecks.length === 0) return Promise.resolve(this.snapshot());
    const gen = ++this.gen;
    this.supersedeActive();
    const failed = new Set(last.failedChecks);
    this.state = "running";
    this.sourceId = last.params.sourceId;
    this.revision = last.params.revision;
    this.progress = 0;
    this.results = copyResults(last.results);
    this.failedChecks = [...last.failedChecks];
    this.stale = false;
    return this.launch(gen, last.params, last.chunks, this.checks.filter((check) => failed.has(check.id)));
  }

  /**
   * Marks the results stale and clears them: the source or its edits changed. With a revision,
   * the snapshot is retagged with it. A run in flight is superseded (its promise resolves
   * "cancelled", the state becomes "cancelled") so its late results cannot land on the new
   * revision.
   */
  invalidate(revision?: Revision): void {
    const running = this.active !== null;
    ++this.gen;
    this.supersedeActive();
    if (running) this.state = "cancelled";
    this.results = {};
    this.failedChecks = [];
    this.progress = 0;
    this.stale = true;
    this.lastSettled = null;
    if (revision !== undefined) this.revision = revision;
  }

  /** The current snapshot. A copy: mutating it does not affect the runner. */
  snapshot(): Snapshot {
    const results: { [checkId: string]: Finding[] } = {};
    const byCategory: { [category: string]: number } = {};
    let total = 0;
    for (const [id, findings] of Object.entries(this.results)) {
      results[id] = [...findings];
      for (const finding of findings) {
        total += 1;
        byCategory[finding.category] = (byCategory[finding.category] ?? 0) + 1;
      }
    }
    return {
      state: this.state,
      sourceId: this.sourceId,
      revision: this.revision,
      progress: this.progress,
      results,
      failedChecks: [...this.failedChecks],
      summary: { total, byCategory, partial: this.failedChecks.length > 0 },
      stale: this.stale,
    };
  }

  private launch(
    gen: number,
    params: StartParams,
    chunks: ChunkDescriptor[],
    checks: readonly InspectionCheck[],
  ): Promise<Snapshot> {
    let resolve!: (snapshot: Snapshot) => void;
    const promise = new Promise<Snapshot>((r) => {
      resolve = r;
    });
    const run: Run = { gen, params, chunks, checks, fractions: new Map(), settled: new Set(), resolve };
    this.active = run;
    void this.execute(run);
    return promise;
  }

  private async execute(run: Run): Promise<void> {
    await Promise.all(run.checks.map((check) => this.runOne(run, check)));
    if (run.gen !== this.gen) return; // superseded: the promise was already resolved
    this.active = null;
    this.progress = 1;
    this.state = this.failedChecks.length === 0 || Object.keys(this.results).length > 0 ? "done" : "error";
    this.lastSettled = {
      params: run.params,
      chunks: run.chunks,
      results: copyResults(this.results),
      failedChecks: [...this.failedChecks],
    };
    run.resolve(this.snapshot());
  }

  private async runOne(run: Run, check: InspectionCheck): Promise<void> {
    const ctx: CheckContext = {
      sourceId: run.params.sourceId,
      revision: run.params.revision,
      durationSeconds: run.params.durationSeconds,
      chunks: run.chunks,
      isCancelled: () => run.gen !== this.gen,
      reportProgress: (fraction) => {
        if (run.gen !== this.gen || run.settled.has(check)) return;
        run.fractions.set(check, clamp01(fraction));
        this.recomputeProgress(run);
      },
    };
    try {
      const returned = await check.run(ctx);
      if (run.gen !== this.gen) return; // late result of a superseded run: discard it
      run.settled.add(check);
      this.results[check.id] = this.capFindings(Array.isArray(returned) ? returned : []);
      this.failedChecks = this.failedChecks.filter((id) => id !== check.id);
    } catch {
      if (run.gen !== this.gen) return; // late failure of a superseded run: ignore it
      run.settled.add(check);
      delete this.results[check.id];
      if (!this.failedChecks.includes(check.id)) this.failedChecks.push(check.id);
    }
    this.recomputeProgress(run);
  }

  /** Progress is the mean of the run's checks: a settled check counts 1, a running one its last report. */
  private recomputeProgress(run: Run): void {
    if (run.gen !== this.gen) return;
    if (run.checks.length === 0) {
      this.progress = 1;
      return;
    }
    let sum = 0;
    for (const check of run.checks) sum += run.settled.has(check) ? 1 : (run.fractions.get(check) ?? 0);
    this.progress = clamp01(sum / run.checks.length);
  }

  /**
   * Resolves the run in flight, if any, with a cancelled snapshot of it (results cleared).
   * Callers increment the gen first and reset the public fields after, so the resolved snapshot
   * still describes the superseded run.
   */
  private supersedeActive(): void {
    const run = this.active;
    if (!run) return;
    this.active = null;
    run.resolve({
      ...this.snapshot(),
      state: "cancelled",
      results: {},
      failedChecks: [],
      summary: { total: 0, byCategory: {}, partial: false },
    });
  }

  private capFindings(findings: Finding[]): Finding[] {
    const valid = findings.filter((finding): finding is Finding => isFinding(finding));
    return valid.length > this.maxFindings ? valid.slice(0, this.maxFindings) : valid;
  }
}

const ms = (x: number) => Math.round(x * 1000) / 1000;

function clamp01(fraction: number): number {
  return Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 0;
}

/**
 * The chunk descriptors for a duration: one per chunkSeconds, the last clamped to the duration.
 * Times are rounded to milliseconds, as the rest of the app keeps them. A duration that is not a
 * positive finite number has no chunks.
 */
function buildChunks(durationSeconds: number, chunkSeconds: number): ChunkDescriptor[] {
  const duration = Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds : 0;
  const size = Number.isFinite(chunkSeconds) && chunkSeconds > 0 ? chunkSeconds : DEFAULT_CHUNK_SECONDS;
  const chunks: ChunkDescriptor[] = [];
  for (let index = 0; index * size < duration; index++) {
    const start = ms(index * size);
    const end = ms(Math.min((index + 1) * size, duration));
    chunks.push({ index, startSeconds: start, endSeconds: Math.max(end, start) });
  }
  return chunks;
}

/** The least a finding must look like; findings missing any of this are dropped. */
function isFinding(value: unknown): value is Finding {
  if (typeof value !== "object" || value === null) return false;
  const finding = value as Record<string, unknown>;
  return (
    typeof finding.category === "string" &&
    typeof finding.startSeconds === "number" &&
    Number.isFinite(finding.startSeconds) &&
    typeof finding.endSeconds === "number" &&
    Number.isFinite(finding.endSeconds)
  );
}

function copyResults(results: { [checkId: string]: Finding[] }): { [checkId: string]: Finding[] } {
  const copy: { [checkId: string]: Finding[] } = {};
  for (const [id, findings] of Object.entries(results)) copy[id] = [...findings];
  return copy;
}
