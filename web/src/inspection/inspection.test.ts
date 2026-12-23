import { describe, expect, it } from 'vitest';
import {
  FINDING_CATEGORIES,
  findingDurationSeconds,
  parseFinding,
  serializeFinding,
  validateFinding,
  type Finding,
} from './finding';
import { generateLabeledFixture } from './fixtures';

const base = (): Finding => ({
  id: 'f1',
  category: 'clipping',
  severity: 'high',
  interval: { startSeconds: 1, endSeconds: 2 },
  timebase: { sampleRate: 1000, startSample: 1000, endSample: 2000 },
  channel: 0,
  evidence: { peak: 1, label: 'x', flag: true },
  sourceRevision: 's1',
  editRevision: 'e1',
});

describe('finding', () => {
  it('has required categories', () => {
    for (const c of ['clipping', 'level-change', 'silence', 'noise', 'abrupt-edit', 'pace', 'repeated-phrase']) {
      expect(FINDING_CATEGORIES).toContain(c);
    }
  });
  it('round-trips', () => {
    const r = parseFinding(serializeFinding(base()));
    expect(r).toEqual({ ok: true, finding: base() });
    expect(findingDurationSeconds(base())).toBe(1);
  });
  it('rejects invalid input without throwing', () => {
    const bad: unknown[] = [
      null, 5, [],
      { ...base(), category: 'nope' },
      { ...base(), severity: 'x' },
      { ...base(), id: '' },
      { ...base(), interval: { startSeconds: -1, endSeconds: 2 } },
      { ...base(), interval: { startSeconds: 2, endSeconds: 2 } },
      { ...base(), interval: { startSeconds: 1, endSeconds: NaN } },
      { ...base(), timebase: { sampleRate: 0, startSample: 1000, endSample: 2000 } },
      { ...base(), timebase: { sampleRate: 1000, startSample: 1000.5, endSample: 2000 } },
      { ...base(), timebase: { sampleRate: 1000, startSample: 2000, endSample: 2000 } },
      { ...base(), timebase: { sampleRate: 1000, startSample: 1000, endSample: 2010 } },
      { ...base(), channel: -1 },
      { ...base(), channel: 1.5 },
      { ...base(), evidence: null },
      { ...base(), evidence: { a: Infinity } },
      { ...base(), sourceRevision: 1 },
      { ...base(), editRevision: {} },
    ];
    for (const b of bad) expect(validateFinding(b).ok).toBe(false);
    expect(parseFinding('{oops').ok).toBe(false);
  });
  it('allows one sample of disagreement', () => {
    const f = { ...base(), timebase: { sampleRate: 1000, startSample: 1001, endSample: 2000 } };
    expect(validateFinding(f).ok).toBe(true);
  });
});

function decode(wav: Uint8Array): Int16Array {
  const v = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const out = new Int16Array((wav.byteLength - 44) / 2);
  for (let i = 0; i < out.length; i++) out[i] = v.getInt16(44 + i * 2, true);
  return out;
}

describe('fixtures', () => {
  for (const sampleRate of [8000, 16000, 44100, 48000]) {
    for (const seed of [1, 2, 99]) {
      it(`is valid at ${sampleRate} Hz seed ${seed}`, () => {
        const { detectorInput: d, groundTruth: g } = generateLabeledFixture({ seed, sampleRate });
        const pcm = decode(d.wav);
        const text = (o: number) => String.fromCharCode(...d.wav.slice(o, o + 4));
        expect([text(0), text(8)]).toEqual(['RIFF', 'WAVE']);
        const dv = new DataView(d.wav.buffer, d.wav.byteOffset);
        expect(dv.getUint16(22, true)).toBe(1);
        expect(dv.getUint16(34, true)).toBe(16);
        expect(dv.getUint32(24, true)).toBe(sampleRate);
        expect(Math.abs(pcm.length - 8 * sampleRate)).toBeLessThanOrEqual(1);
        expect(d.sampleRate).toBe(sampleRate);

        const slice = (a: number, b: number) => Array.from(pcm.slice(a, b), (x) => Math.abs(x) / 32768);
        const by = (c: string) => g.defects.find((f) => f.category === c)!;
        const clip = by('clipping').timebase;
        const cs = slice(clip.startSample, clip.endSample);
        expect(cs.filter((x) => x >= 0.99).length / cs.length).toBeGreaterThan(0.5);
        const sil = by('silence').timebase;
        expect(Math.max(...slice(sil.startSample, sil.endSample))).toBeLessThanOrEqual(0.001);
        expect(by('noise')).toBeTruthy();

        const sorted = [...g.defects].sort((a, b) => a.interval.startSeconds - b.interval.startSeconds);
        sorted.forEach((f, i) => {
          expect(validateFinding(f).ok).toBe(true);
          expect(f.interval.endSeconds).toBeLessThanOrEqual(g.durationSeconds);
          if (i > 0) expect(f.interval.startSeconds).toBeGreaterThanOrEqual(sorted[i - 1]!.interval.endSeconds);
        });
        const clean = g.cleanIntervals[0]!;
        for (const f of g.defects) {
          expect(clean.endSeconds <= f.interval.startSeconds || clean.startSeconds >= f.interval.endSeconds).toBe(true);
        }
        const cl = slice(Math.floor(clean.startSeconds * sampleRate), Math.floor(clean.endSeconds * sampleRate));
        expect(Math.max(...cl)).toBeLessThan(0.9);
        expect(Math.max(...cl)).toBeGreaterThan(0.01);

        let prev = 0;
        for (const w of d.transcript.words) {
          expect(w.start).toBeGreaterThanOrEqual(prev);
          expect(w.end).toBeGreaterThan(w.start);
          expect(w.end).toBeLessThanOrEqual(8);
          prev = w.end;
        }
        for (const c of d.edits.cuts) expect(c.start >= 0 && c.end > c.start && c.end <= 8).toBe(true);
        for (const i of d.edits.inserts) expect(i.at >= 0 && i.at + i.duration <= 8).toBe(true);
      });
    }
  }

  it('is reproducible and seed-sensitive', () => {
    const a = generateLabeledFixture({ seed: 5 });
    const b = generateLabeledFixture({ seed: 5 });
    expect(Array.from(a.detectorInput.wav)).toEqual(Array.from(b.detectorInput.wav));
    expect(a.groundTruth).toEqual(b.groundTruth);
    const c = generateLabeledFixture({ seed: 6 });
    expect(Array.from(c.detectorInput.wav)).not.toEqual(Array.from(a.detectorInput.wav));
  });

  it('serializes ground truth findings', () => {
    for (const f of generateLabeledFixture({ seed: 3 }).groundTruth.defects) {
      expect(parseFinding(serializeFinding(f))).toEqual({ ok: true, finding: f });
    }
  });

  it('keeps ground truth out of detector input', () => {
    const forbidden = /ground|defect|label|clipping|silence|noise/i;
    const walk = (v: unknown) => {
      if (v instanceof Uint8Array) return;
      if (v && typeof v === 'object') {
        for (const [k, x] of Object.entries(v)) {
          expect(k).not.toMatch(forbidden);
          walk(x);
        }
      }
    };
    walk(generateLabeledFixture({ seed: 1 }).detectorInput);
  });
});
