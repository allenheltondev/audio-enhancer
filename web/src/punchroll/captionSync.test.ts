import { describe, expect, it } from 'vitest';
import { syncReplacementCaptions, type Replacement } from './captionSync';

const words = [
  { text: 'a', start: 0, end: 1 },
  { text: 'b', start: 1, end: 2 },
  { text: 'c', start: 2, end: 3 },
  { text: 'd', start: 3, end: 4 },
  { text: 'e', start: 4, end: 5 },
  { text: 'f', start: 5, end: 6 }
];
const rep = (o: Partial<Replacement> = {}): Replacement => ({
  id: 'r1',
  original: { start: 1, end: 3 },
  trim: { start: 0, end: 3 },
  takeWords: [{ text: 'x', start: 0, end: 1.5 }, { text: 'y', start: 1.5, end: 3 }],
  status: 'ready',
  ...o
});
const t = (r: { words: { text: string; start: number; end: number }[] }) =>
  r.words.map((w) => `${w.text}:${w.start}-${w.end}`);

describe('syncReplacementCaptions', () => {
  it('replaces words and shifts later ones', () => {
    const r = syncReplacementCaptions(words, [rep()]);
    expect(r.status).toBe('ready');
    expect(t(r)).toEqual(['a:0-1', 'x:1-2.5', 'y:2.5-4', 'd:4-5', 'e:5-6', 'f:6-7']);
    expect(r.originalWords).toEqual(words);
  });

  it('clips take words to trim', () => {
    const r = syncReplacementCaptions(words, [rep({ trim: { start: 0.5, end: 2 } })]);
    expect(t(r).slice(1, 3)).toEqual(['x:1-2', 'y:2-2.5']);
    expect(t(r)[3]).toBe('d:2.5-3.5');
  });

  it('keeps clipped straddling words and handles empty takes', () => {
    const r = syncReplacementCaptions(words, [rep({ original: { start: 1.5, end: 3.5 }, takeWords: [], trim: { start: 0, end: 0 } })]);
    expect(t(r)).toEqual(['a:0-1', 'b:1-1.5', 'd:1.5-2', 'e:2-3', 'f:3-4']);
  });

  it('composes two different-length replacements', () => {
    const r2 = rep({ id: 'r2', original: { start: 4, end: 5 }, trim: { start: 0, end: 0.5 }, takeWords: [{ text: 'z', start: 0, end: 0.5 }] });
    const r = syncReplacementCaptions(words, [r2, rep()]);
    expect(t(r)).toEqual(['a:0-1', 'x:1-2.5', 'y:2.5-4', 'd:4-5', 'z:5-5.5', 'f:5.5-6.5']);
  });

  it('applies inserts', () => {
    const r = syncReplacementCaptions(words, [], { inserts: [{ at: 4, duration: 2 }] });
    expect(t(r).slice(3)).toEqual(['d:3-4', 'e:6-7', 'f:7-8']);
  });

  it('refuses pending, failed, stale and overlapping', () => {
    const p = syncReplacementCaptions(words, [rep({ status: 'pending' })]);
    expect(p.status).toBe('pending');
    expect(p.captionsReady).toBe(false);
    expect(t(p)).toEqual(t({ words }));
    const f = syncReplacementCaptions(words, [rep({ status: 'failed' })]);
    expect(f.status).toBe('failed');
    expect(f.problems[0]!.message).toMatch(/retry/i);
    const s = syncReplacementCaptions(words, [rep({ revision: 1 })], { currentRevision: 2 });
    expect(s.status).toBe('stale');
    expect(s.captionsReady).toBe(false);
    const o = syncReplacementCaptions(words, [rep(), rep({ id: 'r2', original: { start: 2, end: 4 } })]);
    expect(o.status).toBe('failed');
    expect(o.problems[0]!.kind).toBe('overlap');
    const i = syncReplacementCaptions(words, [rep({ original: { start: 3, end: 3 } })]);
    expect(i.problems[0]!.kind).toBe('invalid-interval');
  });

  it('does not mutate input', () => {
    const copy = JSON.stringify(words);
    syncReplacementCaptions(words, [rep()]);
    expect(JSON.stringify(words)).toBe(copy);
  });
});
