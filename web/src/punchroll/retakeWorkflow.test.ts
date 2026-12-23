import { describe, expect, it } from 'vitest';
import { RetakeWorkflow } from './retakeWorkflow';

const words = [
  { text: 'a', start: 0, end: 1 },
  { text: 'b', start: 2, end: 3 },
  { text: 'c', start: 6, end: 7 },
];

describe('RetakeWorkflow', () => {
  it('runs the full journey including reload and revert', () => {
    const f = new RetakeWorkflow(10, words);
    expect(f.select(2, 5).ok).toBe(true);
    expect(f.addTake({ id: 't1', durationSeconds: 4, words: [{ text: 'x', start: 0, end: 1 }] }).ok).toBe(true);
    expect(f.addTake({ id: 't2', durationSeconds: 2 }).ok).toBe(true);
    expect(f.trimTake('t1', 1, 4).ok).toBe(true);
    expect(f.compare('t1')).toEqual({ originalDurationSeconds: 3, takeDurationSeconds: 3, deltaSeconds: 0 });
    expect(f.exportPlan('wav').durationSeconds).toBe(10);
    f.commit('t2');
    expect(f.snapshot().outputDurationSeconds).toBe(9);
    f.commit('t1');
    const g = RetakeWorkflow.restore(f.serialize());
    expect(g.snapshot()).toEqual(f.snapshot());
    f.trimTake('t1', 0, 4);
    f.commit('t1');
    const s = f.snapshot();
    expect(s.outputDurationSeconds).toBe(11);
    expect(s.captionWords.map((w) => [w.text, w.start, w.end])).toEqual([
      ['a', 0, 1], ['x', 2, 3], ['c', 7, 8],
    ]);
    expect(f.revert().ok).toBe(true);
    expect(f.snapshot().captionWords).toEqual(words);
    expect(f.snapshot().outputDurationSeconds).toBe(10);
  });

  it('rejects invalid input without throwing', () => {
    const f = new RetakeWorkflow(10, words);
    expect(f.addTake({ id: 't', durationSeconds: 1 })).toMatchObject({ ok: false });
    expect(f.select(5, 5).ok).toBe(false);
    expect(f.select(0, 11).ok).toBe(false);
    f.select(1, 2);
    expect(f.addTake({ id: 't', durationSeconds: 0 }).ok).toBe(false);
    f.addTake({ id: 't', durationSeconds: 1 });
    expect(f.addTake({ id: 't', durationSeconds: 1 }).ok).toBe(false);
    expect(f.trimTake('t', 0, 2).ok).toBe(false);
    expect(f.trimTake('nope', 0, 1).ok).toBe(false);
    expect(f.commit('nope').ok).toBe(false);
    expect(f.revert().ok).toBe(false);
    expect(f.compare('nope')).toBeNull();
  });

  it('keeps takes on permission denial and clears on next take', () => {
    const f = new RetakeWorkflow(10, words);
    f.select(1, 2);
    f.addTake({ id: 't', durationSeconds: 1 });
    f.commit('t');
    f.permissionDenied('no mic');
    let s = f.snapshot();
    expect(s.problem).toEqual({ kind: 'permission-denied', message: 'no mic' });
    expect(s.takes).toHaveLength(1);
    expect(s.committedTakeId).toBe('t');
    f.addTake({ id: 'u', durationSeconds: 1 });
    expect(f.snapshot().problem).toBeNull();
  });

  it('returns snapshot copies', () => {
    const f = new RetakeWorkflow(10, words);
    f.snapshot().captionWords[0]!.start = 99;
    expect(f.snapshot().captionWords[0]!.start).toBe(0);
  });
});
