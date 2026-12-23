// The inspection runner: chunking, progress, cancel, retry, invalidation, and that a superseded
// run's late results never land in the snapshot.
import { describe, expect, it } from "vitest";
import {
  DEFAULT_CHUNK_SECONDS, InspectionRunner, buildChunks,
  type Check, type CheckContext, type Finding, type Snapshot,
} from "./runner";

const finding = (category: string, startSeconds = 0, endSeconds = 1): Finding => ({ category, startSeconds, endSeconds });

/** A check that resolves with `findings`, after `delay` ms when given. */
const check = (id: string, findings: Finding[], delay = 0): Check => ({
  id,
  run: () => new Promise((resolve) => setTimeout(() => resolve(findings), delay)),
});

/** A check that rejects, after `delay` ms when given. */
const failing = (id: string, delay = 0): Check => ({
  id,
  run: () => new Promise((_, reject) => setTimeout(() => reject(new Error(`${id} failed`)), delay)),
});

/** A promise whose resolution the test controls, to fire late results at will. */
function deferred() {
  let resolve!: (findings: Finding[]) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<Finding[]>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const start = (runner: InspectionRunner, over: Partial<Parameters<InspectionRunner["start"]>[0]> = {}) =>
  runner.start({ sourceId: "track-1:enhanced", revision: 1, durationSeconds: 120, ...over });

describe("buildChunks", () => {
  it("splits the duration into descriptors of chunkSeconds, the last one shorter", () => {
    expect(buildChunks(120, 30)).toEqual([
      { index: 0, startSeconds: 0, endSeconds: 30 },
      { index: 1, startSeconds: 30, endSeconds: 60 },
      { index: 2, startSeconds: 60, endSeconds: 90 },
      { index: 3, startSeconds: 90, endSeconds: 120 },
    ]);
    expect(buildChunks(100, 30)).toEqual([
      { index: 0, startSeconds: 0, endSeconds: 30 },
      { index: 1, startSeconds: 30, endSeconds: 60 },
      { index: 2, startSeconds: 60, endSeconds: 90 },
      { index: 3, startSeconds: 90, endSeconds: 100 },
    ]);
  });

  it("uses the default chunk size and always yields at least one chunk", () => {
    expect(buildChunks(3600)).toHaveLength(3600 / DEFAULT_CHUNK_SECONDS); // an hour: descriptors, not samples
    expect(buildChunks(0)).toEqual([{ index: 0, startSeconds: 0, endSeconds: 0 }]);
    expect(buildChunks(10, 30)).toEqual([{ index: 0, startSeconds: 0, endSeconds: 10 }]);
  });
});

describe("start", () => {
  it("runs every check with the source, revision and chunk descriptors, and resolves done", async () => {
    const seen: CheckContext[] = [];
    const runner = new InspectionRunner({
      checks: [
        { id: "a", run: (ctx) => { seen.push(ctx); return Promise.resolve([finding("noise")]); } },
        { id: "b", run: (ctx) => { seen.push(ctx); return Promise.resolve([finding("clip", 5, 6), finding("noise", 7, 8)]); } },
      ],
    });
    const snapshot = await start(runner, { durationSeconds: 90, chunkSeconds: 30 });
    expect(snapshot.state).toBe("done");
    expect(snapshot.sourceId).toBe("track-1:enhanced");
    expect(snapshot.revision).toBe(1);
    expect(snapshot.progress).toBe(1);
    expect(snapshot.stale).toBe(false);
    expect(snapshot.failedChecks).toEqual([]);
    expect(snapshot.summary).toEqual({ total: 3, byCategory: { noise: 2, clip: 1 }, partial: false });
    expect(snapshot.results.a).toHaveLength(1);
    expect(snapshot.results.b).toHaveLength(2);
    // Every check saw the same descriptors, never sample arrays.
    for (const ctx of seen) {
      expect(ctx.sourceId).toBe("track-1:enhanced");
      expect(ctx.revision).toBe(1);
      expect(ctx.durationSeconds).toBe(90);
      expect(ctx.chunks).toEqual(buildChunks(90, 30));
      expect(ctx.isCancelled()).toBe(false);
    }
  });

  it("is idle before anything runs", () => {
    const runner = new InspectionRunner({ checks: [check("a", [])] });
    expect(runner.snapshot()).toEqual({
      state: "idle", sourceId: null, revision: null, progress: 0,
      results: {}, failedChecks: [], summary: { total: 0, byCategory: {}, partial: false }, stale: false,
    });
  });

  it("reports progress as the average of the checks' reported fractions", async () => {
    const reports: number[] = [];
    const runner = new InspectionRunner({
      checks: [
        { id: "a", run: (ctx) => { ctx.reportProgress(0.5); reports.push(runner.snapshot().progress); return Promise.resolve([]); } },
        { id: "b", run: (ctx) => { ctx.reportProgress(1); reports.push(runner.snapshot().progress); return Promise.resolve([]); } },
      ],
    });
    const snapshot = await start(runner);
    expect(snapshot.progress).toBe(1);
    expect(reports).toContain(0.25); // a at 0.5, b at 0
    expect(reports).toContain(0.75); // a at 0.5, b at 1
    for (const p of reports) expect(p).toBeGreaterThanOrEqual(0);
    for (const p of reports) expect(p).toBeLessThanOrEqual(1);
  });

  it("caps findings per check at maxFindingsPerCheck (default 1000)", async () => {
    const many = Array.from({ length: 1500 }, (_, i) => finding("noise", i, i + 1));
    const capped = new InspectionRunner({ checks: [check("a", many)], maxFindingsPerCheck: 10 });
    expect((await start(capped)).results.a).toHaveLength(10);
    const byDefault = new InspectionRunner({ checks: [check("a", many)] });
    expect((await start(byDefault)).results.a).toHaveLength(1000);
  });
});

describe("partial checks", () => {
  it("keeps the other results with summary.partial when one check fails", async () => {
    const runner = new InspectionRunner({
      checks: [check("a", [finding("noise")]), failing("b"), check("c", [finding("clip"), finding("silence")])],
    });
    const snapshot = await start(runner);
    expect(snapshot.state).toBe("done");
    expect(snapshot.failedChecks).toEqual(["b"]);
    expect(snapshot.results.a).toHaveLength(1);
    expect(snapshot.results.c).toHaveLength(2);
    expect(snapshot.results.b).toBeUndefined();
    expect(snapshot.summary.partial).toBe(true);
    expect(snapshot.summary.total).toBe(3);
    expect(snapshot.summary.byCategory).toEqual({ noise: 1, clip: 1, silence: 1 });
  });

  it("reads error when every check fails", async () => {
    const runner = new InspectionRunner({ checks: [failing("a"), failing("b")] });
    const snapshot = await start(runner);
    expect(snapshot.state).toBe("error");
    expect(snapshot.failedChecks).toEqual(["a", "b"]);
    expect(snapshot.results).toEqual({});
    expect(snapshot.summary.partial).toBe(true);
    expect(snapshot.summary.total).toBe(0);
  });
});

describe("retry", () => {
  it("reruns only the failed checks and keeps the results that succeeded", async () => {
    let bRuns = 0;
    const runner = new InspectionRunner({
      checks: [
        check("a", [finding("noise")]),
        { id: "b", run: () => (++bRuns === 1 ? Promise.reject(new Error("boom")) : Promise.resolve([finding("clip")])) },
      ],
    });
    const first = await start(runner);
    expect(first.state).toBe("done");
    expect(first.summary.partial).toBe(true);
    expect(first.failedChecks).toEqual(["b"]);

    const retried = await runner.retry();
    expect(bRuns).toBe(2);
    expect(retried.state).toBe("done");
    expect(retried.failedChecks).toEqual([]);
    expect(retried.summary.partial).toBe(false);
    expect(retried.results.a).toHaveLength(1); // kept from the first run
    expect(retried.results.b).toEqual([finding("clip")]);
    expect(retried.summary.total).toBe(2);
  });

  it("does nothing when no check failed or nothing has run", async () => {
    const runner = new InspectionRunner({ checks: [check("a", [finding("noise")])] });
    expect((await runner.retry()).state).toBe("idle"); // never started
    await start(runner);
    const before = runner.snapshot();
    expect((await runner.retry()).state).toBe("done"); // nothing failed
    expect(runner.snapshot().results).toEqual(before.results);
  });

  it("leaves a check that fails again in failedChecks", async () => {
    const runner = new InspectionRunner({ checks: [check("a", [finding("noise")]), failing("b")] });
    await start(runner);
    const retried = await runner.retry();
    expect(retried.failedChecks).toEqual(["b"]);
    expect(retried.summary.partial).toBe(true);
    expect(retried.results.a).toHaveLength(1);
  });
});

describe("cancel", () => {
  it("marks the snapshot cancelled and tells checks through isCancelled", async () => {
    const slow = deferred();
    let cancelledSeen = false;
    const runner = new InspectionRunner({
      checks: [
        { id: "slow", run: () => slow.promise },
        { id: "watcher", run: (ctx) => new Promise<Finding[]>((resolve) => setTimeout(() => { cancelledSeen = ctx.isCancelled(); resolve([]); }, 20)) },
      ],
    });
    const pending = start(runner);
    runner.cancel();
    expect(runner.snapshot().state).toBe("cancelled");
    slow.resolve([finding("noise")]); // late result: discarded
    const snapshot = await pending;
    expect(snapshot.state).toBe("cancelled");
    expect(snapshot.results.slow).toBeUndefined();
    expect(cancelledSeen).toBe(true);
  });

  it("is a no-op when nothing is running", () => {
    const runner = new InspectionRunner({ checks: [check("a", [])] });
    runner.cancel();
    expect(runner.snapshot().state).toBe("idle");
  });
});

describe("late results and source switching", () => {
  it("discards a superseded run's late results when start is called again", async () => {
    const firstRun = deferred();
    let calls = 0;
    const runner = new InspectionRunner({
      checks: [
        // The first run's check hangs until the test resolves it; the second run's resolves at once.
        { id: "a", run: () => (++calls === 1 ? firstRun.promise : Promise.resolve([finding("new")])) },
        check("b", [finding("clip")]),
      ],
    });
    const pendingFirst = start(runner, { sourceId: "track-1:raw", revision: 1 });
    const second = await start(runner, { sourceId: "track-1:enhanced", revision: 2 });
    expect(second.state).toBe("done");
    expect(second.sourceId).toBe("track-1:enhanced");
    expect(second.revision).toBe(2);
    expect(second.results.a).toEqual([finding("new")]);
    firstRun.resolve([finding("late")]); // the superseded run's check finally lands
    const late = await pendingFirst;
    expect(late.sourceId).toBe("track-1:enhanced"); // resolves with the current state
    expect(runner.snapshot().results.a).toEqual([finding("new")]); // the late findings never landed
    expect(runner.snapshot().revision).toBe(2);
  });

  it("discards late results after cancel, even when they arrive afterwards", async () => {
    const slow = deferred();
    const runner = new InspectionRunner({ checks: [{ id: "a", run: () => slow.promise }] });
    const pending = start(runner);
    runner.cancel();
    slow.resolve([finding("noise")]);
    await pending;
    expect(runner.snapshot().results).toEqual({});
    expect(runner.snapshot().state).toBe("cancelled");
  });

  it("discards a late failure from a superseded run too", async () => {
    const firstRun = deferred();
    let calls = 0;
    const runner = new InspectionRunner({
      checks: [
        { id: "a", run: () => (++calls === 1 ? firstRun.promise : Promise.resolve([])) },
        check("b", []),
      ],
    });
    const pending = start(runner);
    const second = await start(runner, { revision: 2 }); // supersede
    expect(second.state).toBe("done");
    firstRun.reject(new Error("late boom"));
    await pending;
    expect(runner.snapshot().failedChecks).toEqual([]);
    expect(runner.snapshot().state).toBe("done");
  });
});

describe("invalidate", () => {
  it("marks the snapshot stale and clears results, keeping the source", async () => {
    const runner = new InspectionRunner({ checks: [check("a", [finding("noise")])] });
    await start(runner);
    expect(runner.snapshot().summary.total).toBe(1);
    runner.invalidate(2);
    const snapshot: Snapshot = runner.snapshot();
    expect(snapshot.stale).toBe(true);
    expect(snapshot.state).toBe("idle");
    expect(snapshot.results).toEqual({});
    expect(snapshot.failedChecks).toEqual([]);
    expect(snapshot.summary.total).toBe(0);
    expect(snapshot.sourceId).toBe("track-1:enhanced"); // the source did not change
    expect(snapshot.revision).toBe(2);
  });

  it("keeps the revision when none is given and clears stale on the next start", async () => {
    const runner = new InspectionRunner({ checks: [check("a", [finding("noise")])] });
    await start(runner, { revision: 7 });
    runner.invalidate();
    expect(runner.snapshot().revision).toBe(7);
    expect(runner.snapshot().stale).toBe(true);
    const restarted = await start(runner, { revision: 8 });
    expect(restarted.stale).toBe(false);
    expect(restarted.revision).toBe(8);
    expect(restarted.summary.total).toBe(1);
  });

  it("supersedes a run in flight so its late results are discarded", async () => {
    const slow = deferred();
    const runner = new InspectionRunner({ checks: [{ id: "a", run: () => slow.promise }] });
    const pending = start(runner);
    runner.invalidate(2);
    slow.resolve([finding("noise")]);
    await pending;
    expect(runner.snapshot().results).toEqual({});
    expect(runner.snapshot().stale).toBe(true);
  });
});

describe("snapshot", () => {
  it("reflects intermediate state while a run is in flight", async () => {
    const slow = deferred();
    const runner = new InspectionRunner({ checks: [{ id: "a", run: () => slow.promise }, check("b", [finding("clip")])] });
    const pending = start(runner);
    await new Promise((resolve) => setTimeout(resolve, 10)); // let the fast check land
    const mid = runner.snapshot();
    expect(mid.state).toBe("running");
    expect(mid.results.b).toEqual([finding("clip")]);
    expect(mid.results.a).toBeUndefined();
    slow.resolve([]);
    expect((await pending).state).toBe("done");
  });
});
