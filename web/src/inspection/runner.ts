// Audio inspection: running checks over a source's audio and collecting their findings.
//
// The runner is framework-free (no React, no DOM): the editor drives it and reads snapshots.
// Checks receive chunk descriptors (index and time range), never sample arrays, so an hour-long
// track costs duration/chunkSeconds small objects rather than decoded audio. Findings per check
// are capped to bound memory. A superseded run (cancel, source switch, re-start) has its late
// results discarded. Unit tested in runner.test.ts.

// ---------------------------------------------------------------------------------------------
// Types

/** One problem a check found, by time range. Checks may add fields. */
export interface Finding {
  category: string;
  startSeconds: number;
  endSeconds: number;
  [key: string]: unknown;
}

/** A slice of the timeline a check can look at: descriptors only, never samples. */
export interface ChunkDescriptor {
  index: number;
  startSeconds: number;
  endSeconds: number;
}

/** What a check gets when it runs. */
export interface CheckContext {
  sourceId: string;
  revision: string | number;
  durationSeconds: number;
  chunks: ChunkDescriptor[];
  isCancelled(): boolean;
  reportProgress(fraction: number): void;
}

/** One inspection check. */
export interface Check {
  id: string;
  run(ctx: CheckContext): Promise<Finding[]>;
}

export type InspectionState = "idle" | "running" | "done" | "cancelled" | "error";

/** The runner's state at a moment: what is running, what was found. */
export interface Snapshot {
  state: InspectionState;
  sourceId: string | null;
  revision: string | number | null;
  /** 0-1 across the checks of the current run. */
  progress: number;
  results: { [checkId: string]: Finding[] };
  failedChecks: string[];
  summary: {
    total: number;
    byCategory: { [category: string]: number };
    /** Some checks failed; the results are incomplete. */
    partial: boolean;
  };
  /** The results were invalidated by a revision change. */
  stale: boolean;
}

/** What `start` takes: the source to analyze and the revision to tag results with. */
export interface StartOptions {
  sourceId: string;
  revision: string | number;
  durationSeconds: number;
  chunkSeconds?: number;
}

// ---------------------------------------------------------------------------------------------
// Chunking

/** Default chunk length: an hour-long track is 120 descriptors at this size. */
export const DEFAULT_CHUNK_SECONDS = 30;

/** Upper bound on findings kept per check, bounding memory on a long track. */
export const DEFAULT_MAX_FINDINGS_PER_CHECK = 1000;

/** Splits a duration into chunk descriptors of `chunkSeconds` each (the last one shorter). */
export function buildChunks(durationSeconds: number, chunkSeconds = DEFAULT_CHUNK_SECONDS): ChunkDescriptor[] {
  const duration = Math.max(0, durationSeconds);
  const size = Math.max(0.001, chunkSeconds);
  const count = Math.max(1, Math.ceil(duration / size));
  return Array.from({ length: count }, (_, index) => ({
    index,
    startSeconds: index * size,
    endSeconds: Math.min((index + 1) * size, duration),
  }));
}

// ---------------------------------------------------------------------------------------------
// Runner

export class InspectionRunner {
  private readonly checks: Check[];
  private readonly maxFindingsPerCheck: number;
  private state: Snapshot = InspectionRunner.idleSnapshot();
  /** Bumped by start/retry/cancel/invalidate; a run whose generation no longer matches is superseded. */
  private generation = 0;
  private cancelled = false;
  /** The parameters of the last started run, for `retry`. */
  private lastRun: StartOptions | null = null;

  constructor(deps: { checks: Check[]; maxFindingsPerCheck?: number }) {
    this.checks = deps.checks;
    this.maxFindingsPerCheck = Math.max(1, deps.maxFindingsPerCheck ?? DEFAULT_MAX_FINDINGS_PER_CHECK);
  }

  private static idleSnapshot(): Snapshot {
    return {
      state: "idle",
      sourceId: null,
      revision: null,
      progress: 0,
      results: {},
      failedChecks: [],
      summary: { total: 0, byCategory: {}, partial: false },
      stale: false,
    };
  }

  snapshot(): Snapshot {
    return this.state;
  }

  /**
   * Starts a run over `options.sourceId` at `options.revision`, superseding any run in flight:
   * its late results are discarded. Resolves with the snapshot when every check has settled.
   */
  async start(options: StartOptions): Promise<Snapshot> {
    const gen = ++this.generation;
    this.cancelled = false;
    this.lastRun = options;
    this.state = {
      ...InspectionRunner.idleSnapshot(),
      state: "running",
      sourceId: options.sourceId,
      revision: options.revision,
    };
    await this.runChecks(gen, this.checks, options);
    return this.finish(gen);
  }

  /**
   * Cancels the run in flight, if any. Checks see `isCancelled()` turn true and their late
   * results are discarded; the snapshot reads "cancelled".
   */
  cancel(): void {
    if (this.state.state !== "running") return;
    this.cancelled = true;
    this.generation++;
    this.state = { ...this.state, state: "cancelled" };
  }

  /**
   * Reruns only the checks that failed in the last run, keeping the results that succeeded.
   * Resolves with the current snapshot when there is nothing to retry.
   */
  async retry(): Promise<Snapshot> {
    const failed = new Set(this.state.failedChecks);
    if (!this.lastRun || failed.size === 0) return this.state;
    const gen = ++this.generation;
    this.cancelled = false;
    const kept: { [checkId: string]: Finding[] } = {};
    for (const [id, findings] of Object.entries(this.state.results)) {
      if (!failed.has(id)) kept[id] = findings;
    }
    this.state = {
      ...this.state,
      state: "running",
      progress: 0,
      results: kept,
      failedChecks: [],
      summary: { total: 0, byCategory: {}, partial: false },
      stale: false,
    };
    const checks = this.checks.filter((check) => failed.has(check.id));
    await this.runChecks(gen, checks, this.lastRun);
    return this.finish(gen);
  }

  /**
   * Marks the results stale and clears them: the source changed under them (a new revision).
   * Any run in flight is superseded. `revision` becomes the revision new results will be tagged with.
   */
  invalidate(revision?: string | number): void {
    this.generation++;
    this.cancelled = false;
    this.state = {
      ...InspectionRunner.idleSnapshot(),
      sourceId: this.state.sourceId,
      revision: revision ?? this.state.revision,
      stale: true,
    };
  }

  // -------------------------------------------------------------------------------------------
  // Internals

  /** Runs `checks` concurrently, merging their findings into the state while `gen` is current. */
  private async runChecks(gen: number, checks: Check[], options: StartOptions): Promise<void> {
    const chunks = buildChunks(options.durationSeconds, options.chunkSeconds);
    const progress = new Map<string, number>(checks.map((check) => [check.id, 0]));

    const updateProgress = () => {
      if (gen !== this.generation || checks.length === 0) return;
      let total = 0;
      for (const value of progress.values()) total += value;
      this.state = { ...this.state, progress: total / checks.length };
    };

    const runCheck = async (check: Check) => {
      const ctx: CheckContext = {
        sourceId: options.sourceId,
        revision: options.revision,
        durationSeconds: options.durationSeconds,
        chunks,
        isCancelled: () => this.cancelled || gen !== this.generation,
        reportProgress: (fraction) => {
          if (gen !== this.generation) return;
          progress.set(check.id, Math.max(0, Math.min(1, fraction)));
          updateProgress();
        },
      };
      try {
        const findings = await check.run(ctx);
        if (gen !== this.generation) return; // superseded: discard late results
        progress.set(check.id, 1);
        this.state = {
          ...this.state,
          results: { ...this.state.results, [check.id]: findings.slice(0, this.maxFindingsPerCheck) },
        };
      } catch {
        if (gen !== this.generation) return; // superseded: discard late failures too
        progress.set(check.id, 1);
        this.state = { ...this.state, failedChecks: [...this.state.failedChecks, check.id] };
      }
      updateProgress();
    };

    await Promise.all(checks.map(runCheck));
  }

  /** Settles the state once a run's checks have all finished; returns the snapshot to resolve with. */
  private finish(gen: number): Snapshot {
    if (gen !== this.generation) return this.state; // superseded while running
    const failed = this.state.failedChecks;
    const total = this.checks.length;
    const state: InspectionState = this.cancelled ? "cancelled"
      : total > 0 && failed.length >= total ? "error"
      : "done";
    this.state = { ...this.state, state, progress: 1, summary: this.summarize() };
    return this.state;
  }

  private summarize(): Snapshot["summary"] {
    const byCategory: { [category: string]: number } = {};
    let total = 0;
    for (const findings of Object.values(this.state.results)) {
      for (const finding of findings) {
        total++;
        byCategory[finding.category] = (byCategory[finding.category] ?? 0) + 1;
      }
    }
    return { total, byCategory, partial: this.state.failedChecks.length > 0 };
  }
}
