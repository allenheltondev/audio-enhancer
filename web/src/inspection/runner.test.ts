import { describe, expect, it } from "vitest";
import { InspectionRunner, MAX_FINDINGS_PER_CHECK, chunksOf, type Check, type CheckContext, type Finding } from "./runner";

const finding = (category: string, startSeconds = 1): Finding => ({ category, startSeconds, endSeconds: startSeconds + 0.5 });
const hour = { sourceId: "original", revision: "r1", durationSeconds: 3600 };
/** Lets everything already settled reach the runner. */
const flush = () => new Promise((resolve) => setTimeout(resolve));

/** A check whose runs the test finishes by hand, oldest first unless told which. */
function manual(id: string) {
  const runs: { ctx: CheckContext; resolve(findings: Finding[]): void; reject(error: unknown): void }[] = [];
  const check: Check = { id, run: (ctx) => new Promise((resolve, reject) => { runs.push({ ctx, resolve, reject }); }) };
  return { check, runs };
}
/** A check that is done at once, with the next of `outcomes` (then the last one again), and counts how often it ran. */
function instant(id: string, ...outcomes: (Finding[] | Error)[]) {
  const ran = { count: 0 };
  const run = async (): Promise<Finding[]> => {
    const outcome = outcomes[Math.min(ran.count++, outcomes.length - 1)]!;
    if (outcome instanceof Error) throw outcome;
    return outcome;
  };
  return { check: { id, run } satisfies Check, ran };
}

describe("chunksOf", () => {
  it("lays an hour out as descriptors, in order and without gaps", () => {
    const chunks = chunksOf(3600, 30);
    expect(chunks).toHaveLength(120);
    expect(chunks[0]).toEqual({ index: 0, startSeconds: 0, endSeconds: 30 });
    for (let k = 1; k < chunks.length; k++) expect(chunks[k]).toMatchObject({ index: k, startSeconds: chunks[k - 1]!.endSeconds });
    expect(chunks.at(-1)!.endSeconds).toBe(3600);
  });
  it("ends the last chunk with the audio, and rounding adds no empty one", () => {
    expect(chunksOf(95, 30).map((c) => c.endSeconds)).toEqual([30, 60, 90, 95]);
    expect(chunksOf(5, 30)).toEqual([{ index: 0, startSeconds: 0, endSeconds: 5 }]);
    expect(2.7 / 0.3).toBeGreaterThan(9);
    expect(chunksOf(2.7, 0.3)).toHaveLength(9);
  });
  it("has none when there is no usable duration, and ignores a chunk length that makes no sense", () => {
    for (const duration of [0, -1, NaN, Infinity]) expect(chunksOf(duration, 30)).toEqual([]);
    for (const size of [0, -5, NaN]) expect(chunksOf(3600, size)).toHaveLength(120);
  });
});

describe("a scan", () => {
  it("starts idle", () => {
    expect(new InspectionRunner({ checks: [] }).snapshot()).toEqual({
      state: "idle", sourceId: null, revision: null, progress: 0, results: {}, failedChecks: [],
      summary: { total: 0, byCategory: {}, partial: false }, stale: false,
    });
  });
  it("runs every check and keeps the findings by check, tagged with source and revision", async () => {
    const clicks = [finding("click", 1), finding("click", 9)];
    const levels = [{ ...finding("level", 4), severity: "high" }];
    const runner = new InspectionRunner({ checks: [instant("clicks", clicks).check, instant("levels", levels).check, instant("hum", []).check] });
    const scan = runner.start(hour);
    expect(runner.snapshot()).toMatchObject({ state: "running", sourceId: "original", revision: "r1", progress: 0, results: {} });
    expect(await scan).toEqual({
      state: "done", sourceId: "original", revision: "r1", progress: 1, results: { clicks, levels, hum: [] }, failedChecks: [],
      summary: { total: 3, byCategory: { click: 2, level: 1 }, partial: false }, stale: false,
    });
    expect(runner.snapshot()).toEqual(await scan);
  });
  it("gives out copies: changing one changes nothing for the next", async () => {
    const runner = new InspectionRunner({ checks: [instant("a", [finding("click", 2), finding("click", 1)]).check] });
    const done = await runner.start(hour);
    done.results.a!.sort((x, y) => x.startSeconds - y.startSeconds).pop();
    done.summary.byCategory.click = 0;
    expect(runner.snapshot()).toMatchObject({ results: { a: [finding("click", 2), finding("click", 1)] }, summary: { total: 2, byCategory: { click: 2 } } });
  });
  it("gives checks chunk descriptors of an hour, not samples", async () => {
    const { check, runs } = manual("a");
    const runner = new InspectionRunner({ checks: [check] });
    void runner.start({ ...hour, chunkSeconds: 10 });
    const { ctx } = runs[0]!;
    expect(ctx).toMatchObject({ sourceId: "original", revision: "r1", durationSeconds: 3600 });
    expect(ctx.chunks).toEqual(chunksOf(3600, 10));
    expect(Object.values(ctx).filter((value) => ArrayBuffer.isView(value) || value instanceof ArrayBuffer)).toEqual([]);
    void runner.start(hour);
    expect(runs[1]!.ctx.chunks.length).toBeLessThan(1000); // without a chunk length
  });
  it("shows results as each check finishes, in the order of the checks", async () => {
    const a = manual("a");
    const b = manual("b");
    const runner = new InspectionRunner({ checks: [a.check, b.check] });
    const scan = runner.start(hour);
    b.runs[0]!.resolve([finding("hum")]);
    await flush();
    expect(runner.snapshot()).toMatchObject({ state: "running", progress: 0.5, results: { b: [finding("hum")] }, summary: { total: 1, partial: false } });
    a.runs[0]!.resolve([finding("click")]);
    expect(Object.keys((await scan).results)).toEqual(["a", "b"]);
  });
  it("keeps at most so many findings per check", async () => {
    const many = Array.from({ length: 5000 }, (_, i) => finding("click", i));
    const byDefault = await new InspectionRunner({ checks: [instant("a", many).check] }).start(hour);
    expect(byDefault.results.a).toEqual(many.slice(0, MAX_FINDINGS_PER_CHECK));
    expect(MAX_FINDINGS_PER_CHECK).toBeLessThanOrEqual(1000);
    const runner = new InspectionRunner({ checks: [instant("a", many).check, instant("b", many.slice(0, 2)).check], maxFindingsPerCheck: 3 });
    expect((await runner.start(hour)).summary).toMatchObject({ total: 5, byCategory: { click: 5 } });
  });
});

describe("progress", () => {
  it("covers all checks, stays between 0 and 1 and never goes back", () => {
    const a = manual("a");
    const b = manual("b");
    const runner = new InspectionRunner({ checks: [a.check, b.check] });
    void runner.start(hour);
    const after = (check: typeof a, fraction: number) => { check.runs[0]!.ctx.reportProgress(fraction); return runner.snapshot().progress; };
    expect(after(a, 0.5)).toBe(0.25);
    expect(after(b, 0.2)).toBeCloseTo(0.35);
    expect(after(a, 0.1)).toBeCloseTo(0.35);
    expect(after(a, NaN)).toBeCloseTo(0.35);
    expect(after(a, -3)).toBeCloseTo(0.35);
    expect(after(a, 7)).toBeCloseTo(0.6);
    expect(after(b, 1)).toBe(1);
  });
  it("tells listeners once per percent, however often a check reports", () => {
    const { check, runs } = manual("a");
    const runner = new InspectionRunner({ checks: [check] });
    void runner.start(hour);
    let calls = 0;
    const unsubscribe = runner.subscribe(() => { calls++; });
    for (let i = 1; i <= 100_000; i++) runs[0]!.ctx.reportProgress(i / 100_000);
    expect(calls).toBe(100);
    unsubscribe();
    runner.cancel();
    expect(calls).toBe(100);
  });
});

describe("late results", () => {
  it("are dropped after a cancel, which answers at once", async () => {
    const { check, runs } = manual("a");
    const runner = new InspectionRunner({ checks: [check] });
    const scan = runner.start(hour);
    const { ctx, resolve } = runs[0]!;
    ctx.reportProgress(0.4);
    expect(ctx.isCancelled()).toBe(false);
    runner.cancel();
    expect(ctx.isCancelled()).toBe(true);
    const canceled = await scan; // the check has not returned
    expect(canceled).toMatchObject({ state: "cancelled", progress: 0.4, results: {}, failedChecks: [] });
    ctx.reportProgress(0.9);
    resolve([finding("click")]);
    await flush();
    expect(runner.snapshot()).toEqual(canceled);
  });
  it("are dropped when another source is scanned, whichever finishes first", async () => {
    const { check, runs } = manual("a");
    const runner = new InspectionRunner({ checks: [check] });
    const original = runner.start(hour);
    const enhanced = runner.start({ ...hour, sourceId: "enhanced" });
    expect(await original).toMatchObject({ state: "cancelled", sourceId: "original", results: {} });
    expect(runs.map((run) => run.ctx.isCancelled())).toEqual([true, false]);
    runs[0]!.ctx.reportProgress(0.8);
    runs[0]!.resolve([finding("original's")]);
    await flush();
    expect(runner.snapshot()).toMatchObject({ state: "running", sourceId: "enhanced", progress: 0, results: {} });
    runs[1]!.resolve([finding("enhanced's")]);
    expect(await enhanced).toMatchObject({ state: "done", sourceId: "enhanced", results: { a: [finding("enhanced's")] } });

    // And the other way round: the old source's result arrives when the new one is long done.
    void runner.start(hour);
    const again = runner.start({ ...hour, sourceId: "enhanced" });
    runs[3]!.resolve([]);
    const done = await again;
    runs[2]!.resolve([finding("original's")]);
    await flush();
    expect(runner.snapshot()).toEqual(done);
  });
  it("are dropped when they are failures too", async () => {
    const { check, runs } = manual("a");
    const runner = new InspectionRunner({ checks: [check] });
    void runner.start(hour);
    const second = runner.start({ ...hour, revision: "r2" });
    runs[0]!.reject(new Error("aborted"));
    await flush();
    runs[1]!.resolve([]);
    expect(await second).toMatchObject({ state: "done", revision: "r2", failedChecks: [] });
  });
  it("starting again clears the results of the scan before", async () => {
    const { check, runs } = manual("a");
    const runner = new InspectionRunner({ checks: [check] });
    const first = runner.start(hour);
    runs[0]!.resolve([finding("click")]);
    await first;
    void runner.start({ ...hour, sourceId: "enhanced" });
    expect(runner.snapshot()).toMatchObject({ state: "running", results: {}, summary: { total: 0 } });
  });
});

describe("cancel", () => {
  it("keeps what is in, and retry() finishes the rest", async () => {
    const fast = instant("fast", [finding("click")]);
    const slow = manual("slow");
    const runner = new InspectionRunner({ checks: [fast.check, slow.check] });
    void runner.start(hour);
    await flush();
    runner.cancel();
    expect(runner.snapshot()).toMatchObject({ state: "cancelled", results: { fast: [finding("click")] }, failedChecks: [], summary: { total: 1, partial: true } });
    const rest = runner.retry();
    slow.runs[1]!.resolve([]);
    expect(await rest).toMatchObject({ state: "done", results: { fast: [finding("click")], slow: [] }, summary: { partial: false } });
    expect(fast.ran.count).toBe(1);
  });
  it("does nothing when no scan is running", async () => {
    const runner = new InspectionRunner({ checks: [instant("a", [finding("click")]).check] });
    runner.cancel();
    expect(runner.snapshot().state).toBe("idle");
    const done = await runner.start(hour);
    runner.cancel();
    expect(runner.snapshot()).toEqual(done);
  });
});

describe("failing checks", () => {
  const broken = new Error("no audio");
  it("leave the other results, and retry() runs only them again", async () => {
    const good = instant("good", [finding("click")]);
    const bad = instant("bad", broken, [finding("hum")]);
    const runner = new InspectionRunner({ checks: [good.check, bad.check] });
    const partial = await runner.start(hour);
    expect(partial).toMatchObject({ state: "done", progress: 1, failedChecks: ["bad"], summary: { total: 1, byCategory: { click: 1 }, partial: true } });
    expect(partial.results).toEqual({ good: [finding("click")] }); // absent, not empty: it did not find nothing
    expect(runner.failureOf("bad")).toBe(broken);

    const retried = runner.retry();
    expect(runner.snapshot()).toMatchObject({ state: "running", results: { good: [finding("click")] }, failedChecks: [] });
    expect(await retried).toMatchObject({ state: "done", failedChecks: [], summary: { total: 2, byCategory: { click: 1, hum: 1 }, partial: false } });
    expect([good.ran.count, bad.ran.count]).toEqual([1, 2]);
    expect(runner.failureOf("bad")).toBeUndefined();
  });
  it("may throw before returning a promise, and may fail again", async () => {
    let calls = 0;
    const bad: Check = { id: "bad", run: () => { calls++; throw broken; } };
    const runner = new InspectionRunner({ checks: [bad, instant("good", []).check] });
    expect(await runner.start(hour)).toMatchObject({ state: "done", failedChecks: ["bad"], results: { good: [] } });
    expect(await runner.retry()).toMatchObject({ state: "done", failedChecks: ["bad"], summary: { partial: true } });
    expect(calls).toBe(2);
  });
  it("are an error when no check succeeds", async () => {
    const runner = new InspectionRunner({ checks: [instant("a", broken, []).check, instant("b", broken).check] });
    expect(await runner.start(hour)).toMatchObject({ state: "error", failedChecks: ["a", "b"], results: {}, summary: { partial: true } });
    expect(await runner.retry()).toMatchObject({ state: "done", failedChecks: ["b"] });
  });
  it("leave retry() nothing to do when there are none", async () => {
    const good = instant("good", []);
    const runner = new InspectionRunner({ checks: [good.check] });
    expect((await runner.retry()).state).toBe("idle");
    const done = await runner.start(hour);
    expect(await runner.retry()).toEqual(done);
    expect(good.ran.count).toBe(1);
  });
  it("do not restart a scan under way: retry() waits for it", async () => {
    const { check, runs } = manual("a");
    const runner = new InspectionRunner({ checks: [check] });
    const scan = runner.start(hour);
    const retried = runner.retry();
    expect(runs).toHaveLength(1);
    runs[0]!.resolve([]);
    expect(await retried).toEqual(await scan);
  });
});

describe("invalidate", () => {
  it("clears the results and marks them stale when the revision moved on", async () => {
    const good = instant("good", [finding("click")]);
    const runner = new InspectionRunner({ checks: [good.check, instant("bad", new Error("x")).check] });
    const done = await runner.start(hour);
    runner.invalidate("r1");
    expect(runner.snapshot()).toEqual(done);
    runner.invalidate("r2");
    expect(runner.snapshot()).toEqual({
      state: "idle", sourceId: "original", revision: "r2", progress: 0, results: {}, failedChecks: [],
      summary: { total: 0, byCategory: {}, partial: false }, stale: true,
    });
    // The checks that succeeded did so on audio that is gone, so there is no part of the scan left to retry.
    expect(await runner.retry()).toMatchObject({ stale: true, results: {} });
    expect(good.ran.count).toBe(1);
    expect(await runner.start({ ...hour, revision: "r2" })).toMatchObject({ state: "done", revision: "r2", stale: false, summary: { total: 1 } });
  });
  it("needs no revision, and stays stale if the old one comes back", async () => {
    const runner = new InspectionRunner({ checks: [instant("a", [finding("click")]).check] });
    await runner.start(hour);
    runner.invalidate();
    expect(runner.snapshot()).toMatchObject({ state: "idle", stale: true, results: {} });
    runner.invalidate("r1");
    expect(runner.snapshot()).toMatchObject({ state: "idle", stale: true, results: {} });
  });
  it("ends a scan under way, whose results are late", async () => {
    const { check, runs } = manual("a");
    const runner = new InspectionRunner({ checks: [check] });
    const scan = runner.start({ ...hour, revision: 1 });
    runner.invalidate(2);
    expect(runs[0]!.ctx.isCancelled()).toBe(true);
    expect(await scan).toMatchObject({ stale: true, results: {} });
    runs[0]!.resolve([finding("click")]);
    await flush();
    expect(runner.snapshot()).toMatchObject({ state: "idle", revision: 2, stale: true, results: {}, summary: { total: 0 } });
  });
  it("does nothing before the first scan", () => {
    const runner = new InspectionRunner({ checks: [] });
    runner.invalidate("r2");
    expect(runner.snapshot()).toMatchObject({ state: "idle", revision: null, stale: false });
  });
});
