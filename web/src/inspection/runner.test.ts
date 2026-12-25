// The inspection's scans: what they keep, what they drop because it came in too late, how checks that
// fail are told apart from checks that found nothing, and what an hour-long recording costs.
import { describe, expect, it, vi } from "vitest";
import { InspectionRunner, MAX_FINDINGS_PER_CHECK, eachChunk, type Check, type CheckContext, type Finding, type Snapshot } from "./runner";

const finding = (category: string, startSeconds = 0): Finding => ({ category, startSeconds, endSeconds: startSeconds + 1 });
const original = { sourceId: "original", revision: "r1", durationSeconds: 60 };
const enhanced = { ...original, sourceId: "enhanced" };

/** A check whose runs the test settles by hand, in whatever order it likes. */
function manual(id: string) {
  const runs: { ctx: CheckContext; find(...findings: Finding[]): void; fail(): void }[] = [];
  const check: Check = {
    id,
    run: (ctx) => new Promise((resolve, reject) => {
      runs.push({ ctx, find: (...findings) => resolve(findings), fail: () => reject(new Error(`${id} failed`)) });
    }),
  };
  return { check, runs };
}
/** Time for what was just settled to arrive. */
const arrive = () => new Promise((resolve) => setTimeout(resolve));

describe("a scan", () => {
  it("sums up what every check found, tagged with the source and revision", async () => {
    const clipping = vi.fn(async () => [finding("clipping", 3), finding("clipping", 9)]);
    const pace = vi.fn(async () => [finding("pace"), finding("constructor")]);
    const runner = new InspectionRunner({ checks: [{ id: "clipping", run: clipping }, { id: "words", run: pace }, { id: "noise", run: async () => [] }] });
    expect(runner.snapshot()).toEqual({
      state: "idle", sourceId: null, revision: null, progress: 0, results: {}, failedChecks: [],
      summary: { total: 0, byCategory: {}, partial: false }, stale: false,
    });
    const over = runner.start(original);
    expect(runner.snapshot()).toMatchObject({ state: "running", sourceId: "original", revision: "r1", progress: 0 });
    expect(await over).toEqual({
      state: "done", sourceId: "original", revision: "r1", progress: 1,
      results: { clipping: [finding("clipping", 3), finding("clipping", 9)], words: [finding("pace"), finding("constructor")], noise: [] },
      failedChecks: [], summary: { total: 4, byCategory: { clipping: 2, pace: 1, constructor: 1 }, partial: false }, stale: false,
    });
    expect(clipping).toHaveBeenCalledTimes(1);
  });

  it("gives checks the recording as chunk times, the last chunk as long as what is left", async () => {
    const chunksOf = async (durationSeconds: number, chunkSeconds?: number) => {
      const { check, runs } = manual("a");
      void new InspectionRunner({ checks: [check] }).start({ ...original, durationSeconds, chunkSeconds });
      expect(runs[0]!.ctx).toMatchObject({ sourceId: "original", revision: "r1", durationSeconds });
      return runs[0]!.ctx.chunks;
    };
    expect(await chunksOf(95, 30)).toEqual([
      { index: 0, startSeconds: 0, endSeconds: 30 }, { index: 1, startSeconds: 30, endSeconds: 60 },
      { index: 2, startSeconds: 60, endSeconds: 90 }, { index: 3, startSeconds: 90, endSeconds: 95 },
    ]);
    expect(await chunksOf(60, 30)).toHaveLength(2);
    expect(await chunksOf(2.1, 0.3)).toHaveLength(7); // 2.1 / 0.3 is 7.000000000000001
    expect(await chunksOf(4, 30)).toEqual([{ index: 0, startSeconds: 0, endSeconds: 4 }]);
    for (const length of [0, -1, NaN, Infinity]) expect(await chunksOf(60, length)).toEqual(await chunksOf(60));
    for (const duration of [0, -5, NaN, Infinity]) expect(await chunksOf(duration)).toEqual([]);
  });

  it("adds up its checks' progress, which never moves back", async () => {
    const [a, b] = [manual("a"), manual("b")];
    const runner = new InspectionRunner({ checks: [a.check, b.check] });
    const over = runner.start(original);
    const progress = () => runner.snapshot().progress;
    a.runs[0]!.ctx.reportProgress(0.5);
    expect(progress()).toBe(0.25);
    for (const odd of [0.2, -1, NaN]) a.runs[0]!.ctx.reportProgress(odd);
    expect(progress()).toBe(0.25);
    a.runs[0]!.ctx.reportProgress(40);
    expect(progress()).toBe(0.5);
    b.runs[0]!.find();
    await arrive();
    expect(progress()).toBe(1);
    expect(runner.snapshot().state).toBe("running"); // a said it was through, but has not returned
    a.runs[0]!.find();
    expect(await over).toMatchObject({ state: "done", progress: 1 });
  });

  it("tells listeners about every change until they stop listening", async () => {
    const { check, runs } = manual("a");
    const runner = new InspectionRunner({ checks: [check] });
    const heard: [Snapshot["state"], number][] = [];
    const stop = runner.subscribe(({ state, progress }) => heard.push([state, progress]));
    const over = runner.start(original);
    runs[0]!.ctx.reportProgress(0.5);
    runs[0]!.find();
    await over;
    expect(heard).toEqual([["running", 0], ["running", 0.5], ["done", 1]]);
    runner.invalidate();
    expect(heard[3]).toEqual(["idle", 0]);
    stop();
    await arrive();
    void runner.start(original);
    expect(heard).toHaveLength(4);
  });

  it("hands out copies", async () => {
    const runner = new InspectionRunner({ checks: [{ id: "a", run: async () => [finding("clipping")] }] });
    const copy = await runner.start(original);
    copy.results.a![0]!.category = "changed";
    copy.results.a!.push(finding("more"));
    copy.failedChecks.push("a");
    expect(runner.snapshot()).toMatchObject({ results: { a: [finding("clipping")] }, failedChecks: [], summary: { total: 1 } });
  });

  it("is done at once without checks", async () => {
    expect(await new InspectionRunner({ checks: [] }).start(original)).toMatchObject({ state: "done", progress: 1, summary: { total: 0 } });
  });
});

describe("results that come in too late", () => {
  it("are dropped after a cancel, which keeps what was already found", async () => {
    const [fast, slow, broken] = [manual("fast"), manual("slow"), manual("broken")];
    const runner = new InspectionRunner({ checks: [fast.check, slow.check, broken.check] });
    const over = runner.start(original);
    fast.runs[0]!.find(finding("pace"));
    await arrive();
    expect(slow.runs[0]!.ctx.isCancelled()).toBe(false);
    runner.cancel();
    expect(slow.runs[0]!.ctx.isCancelled()).toBe(true);
    const canceled = await over; // without waiting for the checks
    expect(canceled).toMatchObject({ state: "cancelled", results: { fast: [finding("pace")] }, failedChecks: [], summary: { total: 1, partial: true } });

    slow.runs[0]!.ctx.reportProgress(0.9);
    slow.runs[0]!.find(finding("clipping"));
    broken.runs[0]!.fail();
    await arrive();
    expect(runner.snapshot()).toEqual(canceled);
  });

  it("are dropped when another source is scanned meanwhile", async () => {
    const { check, runs } = manual("a");
    const runner = new InspectionRunner({ checks: [check] });
    const first = runner.start(original);
    const second = runner.start(enhanced);
    expect(await first).toMatchObject({ state: "cancelled", sourceId: "original", results: {} });
    expect(runs.map(({ ctx }) => ctx.isCancelled())).toEqual([true, false]);

    runs[0]!.ctx.reportProgress(0.9);
    runs[0]!.find(finding("of the original"));
    await arrive();
    expect(runner.snapshot()).toMatchObject({ state: "running", sourceId: "enhanced", progress: 0, results: {} });

    runs[1]!.find(finding("of the enhanced"));
    expect(await second).toMatchObject({ state: "done", sourceId: "enhanced", results: { a: [finding("of the enhanced")] } });
    expect(runs[1]!.ctx.isCancelled()).toBe(false);
  });

  it("are dropped when they arrive after those of the scan that took over", async () => {
    const { check, runs } = manual("a");
    const runner = new InspectionRunner({ checks: [check] });
    void runner.start(original);
    const second = runner.start({ ...original, revision: "r2" });
    runs[1]!.find(finding("new"));
    const done = await second;
    runs[0]!.fail();
    await arrive();
    expect(runner.snapshot()).toEqual(done);
    expect(done).toMatchObject({ revision: "r2", failedChecks: [], results: { a: [finding("new")] } });
  });

  it("are dropped when the source changed while it was scanned", async () => {
    const [a, b] = [manual("a"), manual("b")];
    const runner = new InspectionRunner({ checks: [a.check, b.check] });
    const over = runner.start(original);
    a.runs[0]!.find(finding("pace"));
    await arrive();
    runner.invalidate("r2");
    expect(b.runs[0]!.ctx.isCancelled()).toBe(true);
    expect(await over).toMatchObject({ state: "idle", stale: true, results: {} });
    b.runs[0]!.find(finding("clipping"));
    await arrive();
    expect(runner.snapshot()).toMatchObject({ state: "idle", stale: true, progress: 0, results: {}, summary: { total: 0 } });
  });
});

describe("a check that fails", () => {
  it("leaves what the others found, marked as partial", async () => {
    const runner = new InspectionRunner({ checks: [
      { id: "rejects", run: async () => { throw new Error("no audio"); } },
      { id: "works", run: async () => [finding("pace")] },
      { id: "throws", run: () => { throw new Error("right away"); } },
      { id: "returns nothing", run: async () => undefined as unknown as Finding[] },
    ] });
    expect(await runner.start(original)).toMatchObject({
      state: "done", progress: 1, results: { works: [finding("pace")] }, failedChecks: ["rejects", "throws", "returns nothing"],
      summary: { total: 1, byCategory: { pace: 1 }, partial: true },
    });
    expect(Object.keys(runner.snapshot().results)).toEqual(["works"]);
  });

  it("is the only one a retry runs, on what was scanned", async () => {
    const [a, b] = [manual("a"), manual("b")];
    const runner = new InspectionRunner({ checks: [a.check, b.check] });
    const over = runner.start({ ...original, chunkSeconds: 20 });
    a.runs[0]!.find(finding("pace"));
    b.runs[0]!.fail();
    await over;

    const retried = runner.retry();
    expect(runner.snapshot()).toMatchObject({ state: "running", progress: 0.5, results: { a: [finding("pace")] }, summary: { partial: true } });
    expect(runner.retry()).toBe(retried); // a second click does not run it twice
    expect([a.runs.length, b.runs.length]).toEqual([1, 2]);
    expect(b.runs[1]!.ctx).toMatchObject({ sourceId: "original", revision: "r1", chunks: b.runs[0]!.ctx.chunks });
    b.runs[1]!.find(finding("clipping"));
    expect(await retried).toMatchObject({
      state: "done", progress: 1, results: { a: [finding("pace")], b: [finding("clipping")] }, failedChecks: [], summary: { total: 2, partial: false },
    });
    expect(await runner.retry()).toEqual(runner.snapshot()); // nothing left to retry
    expect([a.runs.length, b.runs.length]).toEqual([1, 2]);
  });

  it("is still failed when its retry is canceled, and can be retried again", async () => {
    const [a, b] = [manual("a"), manual("b")];
    const runner = new InspectionRunner({ checks: [a.check, b.check] });
    const over = runner.start(original);
    a.runs[0]!.find(finding("pace"));
    b.runs[0]!.fail();
    await over;
    void runner.retry();
    runner.cancel();
    b.runs[1]!.find(finding("late"));
    await arrive();
    expect(runner.snapshot()).toMatchObject({ state: "cancelled", results: { a: [finding("pace")] }, failedChecks: ["b"], summary: { partial: true } });
    const again = runner.retry();
    b.runs[2]!.find();
    expect(await again).toMatchObject({ state: "done", failedChecks: [], results: { a: [finding("pace")], b: [] } });
    expect(a.runs).toHaveLength(1);
  });

  it("runs again with the checks a cancel stopped, not with the ones that had finished", async () => {
    const [a, b, c] = [manual("a"), manual("b"), manual("c")];
    const runner = new InspectionRunner({ checks: [a.check, b.check, c.check] });
    void runner.start(original);
    a.runs[0]!.find(finding("pace"));
    b.runs[0]!.fail();
    await arrive();
    runner.cancel();
    expect(runner.snapshot().failedChecks).toEqual(["b"]); // c was stopped, which is not failing
    const rest = runner.retry();
    b.runs[1]!.find();
    c.runs[1]!.find(finding("clipping"));
    expect(await rest).toMatchObject({
      state: "done", failedChecks: [], results: { a: [finding("pace")], b: [], c: [finding("clipping")] }, summary: { total: 2, partial: false },
    });
    expect(a.runs).toHaveLength(1);
  });

  it("makes the scan an error only when nothing worked", async () => {
    const [a, b] = [manual("a"), manual("b")];
    const runner = new InspectionRunner({ checks: [a.check, b.check] });
    const over = runner.start(original);
    a.runs[0]!.fail();
    b.runs[0]!.fail();
    expect(await over).toMatchObject({ state: "error", results: {}, failedChecks: ["a", "b"], summary: { total: 0, partial: true } });
    const again = runner.retry();
    a.runs[1]!.find();
    b.runs[1]!.fail();
    expect(await again).toMatchObject({ state: "done", results: { a: [] }, failedChecks: ["b"], summary: { partial: true } });
  });

  it("is not to be retried once the source changed", async () => {
    const { check, runs } = manual("a");
    const runner = new InspectionRunner({ checks: [check] });
    expect(await runner.retry()).toMatchObject({ state: "idle" }); // nor before anything was scanned
    const over = runner.start(original);
    runs[0]!.fail();
    await over;
    runner.invalidate("r2");
    expect(await runner.retry()).toMatchObject({ state: "idle", stale: true, failedChecks: [], summary: { partial: false } });
    expect(runs).toHaveLength(1);
  });
});

describe("a change to the source", () => {
  it("drops the results until the next scan", async () => {
    const runner = new InspectionRunner({ checks: [{ id: "a", run: async () => [finding("pace")] }] });
    runner.invalidate("r0"); // nothing was scanned, so nothing is out of date
    expect(runner.snapshot().stale).toBe(false);
    await runner.start(original);
    runner.invalidate("r2");
    expect(runner.snapshot()).toEqual({
      state: "idle", sourceId: "original", revision: "r2", progress: 0, results: {}, failedChecks: [],
      summary: { total: 0, byCategory: {}, partial: false }, stale: true,
    });
    expect(await runner.start({ ...original, revision: "r2" })).toMatchObject({ state: "done", revision: "r2", stale: false, summary: { total: 1 } });
    runner.invalidate();
    expect(runner.snapshot()).toMatchObject({ revision: "r2", stale: true, results: {} });
  });
});

describe("an hour-long recording", () => {
  const hour = { ...original, durationSeconds: 3600 };

  it("is a few hundred chunk times to a check", () => {
    const { check, runs } = manual("a");
    void new InspectionRunner({ checks: [check] }).start(hour);
    const { chunks } = runs[0]!.ctx;
    expect(chunks).toHaveLength(360);
    expect(chunks[359]).toEqual({ index: 359, startSeconds: 3590, endSeconds: 3600 });
    chunks.forEach((chunk, i) => expect(chunk.startSeconds).toBe(i ? chunks[i - 1]!.endSeconds : 0));
  });

  it("keeps a limited number of findings per check", async () => {
    const many = Array.from({ length: 5000 }, (_, i) => finding("clipping", i));
    const checks = [{ id: "a", run: async () => many }, { id: "b", run: async () => many.slice(0, 2) }];
    expect(MAX_FINDINGS_PER_CHECK).toBeLessThanOrEqual(1000);
    expect((await new InspectionRunner({ checks }).start(hour)).summary.total).toBe(MAX_FINDINGS_PER_CHECK + 2);
    const { results, summary } = await new InspectionRunner({ checks, maxFindingsPerCheck: 3 }).start(hour);
    expect(results.a).toEqual(many.slice(0, 3));
    expect(summary).toEqual({ total: 5, byCategory: { clipping: 5 }, partial: false });
    expect(many).toHaveLength(5000);
  });

  it("tells listeners about its progress a hundred times or so, however often checks report it", async () => {
    const checks = ["a", "b", "c"].map((id) => ({ id, run: async (ctx: CheckContext) => {
      for (let i = 1; i <= 20_000; i++) ctx.reportProgress(i / 20_000);
      return [];
    } }));
    const runner = new InspectionRunner({ checks });
    const listener = vi.fn();
    runner.subscribe(listener);
    await runner.start(hour);
    expect(listener.mock.calls.length).toBeGreaterThan(50);
    expect(listener.mock.calls.length).toBeLessThan(110);
  });

  it("is read chunk by chunk with turns for the page in between, so a cancel gets through and stops it", async () => {
    const looked: number[] = [];
    let reading!: Promise<void>;
    const runner = new InspectionRunner({ checks: [{ id: "a", run: async (ctx) => {
      reading = eachChunk(ctx, ({ index }) => {
        looked.push(index);
        if (index === 2) setTimeout(() => runner.cancel()); // a click, while the scan is busy
        for (const until = performance.now() + 1; performance.now() < until;); // the work
      });
      await reading;
      return [];
    } }] });
    const over = runner.start(hour);
    expect(looked).toEqual([]); // not even the first chunk holds up the click that started it
    expect(await over).toMatchObject({ state: "cancelled" });
    await reading;
    expect(looked.slice(0, 3)).toEqual([0, 1, 2]);
    expect(looked.length).toBeLessThan(100);
  });

  it("goes through every chunk when nothing stops it, reporting how far it is", async () => {
    const seen: number[] = [];
    const runner = new InspectionRunner({ checks: [{ id: "a", run: async (ctx) => {
      await eachChunk(ctx, async ({ index }) => { seen.push(index); expect(runner.snapshot().progress).toBeCloseTo(index / 360); });
      return [];
    } }] });
    expect(await runner.start(hour)).toMatchObject({ state: "done", failedChecks: [] });
    expect(seen).toEqual(Array.from({ length: 360 }, (_, i) => i));
  });
});
