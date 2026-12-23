// Inspection runs: analyzing the selected source (with its edits) with a set of checks, driven
// from the editor. Framework-free: no React, no DOM. Unit tested in runner.test.ts.
//
// What a check sees: the source id, the revision its results are tagged with, the duration and
// the chunk list — descriptors of {index, startSeconds, endSeconds}, never sample arrays. An
// hour-long track is duration/chunkSeconds small objects (120 at the default 30 seconds), so this
// runner's memory does not grow with the audio; a check that needs samples streams them itself,
// the way decode.ts reads a file a piece at a time. Findings per check are capped
// (maxFindingsPerCheck, default 1000) and each run replaces results rather than appending, so a
// noisy check cannot grow memory without bound.
//
// Runs and late results: every start() and retry() takes a new run token, and a check's results
// or progress only count while its run's token is current. Cancelling, invalidating or starting
// another run (a source switch) therefore discards whatever the superseded run delivers late;
// checks can also poll ctx.isCancelled() and stop early. A superseded or cancelled run's start()
// promise resolves as cancelled rather than hanging.
//
// States: idle (never started, or invalidated), running, done (the run settled and at least one
// check produced results), error (it settled and none did), cancelled (cancel() during a run). One
// check failing does not fail the run: its id lands in failedChecks, the other results stay and
// summary.partial is true. partial means some checks produced results and some did not — failed,
// still running when cancelled, or never ran; a run where nothing produced anything is error, not
// partial. retry() reruns only the checks in failedChecks and keeps the rest; with none failed,
// or while a run is in flight, it is a no-op. invalidate(revision?) marks the snapshot stale,
// clears results and drops any in-flight run (its results would be stale on arrival), recording
// the new revision when given; stale stays true until the next start().
//
// Progress is the mean over all checks of their fraction: 1 for a settled check (succeeded or
// failed), the last reported fraction for a running one, 0 for a pending one, so it reaches 1
// when every check has settled. snapshot() builds a fresh copy on every call; treat it read-only.
// start() and retry() never reject — failures land in failedChecks and the state. Check ids must
// be unique; the constructor throws on duplicates.

/** One thing a check found, in seconds on the source's timeline. Checks may add their own fields. */
export interface Finding {
  category: string;
  startSeconds: number;
  endSeconds: number;
  [key: string]: unknown;
}

/** A piece of the source to analyze: a descriptor, never the samples themselves. Read-only. */
export interface Chunk {
  index: number;
  startSeconds: number;
  endSeconds: number;
}

/** What a check gets when it runs. */
export interface InspectionContext {
  sourceId: string;
  /** The revision the results are tagged with; changes when the source or its edits change. */
  revision: number | string;
  durationSeconds: number;
  /** Chunks covering the source, shared between checks. Read-only. */
  chunks: Chunk[];
  /** True once this run was cancelled, superseded or invalidated: stop and return. */
  isCancelled(): boolean;
  /** Reports this check's progress as a 0-1 fraction; clamped, and ignored once the run is over. */
  reportProgress(fraction: number): void;
}

export interface InspectionCheck {
  id: string;
  run(ctx: InspectionContext): Promise<Finding[]>;
}

export type InspectionState = "idle" | "running" | "done" | "cancelled" | "error";

export interface Summary {
  /** Findings kept across all checks, after the per-check cap. */
  total: number;
  byCategory: Record<string, number>;
  /** True when some checks produced results and some did not (failed, cancelled mid-run, never ran). */
  partial: boolean;
}

/** The runner's whole state at a moment, tagged with the source and revision the results are for. */
export interface Snapshot {
  state: InspectionState;
  sourceId: string;
  revision: number | string;
  /** 0-1: the mean of the per-check fractions. */
  progress: number;
  /** Findings by check id; a check that ran clean has an empty array. */
  results: Record<string, Finding[]>;
  /** Ids of the checks that failed, in check order. */
  failedChecks: string[];
  summary: Summary;
  /** True once invalidate() has marked the results out of date, until the next start(). */
  stale: boolean;
}

export interface StartOptions {
  sourceId: string;
  revision: number | string;
  durationSeconds: number;
  chunkSeconds?: number;
}

export interface RunnerDeps {
  checks: readonly InspectionCheck[];
  maxFindingsPerCheck?: number;
}

/** Chunk length when start() is not given chunkSeconds: an hour is 120 descriptors. */
export const DEFAULT_CHUNK_SECONDS = 30;

/** Default cap on the findings kept per check. */
export const DEFAULT_MAX_FINDINGS_PER_CHECK = 1000;

type CheckStatus = "pending" | "running" | "succeeded" | "failed";

interface CheckProgress {
  status: CheckStatus;
  fraction: number;
  findings: Finding[];
}

interface ActiveRun {
  token: number;
  /** Checks of this run still to settle. */
  remaining: number;
  resolve(snapshot: Snapshot): void;
}

export class InspectionRunner {
  private readonly checks: readonly InspectionCheck[];
  private readonly maxFindings: number;
  private readonly statuses = new Map<string, CheckProgress>();

  private state: InspectionState = "idle";
  private sourceId = "";
  private revision: number | string = 0;
  private durationSeconds = 0;
  private chunks: Chunk[] = [];
  private stale = false;
  /** Monotonic id of the current run; a check's deliveries count only while its token matches. */
  private token = 0;
  private active: ActiveRun | null = null;

  constructor(deps: RunnerDeps) {
    this.checks = [...deps.checks];
    const cap = deps.maxFindingsPerCheck;
    this.maxFindings =
      cap !== undefined && Number.isFinite(cap) ? Math.max(0, Math.floor(cap)) : DEFAULT_MAX_FINDINGS_PER_CHECK;
    const seen = new Set<string>();
    for (const check of this.checks) {
      if (seen.has(check.id)) throw new Error(`InspectionRunner: duplicate check id "${check.id}"`);
      seen.add(check.id);
      this.statuses.set(check.id, { status: "pending", fraction: 0, findings: [] });
    }
  }

  /**
   * Starts a run over every check for the given source and revision, replacing any previous
   * results. Resolves with the final snapshot: done or error once the checks settle, cancelled if
   * the run is cancelled, superseded by another start() or dropped by invalidate() first.
   */
  start(options: StartOptions): Promise<Snapshot> {
    // A newer run supersedes any in flight: its late results are discarded and its promise
    // resolves as cancelled.
    this.settleActiveAsCancelled();
    const token = ++this.token;
    const durationSeconds =
      Number.isFinite(options.durationSeconds) && options.durationSeconds > 0 ? options.durationSeconds : 0;
    const chunkSeconds =
      options.chunkSeconds !== undefined && Number.isFinite(options.chunkSeconds) && options.chunkSeconds > 0
        ? options.chunkSeconds
        : DEFAULT_CHUNK_SECONDS;
    this.sourceId = options.sourceId;
    this.revision = options.revision;
    this.durationSeconds = durationSeconds;
    this.chunks = buildChunks(durationSeconds, chunkSeconds);
    this.stale = false;
    this.state = "running";
    for (const check of this.checks) {
      this.statuses.set(check.id, { status: "pending", fraction: 0, findings: [] });
    }
    const promise = new Promise<Snapshot>((resolve) => {
      this.active = { token, remaining: this.checks.length, resolve };
    });
    this.launch(token, this.checks.map((check) => check.id));
    return promise;
  }

  /** Cancels the running run, if any: late results are discarded and its promise resolves as cancelled. */
  cancel(): void {
    const active = this.active;
    if (this.state !== "running" || !active) return;
    this.state = "cancelled";
    ++this.token; // late results and progress reports from this run no longer count
    this.active = null;
    active.resolve(this.snapshot());
  }

  /**
   * Reruns only the checks that failed, keeping the other results, with the source, revision and
   * chunks of the last start(). A no-op (resolving with the current snapshot) when no check
   * failed or a run is in flight.
   */
  retry(): Promise<Snapshot> {
    if (this.state === "running") return Promise.resolve(this.snapshot());
    const failed = this.checks.filter((check) => this.statuses.get(check.id)?.status === "failed");
    if (failed.length === 0) return Promise.resolve(this.snapshot());
    this.settleActiveAsCancelled();
    const token = ++this.token;
    this.state = "running";
    const promise = new Promise<Snapshot>((resolve) => {
      this.active = { token, remaining: failed.length, resolve };
    });
    this.launch(token, failed.map((check) => check.id));
    return promise;
  }

  /**
   * Marks the results stale and clears them, recording the new revision when given. An in-flight
   * run is dropped, since its results would be stale on arrival.
   */
  invalidate(revision?: number | string): void {
    this.settleActiveAsCancelled();
    ++this.token;
    for (const check of this.checks) {
      this.statuses.set(check.id, { status: "pending", fraction: 0, findings: [] });
    }
    this.state = "idle";
    this.stale = true;
    if (revision !== undefined) this.revision = revision;
  }

  /** The current state; a fresh copy on every call, so callers cannot mutate the runner's state. */
  snapshot(): Snapshot {
    return this.buildSnapshot();
  }

  private buildSnapshot(stateOverride?: InspectionState): Snapshot {
    const state = stateOverride ?? this.state;
    const results: Record<string, Finding[]> = {};
    const byCategory: Record<string, number> = {};
    const failedChecks: string[] = [];
    let total = 0;
    let succeeded = 0;
    let progressSum = 0;
    for (const check of this.checks) {
      const status = this.statuses.get(check.id);
      if (!status) continue;
      if (status.status === "succeeded") {
        succeeded += 1;
        progressSum += 1;
        const findings = status.findings.map((finding) => ({ ...finding }));
        results[check.id] = findings;
        for (const finding of findings) {
          total += 1;
          byCategory[finding.category] = (byCategory[finding.category] ?? 0) + 1;
        }
      } else if (status.status === "failed") {
        progressSum += 1;
        failedChecks.push(check.id);
      } else if (status.status === "running") {
        progressSum += status.fraction;
      }
    }
    const count = this.checks.length;
    const progress =
      count === 0 ? (state === "done" ? 1 : 0) : Math.min(1, Math.max(0, progressSum / count));
    const partial = (state === "done" || state === "cancelled") && succeeded > 0 && succeeded < count;
    return {
      state,
      sourceId: this.sourceId,
      revision: this.revision,
      progress,
      results,
      failedChecks,
      summary: { total, byCategory, partial },
      stale: this.stale,
    };
  }

  /** Runs the given checks concurrently; each settles into its status independently. */
  private launch(token: number, ids: readonly string[]): void {
    const wanted = new Set(ids);
    const runChecks = this.checks.filter((check) => wanted.has(check.id));
    if (runChecks.length === 0) {
      this.finalize(token);
      return;
    }
    for (const check of runChecks) {
      this.statuses.set(check.id, { status: "running", fraction: 0, findings: [] });
      const ctx = this.makeContext(token, check.id);
      // Deferred to a microtask so a check that throws synchronously fails the check, not start().
      Promise.resolve()
        .then(() => check.run(ctx))
        .then(
          (findings) => this.onSettled(token, check.id, true, findings),
          () => this.onSettled(token, check.id, false, []),
        );
    }
  }

  private makeContext(token: number, checkId: string): InspectionContext {
    return {
      sourceId: this.sourceId,
      revision: this.revision,
      durationSeconds: this.durationSeconds,
      chunks: this.chunks,
      isCancelled: () => token !== this.token,
      reportProgress: (fraction: number) => {
        if (token !== this.token || !Number.isFinite(fraction)) return;
        const status = this.statuses.get(checkId);
        if (!status || status.status !== "running") return;
        status.fraction = Math.min(1, Math.max(0, fraction));
      },
    };
  }

  private onSettled(token: number, checkId: string, ok: boolean, findings: readonly Finding[]): void {
    if (token !== this.token) return; // superseded, cancelled or invalidated: discard the late result
    const status = this.statuses.get(checkId);
    if (!status || status.status !== "running") return;
    if (ok) {
      status.status = "succeeded";
      status.findings = (Array.isArray(findings) ? findings : []).slice(0, this.maxFindings);
    } else {
      status.status = "failed";
      status.findings = [];
    }
    status.fraction = 1;
    const active = this.active;
    if (active && active.token === token) {
      active.remaining -= 1;
      if (active.remaining <= 0) this.finalize(token);
    }
  }

  private finalize(token: number): void {
    const active = this.active;
    if (!active || active.token !== token) return;
    this.active = null;
    const anySucceeded = this.checks.some((check) => this.statuses.get(check.id)?.status === "succeeded");
    this.state = anySucceeded || this.checks.length === 0 ? "done" : "error";
    active.resolve(this.snapshot());
  }

  /** Resolves the in-flight run's promise as cancelled and drops its late deliveries, if any. */
  private settleActiveAsCancelled(): void {
    const active = this.active;
    if (!active) return;
    this.active = null;
    ++this.token;
    active.resolve(this.buildSnapshot("cancelled"));
  }
}

/** Chunk descriptors covering [0, durationSeconds): ceil(duration/chunkSeconds) of them, the last clamped. */
function buildChunks(durationSeconds: number, chunkSeconds: number): Chunk[] {
  const chunks: Chunk[] = [];
  if (durationSeconds <= 0) return chunks;
  const count = Math.ceil(durationSeconds / chunkSeconds);
  for (let index = 0; index < count; index += 1) {
    const startSeconds = index * chunkSeconds;
    const endSeconds = Math.min(startSeconds + chunkSeconds, durationSeconds);
    if (endSeconds > startSeconds) chunks.push({ index, startSeconds, endSeconds });
  }
  return chunks;
}
