// Runs the inspection checks over one revision of one source and keeps what they found. Framework-free:
// the editor watches it through useInspection.ts. Unit tested in runner.test.ts.
//
// A check is told which chunks of the recording to look at, never handed samples: an hour is about a
// hundred small descriptors here, and each check reads the audio it needs a chunk at a time (chunks.ts).
//
// Every start() and retry() is a run of its own, and only the run in progress may change the snapshot.
// Canceling, invalidating or starting again ends it on the spot: whoever awaits it gets an answer at once,
// even if a check never returns, and whatever its checks still deliver is late and dropped.

/** What a check found. Checks may add fields of their own, which the results keep. */
export interface Finding {
  category: string;
  /** Seconds of the original audio. */
  startSeconds: number;
  endSeconds: number;
}

/** Identifies the edits a scan was made with. Compared, never interpreted. */
export type Revision = string | number;

export interface Chunk {
  index: number;
  startSeconds: number;
  endSeconds: number;
}

/** What a check gets to work with. */
export interface CheckContext {
  sourceId: string;
  revision: Revision;
  durationSeconds: number;
  /** The recording cut into chunks, in order and without gaps. Shared by all checks. */
  chunks: readonly Chunk[];
  /** Whether the results are no longer wanted. Long checks look between chunks and stop. */
  isCancelled(): boolean;
  /** How far this check is, 0 to 1. */
  reportProgress(fraction: number): void;
}

export interface Check<F extends Finding = Finding> {
  /** Names the check in the results. Unique among a runner's checks. */
  id: string;
  /** Rejects (or throws) when it could not do its work, which is not the same as finding nothing. */
  run(ctx: CheckContext): Promise<F[]>;
}

export interface RunnerDeps<F extends Finding = Finding> {
  checks: readonly Check<F>[];
  /** Findings kept per check; the rest are dropped. */
  maxFindingsPerCheck?: number;
}

export interface ScanRequest {
  sourceId: string;
  revision: Revision;
  durationSeconds: number;
  chunkSeconds?: number;
}

export interface Summary {
  total: number;
  byCategory: Record<string, number>;
  /** Whether a check is missing from the results (it failed, or the scan was canceled before it finished). */
  partial: boolean;
}

/** Where the inspection stands. */
export interface Snapshot<F extends Finding = Finding> {
  /** "error" is a scan none of whose checks succeeded; "done" may still be partial. */
  state: "idle" | "running" | "done" | "cancelled" | "error";
  /** The source and revision the results are for. Null until the first scan. */
  sourceId: string | null;
  revision: Revision | null;
  /** 0 to 1, over the checks of the run in progress. */
  progress: number;
  /** Findings by check id. A check that has not succeeded is absent, so an empty list means it found nothing. */
  results: Record<string, F[]>;
  failedChecks: string[];
  summary: Summary;
  /** Whether the recording changed since it was scanned. The results went with the change. */
  stale: boolean;
}

export const CHUNK_SECONDS = 30;
export const MAX_FINDINGS_PER_CHECK = 1000;

/** Descriptors for `durationSeconds` of audio, `chunkSeconds` each; the last one ends with the audio. */
export function chunksOf(durationSeconds: number, chunkSeconds = CHUNK_SECONDS): Chunk[] {
  if (!(durationSeconds > 0 && durationSeconds < Infinity)) return [];
  const size = chunkSeconds > 0 ? chunkSeconds : CHUNK_SECONDS;
  // The slack keeps rounding (2.7 / 0.3 is just over 9) from adding an empty chunk at the end.
  const count = Math.max(1, Math.ceil(durationSeconds / size - 1e-9));
  return Array.from({ length: count }, (_, index) => ({
    index, startSeconds: index * size, endSeconds: index + 1 === count ? durationSeconds : (index + 1) * size,
  }));
}

/** One start() or retry(). */
interface Run<F extends Finding> {
  cancelled: boolean;
  ended: Promise<Snapshot<F>>;
  end(snapshot: Snapshot<F>): void;
}

export class InspectionRunner<F extends Finding = Finding> {
  private readonly checks: readonly Check<F>[];
  private readonly maxFindings: number;
  private readonly listeners = new Set<() => void>();
  /** What the checks delivered for the current source and revision, and why others failed, by check id. */
  private readonly found = new Map<string, F[]>();
  private readonly failed = new Map<string, unknown>();
  private readonly status: Pick<Snapshot, "state" | "sourceId" | "revision" | "progress" | "stale"> =
    { state: "idle", sourceId: null, revision: null, progress: 0, stale: false };
  /** The last scan asked for, which retry() goes on with. */
  private request?: ScanRequest;
  /** The run in progress, if there is one. */
  private run?: Run<F>;

  constructor({ checks, maxFindingsPerCheck = MAX_FINDINGS_PER_CHECK }: RunnerDeps<F>) {
    this.checks = checks;
    this.maxFindings = maxFindingsPerCheck;
  }

  /** A copy: changing it changes nothing here. Results come in the order of the checks, whichever finished first. */
  snapshot(): Snapshot<F> {
    const ids = this.checks.map((check) => check.id);
    const results = ids.filter((id) => this.found.has(id)).map((id): [string, F[]] => [id, [...this.found.get(id)!]]);
    const byCategory = new Map<string, number>();
    let total = 0;
    for (const [, findings] of results) {
      total += findings.length;
      for (const { category } of findings) byCategory.set(category, (byCategory.get(category) ?? 0) + 1);
    }
    return {
      ...this.status, results: Object.fromEntries(results), failedChecks: ids.filter((id) => this.failed.has(id)),
      summary: {
        total, byCategory: Object.fromEntries(byCategory),
        partial: this.failed.size > 0 || (this.status.state === "cancelled" && results.length < ids.length),
      },
    };
  }

  /** Calls `listener` when the snapshot changed, for progress at most once per percent. Returns the unsubscribe. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Why a check in `failedChecks` failed: what it threw. */
  failureOf(checkId: string): unknown {
    return this.failed.get(checkId);
  }

  /** Scans with every check, replacing the run in progress and all results. Resolves when it ends, however it ends; never rejects. */
  start(request: ScanRequest): Promise<Snapshot<F>> {
    this.cancel();
    this.request = { ...request };
    this.found.clear();
    return this.launch(this.checks);
  }

  /**
   * Runs again only the checks with no results: the failed ones and, after a cancel, the ones it cut
   * short. The other results stay. Does nothing when none are missing or the recording changed since.
   */
  retry(): Promise<Snapshot<F>> {
    if (this.run) return this.run.ended;
    const missing = this.status.state === "idle" ? [] : this.checks.filter((check) => !this.found.has(check.id));
    return missing.length ? this.launch(missing) : Promise.resolve(this.snapshot());
  }

  /** Stops the scan. Results already in stay; later ones are dropped. */
  cancel(): void {
    const run = this.abandon();
    if (!run) return;
    this.update({ state: "cancelled" });
    run.end(this.snapshot());
  }

  /**
   * The recording changed: stops the scan and clears the results, which describe audio that is no longer
   * there. `revision` is the one it is at now, if known; nothing happens when that is the one scanned.
   */
  invalidate(revision?: Revision): void {
    const { sourceId, revision: scanned } = this.status;
    if (sourceId === null || (revision !== undefined && revision === scanned)) return;
    const run = this.abandon();
    this.found.clear();
    this.failed.clear();
    this.update({ state: "idle", revision: revision ?? scanned, progress: 0, stale: true });
    run?.end(this.snapshot());
  }

  private launch(checks: readonly Check<F>[]): Promise<Snapshot<F>> {
    const { sourceId, revision, durationSeconds, chunkSeconds } = this.request!;
    let end!: Run<F>["end"];
    const ended = new Promise<Snapshot<F>>((resolve) => { end = resolve; });
    const run: Run<F> = { cancelled: false, ended, end };
    this.run = run;
    this.failed.clear();
    this.update({ state: "running", sourceId, revision, progress: 0, stale: false });

    const chunks = chunksOf(durationSeconds, chunkSeconds);
    /** How far each check is. Only ever goes up. */
    const fractions = checks.map(() => 0);
    const advance = (k: number, fraction: number) => {
      if (fraction > fractions[k]!) fractions[k] = Math.min(1, fraction);
      return fractions.reduce((sum, f) => sum + f, 0) / fractions.length;
    };
    let left = checks.length;
    const runCheck = async (check: Check<F>, k: number) => {
      let found: F[] | undefined;
      let error: unknown;
      try {
        found = (await check.run({
          sourceId, revision, durationSeconds, chunks,
          isCancelled: () => run.cancelled,
          reportProgress: (fraction) => { if (this.run === run) this.advanceTo(advance(k, fraction)); },
        })).slice(0, this.maxFindings);
      } catch (e) {
        error = e;
      }
      if (this.run !== run) return; // late
      if (found) this.found.set(check.id, found);
      else this.failed.set(check.id, error);
      const progress = advance(k, 1);
      if (--left > 0) this.update({ progress });
      else this.finish(run);
    };
    checks.forEach((check, k) => void runCheck(check, k));
    if (!checks.length) this.finish(run);
    return ended;
  }

  private finish(run: Run<F>): void {
    this.run = undefined;
    this.update({ state: this.failed.size && !this.found.size ? "error" : "done", progress: 1 });
    run.end(this.snapshot());
  }

  /** Takes the run in progress out of play: from here on its checks are late. */
  private abandon(): Run<F> | undefined {
    const run = this.run;
    if (run) run.cancelled = true;
    this.run = undefined;
    return run;
  }

  private advanceTo(progress: number): void {
    const percent = Math.floor(this.status.progress * 100);
    this.status.progress = progress;
    if (Math.floor(progress * 100) !== percent) this.notify();
  }

  private update(change: Partial<typeof this.status>): void {
    Object.assign(this.status, change);
    this.notify();
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }
}
