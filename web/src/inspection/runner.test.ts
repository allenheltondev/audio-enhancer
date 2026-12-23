import { describe, expect, it } from 'vitest';
import { InspectionRunner, type CheckContext, type Finding } from './runner';

const f = (category: string, s = 0): Finding => ({ category, startSeconds: s, endSeconds: s + 1 });
const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};
const base = { sourceId: 'a', revision: 1, durationSeconds: 60 };

describe('InspectionRunner', () => {
  it('runs checks and summarizes', async () => {
    const r = new InspectionRunner({
      checks: [
        { id: 'x', run: async () => [f('clip'), f('clip')] },
        { id: 'y', run: async () => [f('noise')] },
      ],
    });
    const s = await r.start(base);
    expect(s.state).toBe('done');
    expect(s.progress).toBe(1);
    expect(s.summary).toEqual({ total: 3, byCategory: { clip: 2, noise: 1 }, partial: false });
  });

  it('passes chunk descriptors only for an hour-long track', async () => {
    let ctx!: CheckContext;
    const r = new InspectionRunner({ checks: [{ id: 'x', run: async (c) => ((ctx = c), []) }] });
    await r.start({ ...base, durationSeconds: 3600, chunkSeconds: 30 });
    expect(ctx.chunks).toHaveLength(120);
    expect(ctx.chunks[119]).toEqual({ index: 119, startSeconds: 3570, endSeconds: 3600 });
  });

  it('caps findings per check', async () => {
    const many = Array.from({ length: 5000 }, (_, i) => f('c', i));
    const r = new InspectionRunner({ checks: [{ id: 'x', run: async () => many }] });
    expect((await r.start(base)).results.x).toHaveLength(1000);
    const r2 = new InspectionRunner({ checks: [{ id: 'x', run: async () => many }], maxFindingsPerCheck: 5 });
    expect((await r2.start(base)).results.x).toHaveLength(5);
  });

  it('keeps partial results when a check fails and retry reruns only failed', async () => {
    let yCalls = 0;
    let xCalls = 0;
    const r = new InspectionRunner({
      checks: [
        { id: 'x', run: async () => (xCalls++, [f('a')]) },
        { id: 'y', run: async () => { if (yCalls++ === 0) throw new Error('boom'); return [f('b')]; } },
      ],
    });
    const s = await r.start(base);
    expect(s.failedChecks).toEqual(['y']);
    expect(s.summary.partial).toBe(true);
    expect(s.results.x).toHaveLength(1);
    const s2 = await r.retry();
    expect(xCalls).toBe(1);
    expect(yCalls).toBe(2);
    expect(s2.failedChecks).toEqual([]);
    expect(s2.summary).toMatchObject({ total: 2, partial: false });
  });

  it('reports error when all checks fail', async () => {
    const r = new InspectionRunner({ checks: [{ id: 'x', run: async () => { throw new Error('x'); } }] });
    expect((await r.start(base)).state).toBe('error');
  });

  it('cancel discards late results', async () => {
    const d = deferred<Finding[]>();
    let ctx!: CheckContext;
    const r = new InspectionRunner({ checks: [{ id: 'x', run: (c) => ((ctx = c), d.promise) }] });
    const p = r.start(base);
    r.cancel();
    expect(ctx.isCancelled()).toBe(true);
    d.resolve([f('late')]);
    const s = await p;
    expect(s.state).toBe('cancelled');
    expect(s.results).toEqual({});
    expect((await r.retry()).state).toBe('done');
  });

  it('source switch discards late results from the superseded run', async () => {
    const d = deferred<Finding[]>();
    let first = true;
    const r = new InspectionRunner({
      checks: [{ id: 'x', run: () => (first ? ((first = false), d.promise) : Promise.resolve([f('new')])) }],
    });
    const p1 = r.start(base);
    const s2 = await r.start({ ...base, sourceId: 'b' });
    d.resolve([f('old'), f('old')]);
    await p1;
    const s = r.snapshot();
    expect(s2.sourceId).toBe('b');
    expect(s.sourceId).toBe('b');
    expect(s.summary.byCategory).toEqual({ new: 1 });
  });

  it('invalidate marks stale, clears results and drops in-flight results', async () => {
    const d = deferred<Finding[]>();
    const r = new InspectionRunner({ checks: [{ id: 'x', run: () => d.promise }] });
    const p = r.start(base);
    r.invalidate(2);
    d.resolve([f('late')]);
    await p;
    const s = r.snapshot();
    expect(s).toMatchObject({ stale: true, revision: 2, results: {}, state: 'idle' });
    expect(s.summary.total).toBe(0);
  });

  it('retry after invalidate reruns everything on the new revision', async () => {
    let revs: unknown[] = [];
    const r = new InspectionRunner({ checks: [{ id: 'x', run: async (c) => (revs.push(c.revision), [f('a')]) }] });
    await r.start(base);
    r.invalidate(2);
    const s = await r.retry();
    expect(revs).toEqual([1, 2]);
    expect(s).toMatchObject({ stale: false, revision: 2, state: 'done' });
  });

  it('reports progress', async () => {
    const d = deferred<Finding[]>();
    const r = new InspectionRunner({ checks: [{ id: 'x', run: (c) => (c.reportProgress(0.5), d.promise) }] });
    const p = r.start(base);
    expect(r.snapshot().progress).toBe(0.5);
    d.resolve([]);
    await p;
    expect(r.snapshot().progress).toBe(1);
  });
});
