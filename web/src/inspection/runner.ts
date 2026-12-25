// Runs the audio inspection: every check over one recording, and what they found. No React, no DOM and
// no audio in here; the track page drives it through useInspection.ts. Unit tested in runner.test.ts.
//
// Results belong to the source and revision they were started for. A scan that is canceled, replaced by
// another one or invalidated is over at once: its promise resolves, its checks are told so through
// isCancelled(), and whatever they still return or report afterward is dropped.
//
// An hour of audio stays small. Checks get the recording as the times of its chunks, never as samples,
// so each can load one chunk, look at it and let it go (see eachChunk); only so many of the findings of
// each check are kept; and a check that reports its progress all the time does not flood the listeners.

/** Tells one state of the source from the next: it changes with the words and the edits. */
export type Revision = string | number;

/** A problem, and where it is in seconds of the original audio. Checks may add what they measured. */
export interface Finding {
  category: string;
  startSeconds: number;
  endSeconds: number;
}

/** A stretch of the recording to look at in one go. */
export interface Chunk {
  index: number;
  startSeconds: number;
  endSeconds: number;
}

/** What a check is given for one scan. */
export interface CheckContext {
  sourceId: string;
  revision: Revision;
  durationSeconds: number;
  /** The whole recording, in order: times only. */
  chunks: Chunk[];
  /** Whether the scan was cut short: stop, because nothing returned from here on is kept. */
  isCancelled(): boolean;
  /** How far this check is, 0 to 1. */
  reportProgress(fraction: number): void;
}

/** One kind of problem to look for. Rejecting means it could not look, which is not the same as finding nothing. */
export interface Check {
  id: string;
  run(ctx: CheckContext): Promise<Finding[]>;
}

export interface ScanOptions {
  sourceId: string;
  revision: Revision;
  durationSeconds: number;
  chunkSeconds?: number;
}

export interface Snapshot {
  /** "done" also when some of the checks failed; "error" is when all of them did. */
  state: "idle" | "running" | "done" | "cancelled" | "error";
  /** What was scanned last. Null before the first scan. */
  sourceId: string | null;
  revision: Revision | null;
  /** 0 to 1, over all checks. */
  progress: number;
  /** The findings of each check that finished, by check id. */
  results: Record<string, Finding[]>;
  failedChecks: string[];
  summary: {
    total: number;
    byCategory: Record<string, number>;
    /** Some checks failed or were stopped, so there may be more to find. */
    partial: boolean;
  };
  /** The source changed since it was scanned, so its results were dropped. */
  stale: boolean;
}

/** Short enough to look at without holding up the page, long enough that an hour is only a few hundred. */
const CHUNK_SECONDS = 10;
export const MAX_FINDINGS_PER_CHECK = 1000;
/** Listeners hear about progress in steps of at least this much. */
const PROGRESS_STEP = 0.01;

/** A check, and how it is doing in the latest scan. */
interface Job {
  check: Check;
  progress: number;
  /** Set once the check has finished. */
  findings?: Finding[];
  failed: boolean;
}

/** The part of a scan that is running: all checks, or the ones being retried. */
interface Run {
  cancelled: boolean;
  /** Checks that have not settled yet. */
  left: number;
  over: Promise<Snapshot>;
  end(snapshot: Snapshot): void;
}

export class InspectionRunner {
  private readonly checks: readonly Check[];
  private readonly maxFindings: number;
  private readonly listeners = new Set<(snapshot: Snapshot) => void>();
  private state: Snapshot["state"] = "idle";
  private scan?: ScanOptions;
  private jobs: Job[] = [];
  private current?: Run;
  private stale = false;
  /** The progress listeners last heard of. */
  private announced = 0;

  constructor(deps: { checks: readonly Check[]; maxFindingsPerCheck?: number }) {
    this.checks = deps.checks;
    this.maxFindings = deps.maxFindingsPerCheck ?? MAX_FINDINGS_PER_CHECK;
  }

  /** Runs every check, replacing the last scan and its results. Resolves when the scan is over, however it ends; never rejects. */
  start(options: ScanOptions): Promise<Snapshot> {
    this.cancel();
    this.scan = { ...options };
    this.stale = false;
    this.jobs = this.checks.map((check) => ({ check, progress: 0, failed: false }));
    return this.launch(this.jobs);
  }

  /** Stops the scan. What its finished checks found stays. */
  cancel(): void {
    if (this.current) this.finish("cancelled");
  }

  /**
   * Gives the checks that failed another go, and only those (after a cancel, also the ones it stopped).
   * What the others found stays. With nothing to retry it changes nothing.
   */
  retry(): Promise<Snapshot> {
    if (this.current) return this.current.over;
    const again = this.jobs.filter((job) => !job.findings);
    return again.length ? this.launch(again) : Promise.resolve(this.snapshot());
  }

  /** The source changed, to `revision` if given: drops the results, stops the scan, and leaves it to be started again. */
  invalidate(revision?: Revision): void {
    if (!this.scan) return;
    if (revision !== undefined) this.scan.revision = revision;
    this.stale = true;
    this.jobs = [];
    this.finish("idle");
  }

  /** Where the inspection stands: a copy, so changing it changes nothing here. */
  snapshot(): Snapshot {
    const finished = this.jobs.filter((job) => job.findings);
    const failed = this.jobs.filter((job) => job.failed);
    const byCategory = new Map<string, number>();
    let total = 0;
    for (const { findings } of finished) {
      for (const { category } of findings!) byCategory.set(category, (byCategory.get(category) ?? 0) + 1);
      total += findings!.length;
    }
    return {
      state: this.state,
      sourceId: this.scan?.sourceId ?? null,
      revision: this.scan?.revision ?? null,
      progress: this.progress(),
      results: Object.fromEntries(finished.map(({ check, findings }) => [check.id, findings!.map((finding) => ({ ...finding }))])),
      failedChecks: failed.map(({ check }) => check.id),
      summary: { total, byCategory: Object.fromEntries(byCategory), partial: failed.length > 0 || this.state === "cancelled" },
      stale: this.stale,
    };
  }

  /** Calls `listener` with every change from now on. Returns a function that stops it. */
  subscribe(listener: (snapshot: Snapshot) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private launch(jobs: readonly Job[]): Promise<Snapshot> {
    let end!: Run["end"];
    const over = new Promise<Snapshot>((resolve) => { end = resolve; });
    const run: Run = { cancelled: false, left: jobs.length, over, end };
    for (const job of jobs) job.progress = 0;
    this.current = run;
    this.state = "running";
    this.announce();
    if (jobs.length) for (const job of jobs) void this.perform(job, run, this.scan!);
    else this.finish("done");
    return over;
  }

  private async perform(job: Job, run: Run, { sourceId, revision, durationSeconds, chunkSeconds }: ScanOptions): Promise<void> {
    let found: Finding[] | undefined;
    try {
      found = await job.check.run({
        sourceId, revision, durationSeconds, chunks: planChunks(durationSeconds, chunkSeconds),
        isCancelled: () => run.cancelled,
        reportProgress: (fraction) => { if (this.current === run) this.advance(job, fraction); },
      });
    } catch { /* it failed: `found` stays undefined */ }
    if (this.current !== run) return; // too late
    // A check being retried counts as failed until it works, so a cancel in between leaves it that way.
    job.failed = !Array.isArray(found);
    if (Array.isArray(found)) job.findings = found.slice(0, this.maxFindings);
    job.progress = 1;
    if (--run.left > 0) this.announce();
    else this.finish(this.jobs.every((each) => each.failed) ? "error" : "done");
  }

  /** Only forward: a check that loses count does not move the bar back. */
  private advance(job: Job, fraction: number): void {
    if (!(fraction > job.progress)) return;
    job.progress = Math.min(1, fraction);
    if (this.progress() - this.announced >= PROGRESS_STEP) this.announce();
  }

  /** Nothing is running from here on: lets go of the run, which was cut short if some checks had not settled. */
  private finish(state: Snapshot["state"]): void {
    const run = this.current;
    this.current = undefined;
    this.state = state;
    if (run) {
      run.cancelled = run.left > 0;
      run.end(this.snapshot());
    }
    this.announce();
  }

  private progress(): number {
    if (this.state === "done" || this.state === "error") return 1;
    return this.jobs.reduce((sum, job) => sum + job.progress, 0) / Math.max(1, this.jobs.length);
  }

  private announce(): void {
    const snapshot = this.snapshot();
    this.announced = snapshot.progress;
    for (const listener of this.listeners) listener(snapshot);
  }
}

/**
 * Takes a check through the recording a chunk at a time. The page gets a turn before each one, so a long
 * recording does not freeze it; progress is reported after each, and a scan that was cut short stops there.
 */
export async function eachChunk(ctx: CheckContext, look: (chunk: Chunk) => Promise<void> | void): Promise<void> {
  for (const chunk of ctx.chunks) {
    await turn();
    if (ctx.isCancelled()) return;
    await look(chunk);
    ctx.reportProgress((chunk.index + 1) / ctx.chunks.length);
  }
}

/** Lets the page handle input and draw. By message, not by timer: browsers hold back the timers of a tab in the background. */
function turn(): Promise<void> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => { port1.close(); resolve(); };
    port2.postMessage(null);
  });
}

/** The recording cut into stretches of `length` seconds, the last one as long as what is left. None without a usable duration. */
function planChunks(duration: number, length = CHUNK_SECONDS): Chunk[] {
  if (!(duration > 0 && duration < Infinity)) return [];
  const step = length > 0 && length < Infinity ? length : CHUNK_SECONDS;
  const count = Math.max(1, Math.ceil(duration / step - 1e-9)); // 2.1 / 0.3 is a hair over 7
  return Array.from({ length: count }, (_, index) => ({
    index, startSeconds: index * step, endSeconds: index === count - 1 ? duration : (index + 1) * step,
  }));
}
