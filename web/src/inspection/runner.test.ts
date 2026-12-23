import { describe, expect, it } from 'vitest';
import { InspectionRunner, type Finding } from './runner';

const f = (category = 'clip', s = 0): Finding => ({ category, startSeconds: s, endSeconds: s + 1 });
const deferred = <T>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};
const base = { sourceId: 'a', revision: 1, durationSeconds: 3600 };

describe('InspectionRunner', () => {
  it('runs checks, summarizes, and passes only chunk descriptors', async () => {
    let seen: any;
    const r = new InspectionRunner({
      checks: [{ id: 'x', run: async (ctx) => { seen = ctx; ctx.reportProgress(0.5); return [f('clip'), f('noise')]; } }],
    });
    const s = await r.start({ ...base, chunkSeconds: 60 });
    expect(seen.chunks).toHaveLength(60);
    expect(Object.keys(seen.chunks[0]).sort()).toEqual(['endSeconds', 'index', 'startSeconds']);
    expect(s.state).toBe('done');
    expect(s.progress).toBe(1);
    expect(s.summary).toEqual({ total: 2, byCategory: { clip: 1, noise: 1 }, partial: false });
    expect(s.revision).toBe(1);
  });

  it('caps findings per check', async () => {
    const r = new InspectionRunner({ checks: [{ id: 'x', run: async () => Array.from({ length: 5000 }, () => f()) }] });
    expect((await r.start(base)).results.x).toHaveLength(1000);
    const r2 = new InspectionRunner({ maxFindingsPerCheck: 3, checks: [{ id: 'x', run: async () => Array.from({ length: 10 }, () => f()) }] });
    expect((await r2.start(base)).results.x).toHaveLength(3);
  });

  it('marks partial on one failure and retry reruns only failed checks', async () => {
    let okRuns = 0;
    let badRuns = 0;
    const r = new InspectionRunner({
      checks: [
        { id: 'ok', run: async () => { okRuns++; return [f()]; } },
        { id: 'bad', run: async () => { if (++badRuns === 1) throw new Error('x'); return [f('noise')]; } },
      ],
    });
    const s = await r.start(base);
    expect(s.failedChecks).toEqual(['bad']);
    expect(s.summary.partial).toBe(true);
    expect(s.results.ok).toHaveLength(1);
    const s2 = await r.retry();
    expect(okRuns).toBe(1);
    expect(s2.failedChecks).toEqual([]);
    expect(s2.summary).toMatchObject({ total: 2, partial: false });
  });

  it('reports error when every check fails', async () => {
    const r = new InspectionRunner({ checks: [{ id: 'a', run: async () => { throw new Error('x'); } }] });
    const s = await r.start(base);
    expect(s.state).toBe('error');
    expect(s.summary.partial).toBe(false);
  });

  it('cancel discards late results', async () => {
    const d = deferred<Finding[]>();
    let cancelledSeen = false;
    const r = new InspectionRunner({ checks: [{ id: 'x', run: (ctx) => d.promise.then((v) => { cancelledSeen = ctx.isCancelled(); return v; }) }] });
    const p = r.start(base);
    r.cancel();
    expect((await p).state).toBe('cancelled');
    d.resolve([f()]);
    await new Promise((res) => setTimeout(res, 0));
    expect(cancelledSeen).toBe(true);
    expect(r.snapshot().results).toEqual({});
    expect(r.snapshot().state).toBe('cancelled');
  });

  it('discards late results from a previous source after switching', async () => {
    const first = deferred<Finding[]>();
    let call = 0;
    const r = new InspectionRunner({ checks: [{ id: 'x', run: () => (++call === 1 ? first.promise : Promise.resolve([f('noise')])) }] });
    const p1 = r.start({ ...base, sourceId: 'a' });
    const s2 = await r.start({ ...base, sourceId: 'b' });
    first.resolve([f('clip'), f('clip')]);
    await p1;
    const s = r.snapshot();
    expect(s2.sourceId).toBe('b');
    expect(s.sourceId).toBe('b');
    expect(s.results.x).toHaveLength(1);
    expect(s.summary.byCategory).toEqual({ noise: 1 });
  });

  it('invalidate clears results, marks stale, and drops in-flight results', async () => {
    const d = deferred<Finding[]>();
    const r = new InspectionRunner({ checks: [{ id: 'x', run: () => d.promise }] });
    const p = r.start(base);
    r.invalidate(2);
    d.resolve([f()]);
    const s = await p;
    expect(s.stale).toBe(true);
    expect(s.revision).toBe(2);
    expect(s.results).toEqual({});

    const r2 = new InspectionRunner({ checks: [{ id: 'x', run: async () => [f()] }] });
    await r2.start(base);
    r2.invalidate(5);
    expect(r2.snapshot()).toMatchObject({ stale: true, revision: 5, results: {}, summary: { total: 0 } });
    expect((await r2.start({ ...base, revision: 5 })).stale).toBe(false);
  });
});
