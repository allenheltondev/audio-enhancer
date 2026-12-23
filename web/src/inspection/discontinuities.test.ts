import { describe, expect, it } from 'vitest';
import { detectDiscontinuities, type EditJoin } from './discontinuities';

const sr = 1000;
const join: EditJoin = { id: 'j1', atSeconds: 0.5, sourceBeforeSeconds: 3, sourceAfterSeconds: 9 };

describe('detectDiscontinuities', () => {
  it('flags a hard splice once per affected channel', () => {
    const a = new Float32Array(1000).fill(0.5, 0, 500).fill(-0.5, 500);
    const b = new Float32Array(1000);
    const r = detectDiscontinuities([a, b], sr, [join]);
    expect(r.status).toBe('ok');
    expect(r.findings).toHaveLength(1);
    const f = r.findings[0]!;
    expect(f.channel).toBe(0);
    expect(f.sourceInterval).toEqual({ startSeconds: 3, endSeconds: 9 });
    expect(f.interval.endSeconds - f.interval.startSeconds).toBeLessThanOrEqual(0.05);
    expect(f.interval.startSeconds).toBeLessThanOrEqual(0.5);
    expect(f.interval.endSeconds).toBeGreaterThanOrEqual(0.5);
    expect(f.evidence.jump).toBeCloseTo(1);
  });

  it('does not flag smooth fades or continuous signals', () => {
    const d = Float32Array.from({ length: 1000 }, (_, i) => Math.sin(i / 20) * 0.8);
    expect(detectDiscontinuities([d], sr, [join]).findings).toEqual([]);
  });

  it('ignores transients away from joins', () => {
    const d = new Float32Array(1000);
    d[100] = 1;
    expect(detectDiscontinuities([d], sr, [join]).findings).toEqual([]);
  });

  it('ignores joins at track edges', () => {
    const d = new Float32Array(1000).fill(1, 500);
    const edges = [{ ...join, id: 'a', atSeconds: 0 }, { ...join, id: 'b', atSeconds: 1 }];
    const e = new Float32Array(1000); e[999] = 1;
    expect(detectDiscontinuities([e], sr, edges).findings).toEqual([]);
    expect(d.length).toBe(1000);
  });

  it.each([null, undefined, []])('reports unavailable without join data (%s)', (j) => {
    const r = detectDiscontinuities([new Float32Array(10)], sr, j);
    expect(r.status).toBe('unavailable');
    expect(r.findings).toEqual([]);
    expect(r.reason).toMatch(/join data/i);
  });
});
