// Tests for the inspection runner: the run life cycle, late results, partial checks, source
// switching, cancel, retry, invalidation, progress, chunk descriptors and the findings cap.
import { describe, expect, it } from "vitest";
import type { CheckContext, Finding, InspectionCheck } from "./runner";
import { DEFAULT_CHUNK_SECONDS, DEFAULT_MAX_FINDINGS_PER_CHECK, InspectionRunner } from "./runner";

const finding = (category: string, startSeconds: number, endSeconds: number): Finding => ({
  category,
  startSeconds,
  endSeconds,
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason?: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Lets the runner's continuations run. */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** A check that records its contexts and how often it ran. */
function recordingCheck(
  id: string,
  run: (ctx: CheckContext, call: number) => Promise<Finding[]> | Finding[],
): { check: InspectionCheck; contexts: CheckContext[]; calls: () => number } {
  const contexts: CheckContext[] = [];
  let calls = 0;
  const check: InspectionCheck = {
    id,
    run: (ctx) => {
      contexts.push(ctx);
      calls += 1;
      return Promise.resolve(run(ctx, calls));
    },
  };
  return { check, contexts, calls: () => calls };
}

const START = { sourceId: "src", revision: 1, durationSeconds: 10 };

describe("snapshot", () => {
  it("starts idle", () => {
    const runner = new InspectionRunner({ checks: [] });
    expect(runner.snapshot()).toEqual({
      state: "idle",
      sourceId: null,
      revision: null,
      progress: 0,
      results: {},
      failedChecks: [],
      summary: { total: 0, byCategory: {}, partial: false },
      stale: false,
    });
  });

  it("returns copies that do not affect the runner", async () => {
    const a = recordingCheck("a", () => [finding("noise", 0, 1)]);
    const runner = new InspectionRunner({ checks: [a.check] });
    await runner.start(START);
    const snapshot = runner.snapshot();
    snapshot.results.a!.push(finding("noise", 2, 3));
    snapshot.failedChecks.push("a");
    snapshot.summary.byCategory.noise = 99;
    expect(runner.snapshot().results.a).toHaveLength(1);
    expect(runner.snapshot().failedChecks).toEqual([]);
    expect(runner.snapshot().summary).toEqual({ total: 1, byCategory: { noise: 1 }, partial: false });
  });
});

describe("start", () => {
  it("runs every check with the source, revision, duration and chunk descriptors and resolves with the final snapshot", async () => {
    const a = recordingCheck("a", () => [finding("noise", 0, 1), finding("noise", 2, 3)]);
    const b = recordingCheck("b", () => [finding("silence", 4, 5)]);
    const runner = new InspectionRunner({ checks: [a.check, b.check] });
    const snapshot = await runner.start({ sourceId: "src", revision: "r1", durationSeconds: 100, chunkSeconds: 30 });
    expect(snapshot.state).toBe("done");
    expect(snapshot.sourceId).toBe("src");
    expect(snapshot.revision).toBe("r1");
    expect(snapshot.progress).toBe(1);
    expect(snapshot.results).toEqual({
      a: [finding("noise", 0, 1), finding("noise", 2, 3)],
      b: [finding("silence", 4, 5)],
    });
    expect(snapshot.failedChecks).toEqual([]);
    expect(snapshot.summary).toEqual({ total: 3, byCategory: { noise: 2, silence: 1 }, partial: false });
    expect(snapshot.stale).toBe(false);
    expect(runner.snapshot()).toEqual(snapshot);

    for (const ctx of [...a.contexts, ...b.contexts]) {
      expect(ctx.sourceId).toBe("src");
      expect(ctx.revision).toBe("r1");
      expect(ctx.durationSeconds).toBe(100);
      expect(ctx.isCancelled()).toBe(false);
      expect(ctx.chunks).toEqual([
        { index: 0, startSeconds: 0, endSeconds: 30 },
        { index: 1, startSeconds: 30, endSeconds: 60 },
        { index: 2, startSeconds: 60, endSeconds: 90 },
        { index: 3, startSeconds: 90, endSeconds: 100 },
      ]);
    }
  });

  it("passes chunk descriptors only, never sample arrays, and few enough for an hour-long track", async () => {
    const a = recordingCheck("a", () => []);
    const runner = new InspectionRunner({ checks: [a.check] });
    await runner.start({ sourceId: "src", revision: 1, durationSeconds: 3600 });
    const chunks = a.contexts[0]!.chunks;
    expect(chunks).toHaveLength(3600 / DEFAULT_CHUNK_SECONDS); // 120 descriptors for an hour
    for (const chunk of chunks) {
      expect(Object.keys(chunk).sort()).toEqual(["endSeconds", "index", "startSeconds"]);
      expect(typeof chunk.startSeconds).toBe("number");
      expect(typeof chunk.endSeconds).toBe("number");
    }
    expect(chunks[0]).toEqual({ index: 0, startSeconds: 0, endSeconds: DEFAULT_CHUNK_SECONDS });
    expect(chunks[chunks.length - 1]).toEqual({ index: 119, startSeconds: 3570, endSeconds: 3600 });
  });

  it("builds chunks of chunkSeconds, clamped to the duration and rounded to milliseconds", async () => {
    const a = recordingCheck("a", () => []);
    const runner = new InspectionRunner({ checks: [a.check] });
    await runner.start({ sourceId: "src", revision: 1, durationSeconds: 1, chunkSeconds: 0.1 });
    expect(a.contexts[0]!.chunks).toHaveLength(10);
    expect(a.contexts[0]!.chunks[3]).toEqual({ index: 3, startSeconds: 0.3, endSeconds: 0.4 });
    await runner.start({ sourceId: "src", revision: 1, durationSeconds: 60, chunkSeconds: 30 });
    expect(a.contexts[1]!.chunks).toEqual([
      { index: 0, startSeconds: 0, endSeconds: 30 },
      { index: 1, startSeconds: 30, endSeconds: 60 },
    ]);
    await runner.start({ sourceId: "src", revision: 1, durationSeconds: 10, chunkSeconds: 30 });
    expect(a.contexts[2]!.chunks).toEqual([{ index: 0, startSeconds: 0, endSeconds: 10 }]);
    await runner.start({ sourceId: "src", revision: 1, durationSeconds: 0 });
    expect(a.contexts[3]!.chunks).toEqual([]);
  });

  it("starts every check at once, without waiting for the others", async () => {
    const a = deferred<Finding[]>();
    const b = deferred<Finding[]>();
    const started: string[] = [];
    const checkA: InspectionCheck = { id: "a", run: () => { started.push("a"); return a.promise; } };
    const checkB: InspectionCheck = { id: "b", run: () => { started.push("b"); return b.promise; } };
    const runner = new InspectionRunner({ checks: [checkA, checkB] });
    const running = runner.start(START);
    expect(started).toEqual(["a", "b"]); // both invoked synchronously, neither waits for the other
    a.resolve([]);
    b.resolve([]);
    expect((await running).state).toBe("done");
  });

  it("shows each check's results as it settles, while the run is still running", async () => {
    const a = deferred<Finding[]>();
    const b = deferred<Finding[]>();
    const checkA: InspectionCheck = { id: "a", run: () => a.promise };
    const checkB: InspectionCheck = { id: "b", run: () => b.promise };
    const runner = new InspectionRunner({ checks: [checkA, checkB] });
    const running = runner.start(START);
    a.resolve([finding("noise", 0, 1)]);
    await flush();
    expect(runner.snapshot().state).toBe("running");
    expect(runner.snapshot().results).toEqual({ a: [finding("noise", 0, 1)] });
    b.resolve([]);
    expect((await running).state).toBe("done");
  });
});

describe("progress", () => {
  it("averages the checks' reported fractions, clamped to 0-1, and reaches 1 when done", async () => {
    const a = deferred<Finding[]>();
    const b = deferred<Finding[]>();
    const contexts: CheckContext[] = [];
    const checkA: InspectionCheck = { id: "a", run: (ctx) => { contexts.push(ctx); return a.promise; } };
    const checkB: InspectionCheck = { id: "b", run: (ctx) => { contexts.push(ctx); return b.promise; } };
    const runner = new InspectionRunner({ checks: [checkA, checkB] });
    const running = runner.start(START);
    expect(runner.snapshot().state).toBe("running");
    expect(runner.snapshot().progress).toBe(0);
    contexts[0]!.reportProgress(0.5);
    contexts[1]!.reportProgress(0.25);
    expect(runner.snapshot().progress).toBe(0.375);
    contexts[0]!.reportProgress(1.7); // clamped to 1
    expect(runner.snapshot().progress).toBe(0.625);
    contexts[1]!.reportProgress(-1); // clamped to 0
    expect(runner.snapshot().progress).toBe(0.5);
    a.resolve([finding("noise", 0, 1)]);
    await flush();
    expect(runner.snapshot().progress).toBe(0.5); // a settled counts 1, b's last report was 0
    contexts[0]!.reportProgress(0.1); // ignored: a has settled
    expect(runner.snapshot().progress).toBe(0.5);
    b.resolve([]);
    const snapshot = await running;
    expect(snapshot.progress).toBe(1);
    expect(snapshot.state).toBe("done");
  });
});

describe("cancel", () => {
  it("stops the run, discards late results and resolves the start promise as cancelled", async () => {
    const slow = deferred<Finding[]>();
    let ctx: CheckContext | undefined;
    const check: InspectionCheck = { id: "slow", run: (c) => { ctx = c; return slow.promise; } };
    const runner = new InspectionRunner({ checks: [check] });
    const running = runner.start(START);
    ctx!.reportProgress(0.5);
    runner.cancel();
    expect(ctx!.isCancelled()).toBe(true);
    const snapshot = await running;
    expect(snapshot.state).toBe("cancelled");
    expect(snapshot.results).toEqual({});
    expect(runner.snapshot().state).toBe("cancelled");
    expect(runner.snapshot().progress).toBe(0.5); // frozen where it stopped
    // Late results from the cancelled run never land.
    slow.resolve([finding("noise", 0, 1)]);
    await flush();
    expect(runner.snapshot().results).toEqual({});
    expect(runner.snapshot().state).toBe("cancelled");
    expect(runner.snapshot().summary.total).toBe(0);
  });

  it("is a no-op when no run is in flight", async () => {
    const runner = new InspectionRunner({ checks: [] });
    runner.cancel();
    expect(runner.snapshot().state).toBe("idle");
    const a = recordingCheck("a", () => [finding("noise", 0, 1)]);
    const done = new InspectionRunner({ checks: [a.check] });
    await done.start(START);
    done.cancel();
    expect(done.snapshot().state).toBe("done");
    expect(done.snapshot().results.a).toHaveLength(1);
  });
});

describe("source switching", () => {
  function switchingCheck(): { check: InspectionCheck; runs: { ctx: CheckContext; deferred: Deferred<Finding[]> }[] } {
    const runs: { ctx: CheckContext; deferred: Deferred<Finding[]> }[] = [];
    const check: InspectionCheck = {
      id: "a",
      run: (ctx) => {
        const d = deferred<Finding[]>();
        runs.push({ ctx, deferred: d });
        return d.promise;
      },
    };
    return { check, runs };
  }

  it("discards the superseded run's late results and resolves its promise as cancelled", async () => {
    const { check, runs } = switchingCheck();
    const runner = new InspectionRunner({ checks: [check] });
    const first = runner.start({ sourceId: "one", revision: 1, durationSeconds: 10 });
    const second = runner.start({ sourceId: "two", revision: 2, durationSeconds: 10 });
    expect(runs).toHaveLength(2);
    expect(runs[0]!.ctx.isCancelled()).toBe(true);
    expect(runs[1]!.ctx.isCancelled()).toBe(false);
    expect((await first).state).toBe("cancelled");
    runs[0]!.deferred.resolve([finding("noise", 0, 1)]);
    await flush();
    expect(runner.snapshot().results).toEqual({});
    expect(runner.snapshot().sourceId).toBe("two");
    runs[1]!.deferred.resolve([finding("silence", 1, 2)]);
    const snapshot = await second;
    expect(snapshot.state).toBe("done");
    expect(snapshot.sourceId).toBe("two");
    expect(snapshot.revision).toBe(2);
    expect(snapshot.results).toEqual({ a: [finding("silence", 1, 2)] });
  });

  it("discards a late failure of the superseded run", async () => {
    const { check, runs } = switchingCheck();
    const runner = new InspectionRunner({ checks: [check] });
    const first = runner.start({ sourceId: "one", revision: 1, durationSeconds: 10 });
    const second = runner.start({ sourceId: "two", revision: 2, durationSeconds: 10 });
    runs[0]!.deferred.reject(new Error("boom"));
    await flush();
    expect((await first).state).toBe("cancelled");
    expect(runner.snapshot().failedChecks).toEqual([]);
    runs[1]!.deferred.resolve([]);
    expect((await second).state).toBe("done");
    expect(runner.snapshot().failedChecks).toEqual([]);
  });

  it("a re-start on the same source discards the previous run's late results", async () => {
    const { check, runs } = switchingCheck();
    const runner = new InspectionRunner({ checks: [check] });
    const first = runner.start({ sourceId: "src", revision: 1, durationSeconds: 10 });
    const second = runner.start({ sourceId: "src", revision: 2, durationSeconds: 10 });
    runs[0]!.deferred.resolve([finding("noise", 0, 1)]);
    await flush();
    expect((await first).state).toBe("cancelled");
    expect(runner.snapshot().results).toEqual({});
    runs[1]!.deferred.resolve([finding("noise", 2, 3)]);
    const snapshot = await second;
    expect(snapshot.revision).toBe(2);
    expect(snapshot.results).toEqual({ a: [finding("noise", 2, 3)] });
  });
});

describe("partial checks", () => {
  it("keeps the other checks' results when one check fails, with summary.partial true", async () => {
    const good = recordingCheck("good", () => [finding("noise", 0, 1)]);
    const bad: InspectionCheck = { id: "bad", run: () => Promise.reject(new Error("boom")) };
    const runner = new InspectionRunner({ checks: [good.check, bad] });
    const snapshot = await runner.start(START);
    expect(snapshot.state).toBe("done");
    expect(snapshot.results).toEqual({ good: [finding("noise", 0, 1)] });
    expect(snapshot.failedChecks).toEqual(["bad"]);
    expect(snapshot.summary).toEqual({ total: 1, byCategory: { noise: 1 }, partial: true });
  });

  it("treats a check that throws synchronously as failed", async () => {
    const bad: InspectionCheck = {
      id: "bad",
      run: () => {
        throw new Error("boom");
      },
    };
    const runner = new InspectionRunner({ checks: [bad] });
    const snapshot = await runner.start(START);
    expect(snapshot.state).toBe("error");
    expect(snapshot.failedChecks).toEqual(["bad"]);
  });

  it("is in state error when no check produced results", async () => {
    const bad1: InspectionCheck = { id: "bad1", run: () => Promise.reject(new Error("one")) };
    const bad2: InspectionCheck = { id: "bad2", run: () => Promise.reject(new Error("two")) };
    const runner = new InspectionRunner({ checks: [bad1, bad2] });
    const snapshot = await runner.start(START);
    expect(snapshot.state).toBe("error");
    expect(snapshot.results).toEqual({});
    expect(snapshot.failedChecks).toEqual(["bad1", "bad2"]);
    expect(snapshot.summary.partial).toBe(true);
  });

  it("a check that succeeds with no findings still counts as a result", async () => {
    const empty = recordingCheck("empty", () => []);
    const bad: InspectionCheck = { id: "bad", run: () => Promise.reject(new Error("boom")) };
    const runner = new InspectionRunner({ checks: [empty.check, bad] });
    const snapshot = await runner.start(START);
    expect(snapshot.state).toBe("done");
    expect(snapshot.results).toEqual({ empty: [] });
    expect(snapshot.failedChecks).toEqual(["bad"]);
    expect(snapshot.summary).toEqual({ total: 0, byCategory: {}, partial: true });
  });
});

describe("retry", () => {
  it("reruns only the failed checks and keeps the other results", async () => {
    let badCalls = 0;
    const good = recordingCheck("good", () => [finding("noise", 0, 1)]);
    const bad: InspectionCheck = {
      id: "bad",
      run: () => {
        badCalls += 1;
        return badCalls === 1
          ? Promise.reject(new Error("boom"))
          : Promise.resolve([finding("silence", 2, 3)]);
      },
    };
    const runner = new InspectionRunner({ checks: [good.check, bad] });
    const first = await runner.start(START);
    expect(first.summary.partial).toBe(true);
    const retried = await runner.retry();
    expect(badCalls).toBe(2);
    expect(good.calls()).toBe(1); // not rerun
    expect(retried.state).toBe("done");
    expect(retried.failedChecks).toEqual([]);
    expect(retried.summary).toEqual({ total: 2, byCategory: { noise: 1, silence: 1 }, partial: false });
    expect(retried.results).toEqual({ good: [finding("noise", 0, 1)], bad: [finding("silence", 2, 3)] });
  });

  it("keeps earlier results when a retried check fails again", async () => {
    const good = recordingCheck("good", () => [finding("noise", 0, 1)]);
    const bad: InspectionCheck = { id: "bad", run: () => Promise.reject(new Error("boom")) };
    const runner = new InspectionRunner({ checks: [good.check, bad] });
    await runner.start(START);
    const retried = await runner.retry();
    expect(retried.state).toBe("done");
    expect(retried.results.good).toHaveLength(1);
    expect(retried.failedChecks).toEqual(["bad"]);
    expect(retried.summary.partial).toBe(true);
    expect(good.calls()).toBe(1);
  });

  it("reruns every check after a run where all failed", async () => {
    let calls = 0;
    const flaky: InspectionCheck = {
      id: "flaky",
      run: () => {
        calls += 1;
        return calls === 1 ? Promise.reject(new Error("boom")) : Promise.resolve([finding("noise", 0, 1)]);
      },
    };
    const runner = new InspectionRunner({ checks: [flaky] });
    expect((await runner.start(START)).state).toBe("error");
    const retried = await runner.retry();
    expect(calls).toBe(2);
    expect(retried.state).toBe("done");
    expect(retried.results.flaky).toHaveLength(1);
  });

  it("is a no-op when the last run had no failures", async () => {
    const a = recordingCheck("a", () => [finding("noise", 0, 1)]);
    const runner = new InspectionRunner({ checks: [a.check] });
    await runner.start(START);
    const snapshot = await runner.retry();
    expect(a.calls()).toBe(1);
    expect(snapshot.state).toBe("done");
    expect(snapshot.results.a).toHaveLength(1);
  });

  it("is a no-op before any run and after invalidate", async () => {
    const a = recordingCheck("a", () => [finding("noise", 0, 1)]);
    const runner = new InspectionRunner({ checks: [a.check] });
    expect((await runner.retry()).state).toBe("idle");
    await runner.start(START);
    runner.invalidate(2);
    const snapshot = await runner.retry();
    expect(a.calls()).toBe(1);
    expect(snapshot.stale).toBe(true);
    expect(snapshot.results).toEqual({});
  });
});

describe("invalidate", () => {
  it("marks the snapshot stale, clears results and retags the revision", async () => {
    const a = recordingCheck("a", () => [finding("noise", 0, 1)]);
    const runner = new InspectionRunner({ checks: [a.check] });
    await runner.start(START);
    runner.invalidate(2);
    const snapshot = runner.snapshot();
    expect(snapshot.stale).toBe(true);
    expect(snapshot.results).toEqual({});
    expect(snapshot.failedChecks).toEqual([]);
    expect(snapshot.summary).toEqual({ total: 0, byCategory: {}, partial: false });
    expect(snapshot.revision).toBe(2);
    expect(snapshot.sourceId).toBe("src");
    expect(snapshot.progress).toBe(0);
  });

  it("keeps the revision when not given one", async () => {
    const a = recordingCheck("a", () => [finding("noise", 0, 1)]);
    const runner = new InspectionRunner({ checks: [a.check] });
    await runner.start(START);
    runner.invalidate();
    expect(runner.snapshot().stale).toBe(true);
    expect(runner.snapshot().revision).toBe(1);
  });

  it("supersedes a run in flight so its late results cannot land", async () => {
    const slow = deferred<Finding[]>();
    const check: InspectionCheck = { id: "slow", run: () => slow.promise };
    const runner = new InspectionRunner({ checks: [check] });
    const running = runner.start(START);
    runner.invalidate(2);
    expect((await running).state).toBe("cancelled");
    slow.resolve([finding("noise", 0, 1)]);
    await flush();
    const snapshot = runner.snapshot();
    expect(snapshot.results).toEqual({});
    expect(snapshot.state).toBe("cancelled");
    expect(snapshot.stale).toBe(true);
    expect(snapshot.revision).toBe(2);
  });

  it("is cleared by the next start", async () => {
    const a = recordingCheck("a", () => [finding("noise", 0, 1)]);
    const runner = new InspectionRunner({ checks: [a.check] });
    await runner.start(START);
    runner.invalidate(2);
    const snapshot = await runner.start({ sourceId: "src", revision: 2, durationSeconds: 10 });
    expect(snapshot.stale).toBe(false);
    expect(snapshot.results.a).toHaveLength(1);
  });
});

describe("findings cap", () => {
  const many = (n: number): Finding[] => Array.from({ length: n }, (_, i) => finding("noise", i, i + 0.5));

  it("caps findings per check at 1000 by default", async () => {
    const a = recordingCheck("a", () => many(1500));
    const runner = new InspectionRunner({ checks: [a.check] });
    const snapshot = await runner.start(START);
    expect(snapshot.results.a).toHaveLength(DEFAULT_MAX_FINDINGS_PER_CHECK);
    expect(snapshot.results.a).toHaveLength(1000);
    expect(snapshot.summary.total).toBe(1000);
  });

  it("honors maxFindingsPerCheck and keeps the first findings", async () => {
    const a = recordingCheck("a", () => many(5));
    const runner = new InspectionRunner({ checks: [a.check], maxFindingsPerCheck: 2 });
    const snapshot = await runner.start(START);
    expect(snapshot.results.a).toEqual(many(5).slice(0, 2));
  });

  it("caps each check separately", async () => {
    const a = recordingCheck("a", () => many(3));
    const b = recordingCheck("b", () => many(4));
    const runner = new InspectionRunner({ checks: [a.check, b.check], maxFindingsPerCheck: 2 });
    const snapshot = await runner.start(START);
    expect(snapshot.results.a).toHaveLength(2);
    expect(snapshot.results.b).toHaveLength(2);
    expect(snapshot.summary.total).toBe(4);
  });

  it("drops findings that do not have the minimum shape", async () => {
    const good = finding("noise", 0, 1);
    const check: InspectionCheck = {
      id: "a",
      run: () =>
        Promise.resolve([
          good,
          { category: 42, startSeconds: 0, endSeconds: 1 } as unknown as Finding,
          null as unknown as Finding,
          { category: "x" } as unknown as Finding,
        ]),
    };
    const runner = new InspectionRunner({ checks: [check] });
    const snapshot = await runner.start(START);
    expect(snapshot.results.a).toEqual([good]);
  });
});
