import { describe, expect, it } from 'vitest';
import { syncReplacementCaptions, type CaptionReplacement } from './captionSync';

const words = [
  { text: 'a', start: 0, end: 1, speaker: 'S1' },
  { text: 'b', start: 1, end: 2 },
  { text: 'c', start: 2, end: 3 },
  { text: 'd', start: 3, end: 4 },
  { text: 'e', start: 4, end: 5 },
  { text: 'f', start: 5, end: 6 }
];
const rep = (o: Partial<CaptionReplacement> = {}): CaptionReplacement => ({
  id: 'r1',
  original: { start: 1, end: 3 },
  trim: { start: 0, end: 3 },
  takeWords: [{ text: 'x', start: 0, end: 1.5 }, { text: 'y', start: 1.5, end: 3 }],
  status: 'ready',
  ...o
});

describe('syncReplacementCaptions', () => {
  it('replaces words and shifts later ones', () => {
    const before = JSON.stringify(words);
    const r = syncReplacementCaptions(words, [rep()]);
    expect(r.status).toBe('ready');
    expect(r.words.map((w) => [w.text, w.start, w.end, w.source])).toEqual([
      ['a', 0, 1, 'original'],
      ['x', 1, 2.5, 'replacement'],
      ['y', 2.5, 4, 'replacement'],
      ['d', 4, 5, 'original'],
      ['e', 5, 6, 'original'],
      ['f', 6, 7, 'original']
    ]);
    expect(r.words[0]?.speaker).toBe('S1');
    expect(r.originalWords).toEqual(words);
    expect(JSON.stringify(words)).toBe(before);
  });

  it('clips take words to the trim', () => {
    const r = syncReplacementCaptions(words, [rep({ trim: { start: 0.5, end: 2 } })]);
    const rw = r.words.filter((w) => w.source === 'replacement');
    expect(rw.map((w) => [w.text, w.start, w.end])).toEqual([['x', 1, 2], ['y', 2, 2.5]]);
    expect(r.words.find((w) => w.text === 'd')!.start).toBe(2.5);
  });

  it('keeps straddling words clipped', () => {
    const r = syncReplacementCaptions(words, [rep({ original: { start: 1.5, end: 3.5 }, trim: { start: 0, end: 2 } })]);
    const b = r.words.find((w) => w.text === 'b')!;
    const d = r.words.find((w) => w.text === 'd')!;
    expect([b.start, b.end]).toEqual([1, 1.5]);
    expect([d.start, d.end]).toEqual([3.5, 4]);
  });

  it('composes two different-length replacements', () => {
    const r2 = rep({
      id: 'r2', original: { start: 4, end: 5 }, trim: { start: 0, end: 3 },
      takeWords: [{ text: 'z', start: 0, end: 3 }]
    });
    const r = syncReplacementCaptions(words, [r2, rep({ trim: { start: 0, end: 1 }, takeWords: [{ text: 'x', start: 0, end: 1 }] })]);
    const get = (t: string) => r.words.find((w) => w.text === t)!;
    expect([get('x').start, get('x').end]).toEqual([1, 2]);
    expect(get('d').start).toBe(2);
    expect([get('z').start, get('z').end]).toEqual([3, 6]);
    expect(get('f').start).toBe(6);
  });

  it('deletes the passage for an empty take', () => {
    const r = syncReplacementCaptions(words, [rep({ takeWords: [], trim: { start: 0, end: 0 } })]);
    expect(r.words.map((w) => w.text)).toEqual(['a', 'd', 'e', 'f']);
    expect(r.words[1]?.start).toBe(1);
  });

  it('applies inserts', () => {
    const r = syncReplacementCaptions(words, [], { inserts: [{ at: 3, duration: 2 }] });
    expect(r.words.map((w) => w.start)).toEqual([0, 1, 2, 5, 6, 7]);
  });

  it('refuses pending, failed, stale and invalid input with original words', () => {
    const pending = syncReplacementCaptions(words, [rep({ status: 'pending' })]);
    expect(pending.status).toBe('pending');
    expect(pending.captionsReady).toBe(false);
    expect(pending.words.map((w) => w.start)).toEqual(words.map((w) => w.start));
    const failed = syncReplacementCaptions(words, [rep({ status: 'failed' })]);
    expect(failed.status).toBe('failed');
    expect(failed.problems[0]?.message).toMatch(/retry/i);
    const stale = syncReplacementCaptions(words, [rep({ revision: 1 })], { currentRevision: 2 });
    expect(stale.status).toBe('stale');
    expect(stale.captionsReady).toBe(false);
    expect(syncReplacementCaptions(words, [rep({ revision: 2 })], { currentRevision: 2 }).status).toBe('ready');
    const overlap = syncReplacementCaptions(words, [rep(), rep({ id: 'r2', original: { start: 2, end: 4 } })]);
    expect(overlap.status).toBe('failed');
    expect(overlap.problems[0]?.kind).toBe('overlap');
    const bad = syncReplacementCaptions(words, [rep({ original: { start: 3, end: 1 } })]);
    expect(bad.problems[0]?.kind).toBe('invalid-interval');
  });
});
