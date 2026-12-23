import { describe, expect, it } from 'vitest';
import { InspectionRunner, type Finding, type InspectionCheck } from './runner';

const f = (category: string, s = 0): Finding => ({ category, startSeconds: s, endSeconds: s + 1 });
const ok = (id: string, cat = id, n = 1): InspectionCheck => ({
  id,
  run: async () => Array.from({ length: n }, (_, i) => f(cat, i)),
});
const deferred = () => {
  let resolve!: (v: Finding[]) => void;
  const promise = new Promise<Finding[]>((r) => (resolve = r));
  return { promise, resolve };
};
const p = { sourceId: 'a', revision: 1, durationSeconds: 100 };

describe('InspectionRunner', () => {
  it('runs checks and summarizes', async () => {
    const r = new InspectionRunner({ checks: [ok('x', 'clip', 2), ok('y', 'noise')] });
    const s = await r.start(p);
    expect(s.state).toBe('done');
    expect(s.progress).toBe(1);
    expect(s.summary).toEqual({ total: 3, byCategory: { clip: 2, noise: 1 }, partial: false });
    expect(s.sourceId).toBe('a');
    expect(s.revision).toBe(1);
  });

  it('passes chunk descriptors only, bounded for an hour track', async () => {
    let seen: any;
    const r = new InspectionRunner({ checks: [{ id: 'x', run: async (c) => ((seen = c), []) }] });
    await r.start({ sourceId: 'a', revision: 1, durationSeconds: 3600, chunkSeconds: 30 });
    expect(seen.chunks).toHaveLength(120);
    expect(seen.chunks[119].endSeconds).toBe(3600);
  });

  it('caps findings per check', async () => {
    const r = new InspectionRunner({ checks: [ok('x', 'c', 50)], maxFindingsPerCheck: 5 });
    expect((await r.start(p)).results.x).toHaveLength(5);
    const d = new InspectionRunner({ checks: [ok('x', 'c', 5000)] });
    expect((await d.start(p)).results.x).toHaveLength(1000);
  });

  it('keeps partial results and retries only failed checks', async () => {
    let calls = { good: 0, bad: 0 };
    let fail = true;
    const r = new InspectionRunner({
      checks: [
        { id: 'good', run: async () => (calls.good++, [f('g')]) },
        { id: 'bad', run: async () => { calls.bad++; if (fail) throw new Error('x'); return [f('b')]; } },
      ],
    });
    const s = await r.start(p);
    expect(s.failedChecks).toEqual(['bad']);
    expect(s.summary.partial).toBe(true);
    expect(s.results.good).toHaveLength(1);
    fail = false;
    const s2 = await r.retry();
    expect(calls).toEqual({ good: 1, bad: 2 });
    expect(s2.summary).toEqual({ total: 2, byCategory: { g: 1, b: 1 }, partial: false });
    expect(s2.state).toBe('done');
  });

  it('reports error when all checks fail', async () => {
    const r = new InspectionRunner({ checks: [{ id: 'x', run: async () => { throw new Error(); } }] });
    expect((await r.start(p)).state).toBe('error');
  });

  it('discards late results after cancel', async () => {
    const d = deferred();
    let cancelled: boolean | undefined;
    const r = new InspectionRunner({ checks: [{ id: 'x', run: async (c) => { const v = await d.promise; cancelled = c.isCancelled(); return v; } }] });
    const run = r.start(p);
    r.cancel();
    d.resolve([f('late')]);
    await run;
    expect(cancelled).toBe(true);
    const s = r.snapshot();
    expect(s.state).toBe('cancelled');
    expect(s.summary.total).toBe(0);
  });

  it('discards superseded run on source switch', async () => {
    const d = deferred();
    const r = new InspectionRunner({
      checks: [{ id: 'x', run: async (c) => (c.sourceId === 'a' ? d.promise : [f('new')]) }],
    });
    const first = r.start(p);
    const s2 = await r.start({ ...p, sourceId: 'b' });
    d.resolve([f('old'), f('old')]);
    await first;
    const s = r.snapshot();
    expect(s2.sourceId).toBe('b');
    expect(s.sourceId).toBe('b');
    expect(s.summary.byCategory).toEqual({ new: 1 });
    expect(s.state).toBe('done');
  });

  it('invalidate marks stale, clears results, drops late results', async () => {
    const r = new InspectionRunner({ checks: [ok('x')] });
    await r.start(p);
    r.invalidate(2);
    let s = r.snapshot();
    expect(s.stale).toBe(true);
    expect(s.revision).toBe(2);
    expect(s.summary.total).toBe(0);

    const d = deferred();
    const r2 = new InspectionRunner({ checks: [{ id: 'x', run: () => d.promise }] });
    const run = r2.start(p);
    r2.invalidate(2);
    d.resolve([f('late')]);
    await run;
    expect(r2.snapshot().summary.total).toBe(0);
    expect(r2.snapshot().stale).toBe(true);

    s = await r.retry();
    expect(s.stale).toBe(false);
    expect(s.revision).toBe(2);
    expect(s.summary.total).toBe(1);
  });

  it('tracks progress', async () => {
    const d = deferred();
    const r = new InspectionRunner({ checks: [{ id: 'x', run: async (c) => { c.reportProgress(0.5); return d.promise; } }, ok('y')] });
    const run = r.start(p);
    await Promise.resolve();
    await Promise.resolve();
    expect(r.snapshot().progress).toBeCloseTo(0.75);
    d.resolve([]);
    await run;
    expect(r.snapshot().progress).toBe(1);
  });
});
