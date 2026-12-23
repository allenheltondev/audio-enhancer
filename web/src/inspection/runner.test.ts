import { describe, expect, it } from "vitest";
import { DEFAULT_CHUNK_SECONDS, DEFAULT_MAX_FINDINGS_PER_CHECK, InspectionRunner } from "./runner";
import type { Finding, InspectionContext } from "./runner";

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

/** Lets queued microtasks and their continuations run: check run() calls and settlements. */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

const finding = (category: string, startSeconds: number, endSeconds = startSeconds + 1): Finding => ({
  category,
  startSeconds,
  endSeconds,
});

/** A check whose run() hands back a deferred promise, so a test decides when it finishes. */
function manualCheck(id: string) {
  const calls: InspectionContext[] = [];
  const deferreds: Deferred<Finding[]>[] = [];
  const check = {
    id,
    run(ctx: InspectionContext): Promise<Finding[]> {
      calls.push(ctx);
      const d = deferred<Finding[]>();
      deferreds.push(d);
      return d.promise;
    },
  };
  return { check, calls, deferreds };
}

describe("initial snapshot", () => {
  it("is idle with no results", () => {
    const runner = new InspectionRunner({ checks: [{ id: "a", run: () => Promise.resolve([]) }] });
    expect(runner.snapshot()).toEqual({
      state: "idle",
      sourceId: "",
      revision: 0,
      progress: 0,
      results: {},
      failedChecks: [],
      summary: { total: 0, byCategory: {}, partial: false },
      stale: false,
    });
  });
});

describe("constructor", () => {
  it("rejects duplicate check ids", () => {
    expect(
      () =>
        new InspectionRunner({
          checks: [
            { id: "a", run: () => Promise.resolve([]) },
            { id: "a", run: () => Promise.resolve([]) },
          ],
        }),
    ).toThrow(/duplicate check id/);
  });
});

describe("start", () => {
  it("runs every check with the source, revision and chunk descriptors, and resolves done", async () => {
    const seen: InspectionContext[] = [];
    const runner = new InspectionRunner({
      checks: [
        {
          id: "noise",
          run: (ctx) => {
            seen.push(ctx);
            return Promise.resolve([finding("noise", 1, 2)]);
          },
        },
        {
          id: "silence",
          run: (ctx) => {
            seen.push(ctx);
            return Promise.resolve([finding("silence", 3, 4), finding("noise", 5, 6)]);
          },
        },
      ],
    });
    const snapshot = await runner.start({ sourceId: "track-1", revision: 7, durationSeconds: 100, chunkSeconds: 30 });
    expect(snapshot.state).toBe("done");
    expect(snapshot.sourceId).toBe("track-1");
    expect(snapshot.revision).toBe(7);
    expect(snapshot.progress).toBe(1);
    expect(snapshot.stale).toBe(false);
    expect(snapshot.failedChecks).toEqual([]);
    expect(snapshot.results).toEqual({
      noise: [finding("noise", 1, 2)],
      silence: [finding("silence", 3, 4), finding("noise", 5, 6)],
    });
    expect(snapshot.summary).toEqual({ total: 3, byCategory: { noise: 2, silence: 1 }, partial: false });
    // Both checks saw the same source and chunk descriptors, and no sample arrays.
    expect(seen.length).toBe(2);
    for (const ctx of seen) {
      expect(ctx.sourceId).toBe("track-1");
      expect(ctx.revision).toBe(7);
      expect(ctx.durationSeconds).toBe(100);
      expect(ctx.chunks).toEqual([
        { index: 0, startSeconds: 0, endSeconds: 30 },
        { index: 1, startSeconds: 30, endSeconds: 60 },
        { index: 2, startSeconds: 60, endSeconds: 90 },
        { index: 3, startSeconds: 90, endSeconds: 100 },
      ]);
      expect(ctx.isCancelled()).toBe(false);
    }
    expect(Object.keys(seen[0]!.chunks[0]!).sort()).toEqual(["endSeconds", "index", "startSeconds"]);
  });

  it("runs checks concurrently", async () => {
    const a = manualCheck("a");
    const b = manualCheck("b");
    const runner = new InspectionRunner({ checks: [a.check, b.check] });
    const promise = runner.start({ sourceId: "s", revision: 1, durationSeconds: 60 });
    await flush();
    expect(a.calls.length).toBe(1);
    expect(b.calls.length).toBe(1);
    expect(runner.snapshot().state).toBe("running");
    a.deferreds[0]!.resolve([finding("x", 0, 1)]);
    await flush();
    expect(runner.snapshot().state).toBe("running"); // b still running
    b.deferreds[0]!.resolve([]);
    const snapshot = await promise;
    expect(snapshot.state).toBe("done");
  });

  it("describes an hour-long track with duration/chunkSeconds descriptors", async () => {
    let chunks: InspectionContext["chunks"] = [];
    const runner = new InspectionRunner({
      checks: [
        {
          id: "a",
          run: (ctx) => {
            chunks = ctx.chunks;
            return Promise.resolve([]);
          },
        },
      ],
    });
    await runner.start({ sourceId: "s", revision: 1, durationSeconds: 3600 });
    expect(chunks.length).toBe(3600 / DEFAULT_CHUNK_SECONDS); // 120 descriptors, not samples
    expect(chunks[0]).toEqual({ index: 0, startSeconds: 0, endSeconds: DEFAULT_CHUNK_SECONDS });
    expect(chunks[chunks.length - 1]).toEqual({ index: 119, startSeconds: 3570, endSeconds: 3600 });
    for (const chunk of chunks) {
      expect(Object.keys(chunk).sort()).toEqual(["endSeconds", "index", "startSeconds"]);
    }
  });

  it("clamps the last chunk to the duration and handles odd durations", async () => {
    const seen: InspectionContext[] = [];
    const runner = new InspectionRunner({
      checks: [
        {
          id: "a",
          run: (ctx) => {
            seen.push(ctx);
            return Promise.resolve([]);
          },
        },
      ],
    });
    await runner.start({ sourceId: "s", revision: 1, durationSeconds: 10, chunkSeconds: 30 });
    expect(seen[0]!.chunks).toEqual([{ index: 0, startSeconds: 0, endSeconds: 10 }]);
    await runner.start({ sourceId: "s", revision: 1, durationSeconds: 0 });
    expect(seen[1]!.chunks).toEqual([]);
  });

  it("falls back to the default chunk length for a missing or invalid chunkSeconds", async () => {
    const seen: InspectionContext[] = [];
    const runner = new InspectionRunner({
      checks: [
        {
          id: "a",
          run: (ctx) => {
            seen.push(ctx);
            return Promise.resolve([]);
          },
        },
      ],
    });
    for (const chunkSeconds of [0, -5, Number.NaN]) {
      await runner.start({ sourceId: "s", revision: 1, durationSeconds: 60, chunkSeconds });
    }
    for (const ctx of seen) {
      expect(ctx.chunks.length).toBe(60 / DEFAULT_CHUNK_SECONDS);
    }
  });

  it("aggregates per-check progress and clamps reports to 0-1", async () => {
    const a = manualCheck("a");
    const b = manualCheck("b");
    const runner = new InspectionRunner({ checks: [a.check, b.check] });
    const promise = runner.start({ sourceId: "s", revision: 1, durationSeconds: 60 });
    await flush();
    const ctxA = a.calls[0]!;
    const ctxB = b.calls[0]!;
    expect(runner.snapshot().progress).toBe(0);
    ctxA.reportProgress(0.5);
    expect(runner.snapshot().progress).toBe(0.25); // mean of 0.5 and 0
    ctxB.reportProgress(0.5);
    expect(runner.snapshot().progress).toBe(0.5);
    ctxA.reportProgress(2); // clamped to 1
    expect(runner.snapshot().progress).toBe(0.75);
    ctxB.reportProgress(-1); // clamped to 0
    expect(runner.snapshot().progress).toBe(0.5);
    ctxB.reportProgress(Number.NaN); // ignored
    expect(runner.snapshot().progress).toBe(0.5);
    a.deferreds[0]!.resolve([]);
    await flush();
    expect(runner.snapshot().progress).toBe(0.5); // a settled counts 1, b at 0
    b.deferreds[0]!.resolve([]);
    expect((await promise).progress).toBe(1);
  });

  it("caps findings per check at maxFindingsPerCheck (default 1000)", async () => {
    const many = Array.from({ length: 1500 }, (_, i) => finding("noise", i, i + 0.5));
    const runner = new InspectionRunner({ checks: [{ id: "a", run: () => Promise.resolve(many) }] });
    const snapshot = await runner.start({ sourceId: "s", revision: 1, durationSeconds: 60 });
    expect(snapshot.results.a!).toHaveLength(DEFAULT_MAX_FINDINGS_PER_CHECK);
    expect(snapshot.summary.total).toBe(DEFAULT_MAX_FINDINGS_PER_CHECK);
    expect(DEFAULT_MAX_FINDINGS_PER_CHECK).toBeLessThanOrEqual(1000);
  });

  it("honours a custom maxFindingsPerCheck", async () => {
    const many = [finding("n", 0, 1), finding("n", 1, 2), finding("n", 2, 3)];
    const runner = new InspectionRunner({
      checks: [{ id: "a", run: () => Promise.resolve(many) }],
      maxFindingsPerCheck: 2,
    });
    const snapshot = await runner.start({ sourceId: "s", revision: 1, durationSeconds: 60 });
    expect(snapshot.results.a).toEqual([finding("n", 0, 1), finding("n", 1, 2)]);
    expect(snapshot.summary.total).toBe(2);
  });

  it("keeps extra finding fields", async () => {
    const runner = new InspectionRunner({
      checks: [
        {
          id: "a",
          run: () => Promise.resolve([{ category: "noise", startSeconds: 0, endSeconds: 1, severity: "high" }]),
        },
      ],
    });
    const snapshot = await runner.start({ sourceId: "s", revision: 1, durationSeconds: 60 });
    expect(snapshot.results.a![0]).toEqual({ category: "noise", startSeconds: 0, endSeconds: 1, severity: "high" });
  });
});

describe("cancel", () => {
  it("marks the run cancelled, keeps early results and discards late ones", async () => {
    const a = manualCheck("a");
    const b = manualCheck("b");
    const runner = new InspectionRunner({ checks: [a.check, b.check] });
    const promise = runner.start({ sourceId: "s", revision: 1, durationSeconds: 60 });
    await flush();
    a.deferreds[0]!.resolve([finding("noise", 0, 1)]);
    await flush();
    runner.cancel();
    const snapshot = await promise;
    expect(snapshot.state).toBe("cancelled");
    expect(snapshot.results).toEqual({ a: [finding("noise", 0, 1)] });
    expect(runner.snapshot().state).toBe("cancelled");
    expect(runner.snapshot().summary.partial).toBe(true); // b never delivered
    // b finishes late: discarded.
    b.deferreds[0]!.resolve([finding("noise", 2, 3)]);
    await flush();
    expect(runner.snapshot().results).toEqual({ a: [finding("noise", 0, 1)] });
  });

  it("tells the cancelled run's checks they are cancelled", async () => {
    const a = manualCheck("a");
    const runner = new InspectionRunner({ checks: [a.check] });
    const promise = runner.start({ sourceId: "s", revision: 1, durationSeconds: 60 });
    await flush();
    const ctx = a.calls[0]!;
    expect(ctx.isCancelled()).toBe(false);
    runner.cancel();
    expect(ctx.isCancelled()).toBe(true);
    a.deferreds[0]!.resolve([finding("noise", 0, 1)]); // late: discarded
    await flush();
    expect((await promise).state).toBe("cancelled");
    expect(runner.snapshot().results).toEqual({});
  });

  it("freezes progress where it stopped and ignores late reports", async () => {
    const a = manualCheck("a");
    const b = manualCheck("b");
    const runner = new InspectionRunner({ checks: [a.check, b.check] });
    const promise = runner.start({ sourceId: "s", revision: 1, durationSeconds: 60 });
    await flush();
    a.calls[0]!.reportProgress(0.5);
    b.calls[0]!.reportProgress(0.5);
    expect(runner.snapshot().progress).toBe(0.5);
    runner.cancel();
    expect(runner.snapshot().progress).toBe(0.5);
    a.calls[0]!.reportProgress(1); // late report: ignored
    expect(runner.snapshot().progress).toBe(0.5);
    a.deferreds[0]!.resolve([]);
    b.deferreds[0]!.resolve([]);
    await flush();
    expect(runner.snapshot().progress).toBe(0.5);
    expect((await promise).state).toBe("cancelled");
  });

  it("does nothing when no run is in flight", async () => {
    const runner = new InspectionRunner({ checks: [{ id: "a", run: () => Promise.resolve([]) }] });
    runner.cancel();
    expect(runner.snapshot().state).toBe("idle");
    await runner.start({ sourceId: "s", revision: 1, durationSeconds: 60 });
    runner.cancel();
    expect(runner.snapshot().state).toBe("done");
  });
});

describe("source switching and re-start", () => {
  it("discards the superseded run's late results and resolves its promise as cancelled", async () => {
    const a = manualCheck("a");
    const b = manualCheck("b");
    const runner = new InspectionRunner({ checks: [a.check, b.check] });
    const first = runner.start({ sourceId: "track-1", revision: 1, durationSeconds: 60 });
    await flush();
    // track-1's check a delivers early, before the switch.
    a.deferreds[0]!.resolve([finding("noise", 0, 1)]);
    await flush();
    const second = runner.start({ sourceId: "track-2", revision: 4, durationSeconds: 120 });
    const firstSnapshot = await first;
    expect(firstSnapshot.state).toBe("cancelled");
    expect(firstSnapshot.sourceId).toBe("track-1");
    // Early results are kept in the old run's own snapshot.
    expect(firstSnapshot.results).toEqual({ a: [finding("noise", 0, 1)] });
    await flush();
    expect(runner.snapshot().sourceId).toBe("track-2");
    expect(runner.snapshot().state).toBe("running");
    expect(runner.snapshot().results).toEqual({});
    // The old run's remaining check delivers late: discarded.
    b.deferreds[0]!.resolve([finding("noise", 5, 6)]);
    await flush();
    expect(runner.snapshot().results).toEqual({});
    // The old run's checks see themselves cancelled.
    expect(a.calls[0]!.isCancelled()).toBe(true);
    expect(b.calls[0]!.isCancelled()).toBe(true);
    // The new run finishes.
    a.deferreds[1]!.resolve([finding("silence", 1, 2)]);
    b.deferreds[1]!.resolve([]);
    const secondSnapshot = await second;
    expect(secondSnapshot.state).toBe("done");
    expect(secondSnapshot.sourceId).toBe("track-2");
    expect(secondSnapshot.revision).toBe(4);
    expect(secondSnapshot.results).toEqual({ a: [finding("silence", 1, 2)], b: [] });
    expect(runner.snapshot().results).toEqual({ a: [finding("silence", 1, 2)], b: [] });
  });

  it("ignores late progress reports from a superseded run", async () => {
    const a = manualCheck("a");
    const runner = new InspectionRunner({ checks: [a.check] });
    const first = runner.start({ sourceId: "one", revision: 1, durationSeconds: 60 });
    await flush();
    const second = runner.start({ sourceId: "two", revision: 1, durationSeconds: 60 });
    await flush();
    a.calls[0]!.reportProgress(1); // old run: ignored
    expect(runner.snapshot().progress).toBe(0);
    a.calls[1]!.reportProgress(0.5);
    expect(runner.snapshot().progress).toBe(0.5);
    a.deferreds[0]!.resolve([finding("noise", 0, 1)]); // old run, late result: ignored
    a.deferreds[1]!.resolve([]);
    expect((await second).results).toEqual({ a: [] });
    expect((await first).state).toBe("cancelled");
  });

  it("clears previous results on a re-start", async () => {
    const a = manualCheck("a");
    const runner = new InspectionRunner({ checks: [a.check] });
    const first = runner.start({ sourceId: "s", revision: 1, durationSeconds: 60 });
    await flush();
    a.deferreds[0]!.resolve([finding("noise", 0, 1)]);
    expect((await first).results.a).toHaveLength(1);
    const second = runner.start({ sourceId: "s", revision: 2, durationSeconds: 60 });
    await flush();
    expect(runner.snapshot().results).toEqual({});
    a.deferreds[1]!.resolve([finding("noise", 5, 6)]);
    const snapshot = await second;
    expect(snapshot.revision).toBe(2);
    expect(snapshot.results).toEqual({ a: [finding("noise", 5, 6)] });
  });
});

describe("partial checks", () => {
  it("keeps the other results when one check fails", async () => {
    const runner = new InspectionRunner({
      checks: [
        { id: "good", run: () => Promise.resolve([finding("noise", 0, 1)]) },
        { id: "bad", run: () => Promise.reject(new Error("boom")) },
        { id: "alsoGood", run: () => Promise.resolve([finding("silence", 2, 3)]) },
      ],
    });
    const snapshot = await runner.start({ sourceId: "s", revision: 1, durationSeconds: 60 });
    expect(snapshot.state).toBe("done");
    expect(snapshot.failedChecks).toEqual(["bad"]);
    expect(snapshot.results).toEqual({
      good: [finding("noise", 0, 1)],
      alsoGood: [finding("silence", 2, 3)],
    });
    expect(snapshot.summary).toEqual({ total: 2, byCategory: { noise: 1, silence: 1 }, partial: true });
  });

  it("is an error when no check produced results, and start() still resolves", async () => {
    const runner = new InspectionRunner({
      checks: [
        { id: "a", run: () => Promise.reject(new Error("x")) },
        {
          id: "b",
          run: () => {
            throw new Error("sync"); // a synchronous throw also fails the check
          },
        },
      ],
    });
    const snapshot = await runner.start({ sourceId: "s", revision: 1, durationSeconds: 60 });
    expect(snapshot.state).toBe("error");
    expect(snapshot.failedChecks).toEqual(["a", "b"]);
    expect(snapshot.results).toEqual({});
    expect(snapshot.summary).toEqual({ total: 0, byCategory: {}, partial: false });
    expect(snapshot.progress).toBe(1); // every check settled
  });

  it("finishes immediately when there are no checks", async () => {
    const runner = new InspectionRunner({ checks: [] });
    const snapshot = await runner.start({ sourceId: "s", revision: 1, durationSeconds: 60 });
    expect(snapshot.state).toBe("done");
    expect(snapshot.progress).toBe(1);
    expect(snapshot.summary).toEqual({ total: 0, byCategory: {}, partial: false });
  });
});

describe("retry", () => {
  it("reruns only the failed checks and keeps the rest", async () => {
    const good = manualCheck("good");
    const bad = manualCheck("bad");
    const runner = new InspectionRunner({ checks: [good.check, bad.check] });
    const first = runner.start({ sourceId: "s", revision: 3, durationSeconds: 90, chunkSeconds: 30 });
    await flush();
    good.deferreds[0]!.resolve([finding("noise", 0, 1)]);
    bad.deferreds[0]!.reject(new Error("boom"));
    const firstSnapshot = await first;
    expect(firstSnapshot.state).toBe("done");
    expect(firstSnapshot.failedChecks).toEqual(["bad"]);
    expect(firstSnapshot.summary.partial).toBe(true);

    const retryPromise = runner.retry();
    await flush();
    expect(good.calls.length).toBe(1); // not rerun
    expect(bad.calls.length).toBe(2); // rerun
    expect(runner.snapshot().state).toBe("running");
    // The retried check gets the original source, revision and chunks.
    const ctx = bad.calls[1]!;
    expect(ctx.sourceId).toBe("s");
    expect(ctx.revision).toBe(3);
    expect(ctx.durationSeconds).toBe(90);
    expect(ctx.chunks.length).toBe(3);
    bad.deferreds[1]!.resolve([finding("silence", 4, 5)]);
    const retried = await retryPromise;
    expect(retried.state).toBe("done");
    expect(retried.failedChecks).toEqual([]);
    expect(retried.summary.partial).toBe(false);
    expect(retried.results).toEqual({
      good: [finding("noise", 0, 1)],
      bad: [finding("silence", 4, 5)],
    });
  });

  it("is a no-op when no check failed", async () => {
    const a = manualCheck("a");
    const runner = new InspectionRunner({ checks: [a.check] });
    const first = runner.start({ sourceId: "s", revision: 1, durationSeconds: 60 });
    await flush();
    a.deferreds[0]!.resolve([]);
    await first;
    const before = runner.snapshot();
    const after = await runner.retry();
    expect(after).toEqual(before);
    expect(a.calls.length).toBe(1);
  });

  it("is a no-op while a run is in flight", async () => {
    const a = manualCheck("a");
    const runner = new InspectionRunner({ checks: [a.check] });
    const running = runner.start({ sourceId: "s", revision: 1, durationSeconds: 60 });
    await flush();
    const snapshot = await runner.retry();
    expect(snapshot.state).toBe("running");
    expect(a.calls.length).toBe(1);
    a.deferreds[0]!.resolve([]);
    expect((await running).state).toBe("done");
  });

  it("can recover a run where every check failed", async () => {
    const a = manualCheck("a");
    const b = manualCheck("b");
    const runner = new InspectionRunner({ checks: [a.check, b.check] });
    const first = runner.start({ sourceId: "s", revision: 1, durationSeconds: 60 });
    await flush();
    a.deferreds[0]!.reject(new Error("x"));
    b.deferreds[0]!.reject(new Error("y"));
    expect((await first).state).toBe("error");
    const retryPromise = runner.retry();
    await flush();
    expect(a.calls.length).toBe(2);
    expect(b.calls.length).toBe(2);
    a.deferreds[1]!.resolve([finding("noise", 0, 1)]);
    b.deferreds[1]!.reject(new Error("z"));
    const retried = await retryPromise;
    expect(retried.state).toBe("done"); // one check produced results
    expect(retried.failedChecks).toEqual(["b"]);
    expect(retried.summary.partial).toBe(true);
  });

  it("leaves a check failed when its retry fails again", async () => {
    const a = manualCheck("a");
    const runner = new InspectionRunner({ checks: [a.check] });
    const first = runner.start({ sourceId: "s", revision: 1, durationSeconds: 60 });
    await flush();
    a.deferreds[0]!.reject(new Error("x"));
    expect((await first).state).toBe("error");
    const retryPromise = runner.retry();
    await flush();
    a.deferreds[1]!.reject(new Error("y"));
    const retried = await retryPromise;
    expect(retried.state).toBe("error");
    expect(retried.failedChecks).toEqual(["a"]);
  });

  it("reruns a check that failed before a cancel", async () => {
    const a = manualCheck("a");
    const b = manualCheck("b");
    const runner = new InspectionRunner({ checks: [a.check, b.check] });
    const first = runner.start({ sourceId: "s", revision: 1, durationSeconds: 60 });
    await flush();
    a.deferreds[0]!.reject(new Error("x"));
    await flush();
    runner.cancel();
    expect((await first).state).toBe("cancelled");
    const retryPromise = runner.retry();
    await flush();
    expect(a.calls.length).toBe(2); // the failed check is rerun
    expect(b.calls.length).toBe(1); // the cancelled one is not
    a.deferreds[1]!.resolve([finding("noise", 0, 1)]);
    const retried = await retryPromise;
    expect(retried.failedChecks).toEqual([]);
    expect(retried.results.a).toEqual([finding("noise", 0, 1)]);
  });
});

describe("invalidate", () => {
  it("marks the snapshot stale and clears results, recording the new revision", async () => {
    const runner = new InspectionRunner({
      checks: [{ id: "a", run: () => Promise.resolve([finding("noise", 0, 1)]) }],
    });
    await runner.start({ sourceId: "s", revision: 1, durationSeconds: 60 });
    runner.invalidate(2);
    expect(runner.snapshot()).toEqual({
      state: "idle",
      sourceId: "s",
      revision: 2,
      progress: 0,
      results: {},
      failedChecks: [],
      summary: { total: 0, byCategory: {}, partial: false },
      stale: true,
    });
  });

  it("keeps the revision when none is given", async () => {
    const runner = new InspectionRunner({ checks: [{ id: "a", run: () => Promise.resolve([]) }] });
    await runner.start({ sourceId: "s", revision: 5, durationSeconds: 60 });
    runner.invalidate();
    expect(runner.snapshot().revision).toBe(5);
    expect(runner.snapshot().stale).toBe(true);
  });

  it("drops an in-flight run so its late results never arrive", async () => {
    const a = manualCheck("a");
    const runner = new InspectionRunner({ checks: [a.check] });
    const promise = runner.start({ sourceId: "s", revision: 1, durationSeconds: 60 });
    await flush();
    runner.invalidate(2);
    expect((await promise).state).toBe("cancelled");
    a.deferreds[0]!.resolve([finding("noise", 0, 1)]);
    await flush();
    expect(runner.snapshot().results).toEqual({});
    expect(runner.snapshot().stale).toBe(true);
    expect(runner.snapshot().state).toBe("idle");
  });

  it("stays stale until the next start", async () => {
    const runner = new InspectionRunner({ checks: [{ id: "a", run: () => Promise.resolve([]) }] });
    await runner.start({ sourceId: "s", revision: 1, durationSeconds: 60 });
    runner.invalidate(2);
    expect(runner.snapshot().stale).toBe(true);
    const snapshot = await runner.start({ sourceId: "s", revision: 2, durationSeconds: 60 });
    expect(snapshot.stale).toBe(false);
  });

  it("leaves nothing to retry afterwards", async () => {
    const a = manualCheck("a");
    const runner = new InspectionRunner({ checks: [a.check] });
    const first = runner.start({ sourceId: "s", revision: 1, durationSeconds: 60 });
    await flush();
    a.deferreds[0]!.reject(new Error("x"));
    await first;
    runner.invalidate(2);
    const snapshot = await runner.retry();
    expect(snapshot.state).toBe("idle");
    expect(a.calls.length).toBe(1);
  });
});

describe("snapshot", () => {
  it("returns a fresh copy each call", async () => {
    const runner = new InspectionRunner({
      checks: [{ id: "a", run: () => Promise.resolve([finding("noise", 0, 1)]) }],
    });
    const first = await runner.start({ sourceId: "s", revision: 1, durationSeconds: 60 });
    first.results.a!.push(finding("noise", 9, 10));
    first.failedChecks.push("x");
    const second = runner.snapshot();
    expect(second.results.a).toEqual([finding("noise", 0, 1)]);
    expect(second.failedChecks).toEqual([]);
    expect(second).not.toBe(first);
  });
});
