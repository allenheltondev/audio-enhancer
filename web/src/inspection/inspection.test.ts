import { describe, expect, it } from "vitest";
import {
  FINDING_CATEGORIES,
  findingDurationSeconds,
  parseFinding,
  serializeFinding,
  validateFinding,
  type Finding,
} from "./finding";
import { generateLabeledFixture } from "./fixtures";

const good: Finding = {
  id: "a",
  category: "clipping",
  severity: "high",
  interval: { startSeconds: 1, endSeconds: 2 },
  timebase: { sampleRate: 1000, startSample: 1000, endSample: 2000 },
  channel: 0,
  evidence: { peak: 1, note: "x", flag: true },
  sourceRevision: "s1",
  editRevision: "e1",
};

describe("finding", () => {
  it("has categories", () => {
    expect(FINDING_CATEGORIES).toContain("repeated-phrase");
  });
  it("round-trips", () => {
    const r = parseFinding(serializeFinding(good));
    expect(r).toEqual({ ok: true, finding: good });
    expect(findingDurationSeconds(good)).toBe(1);
  });
  it("rejects bad inputs without throwing", () => {
    const bad: unknown[] = [
      null, "x", [],
      { ...good, category: "nope" },
      { ...good, severity: "x" },
      { ...good, id: "" },
      { ...good, interval: { startSeconds: -1, endSeconds: 2 } },
      { ...good, interval: { startSeconds: 2, endSeconds: 2 } },
      { ...good, interval: { startSeconds: 1, endSeconds: NaN } },
      { ...good, timebase: { ...good.timebase, sampleRate: 0 } },
      { ...good, timebase: { ...good.timebase, startSample: 1.5 } },
      { ...good, timebase: { ...good.timebase, startSample: -1 } },
      { ...good, timebase: { ...good.timebase, endSample: 1000 } },
      { ...good, timebase: { ...good.timebase, endSample: 2100 } },
      { ...good, channel: -1 },
      { ...good, channel: 0.5 },
      { ...good, evidence: null },
      { ...good, evidence: [] },
      { ...good, evidence: { a: Infinity } },
      { ...good, sourceRevision: 1 },
      { ...good, editRevision: 2 },
    ];
    for (const b of bad) expect(validateFinding(b).ok).toBe(false);
    expect(parseFinding("{not json").ok).toBe(false);
  });
  it("tolerates one sample of disagreement", () => {
    expect(validateFinding({ ...good, timebase: { ...good.timebase, endSample: 2001 } }).ok).toBe(true);
  });
});

describe("fixtures", () => {
  for (const sampleRate of [8000, 16000, 44100, 48000]) {
    it(`is valid and reproducible at ${sampleRate}`, () => {
      const a = generateLabeledFixture({ seed: 7, sampleRate, durationSeconds: 4 });
      const b = generateLabeledFixture({ seed: 7, sampleRate, durationSeconds: 4 });
      expect(Array.from(a.detectorInput.wav)).toEqual(Array.from(b.detectorInput.wav));
      expect(a.groundTruth).toEqual(b.groundTruth);

      const wav = a.detectorInput.wav;
      const dv = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
      expect(String.fromCharCode(...wav.slice(0, 4))).toBe("RIFF");
      expect(dv.getUint16(22, true)).toBe(1);
      expect(dv.getUint16(34, true)).toBe(16);
      expect(dv.getUint32(24, true)).toBe(sampleRate);
      const n = dv.getUint32(40, true) / 2;
      expect(Math.abs(n - sampleRate * 4)).toBeLessThanOrEqual(1);
      const x = (i: number) => dv.getInt16(44 + i * 2, true) / 32768;

      const d = a.groundTruth.defects;
      const by = (c: string) => d.find((f) => f.category === c)!;
      const range = (f: Finding): [number, number] => [f.timebase.startSample, f.timebase.endSample];
      const [cs, ce] = range(by("clipping"));
      let hot = 0;
      for (let i = cs; i < ce; i++) if (Math.abs(x(i)) >= 0.99) hot++;
      expect(hot / (ce - cs)).toBeGreaterThan(0.8);
      const [ss, se] = range(by("silence"));
      for (let i = ss; i < se; i++) expect(Math.abs(x(i))).toBeLessThanOrEqual(0.001);
      expect(by("noise")).toBeTruthy();

      const sorted = [...d].sort((p, q) => p.interval.startSeconds - q.interval.startSeconds);
      for (let i = 0; i < sorted.length; i++) {
        expect(validateFinding(sorted[i]!).ok).toBe(true);
        expect(sorted[i]!.timebase.endSample).toBeLessThanOrEqual(n + 1);
        if (i) expect(sorted[i]!.interval.startSeconds).toBeGreaterThanOrEqual(sorted[i - 1]!.interval.endSeconds);
      }
      const clean = a.groundTruth.cleanIntervals;
      expect(clean.length).toBeGreaterThan(0);
      for (const c of clean)
        for (const f of d)
          expect(c.endSeconds <= f.interval.startSeconds || c.startSeconds >= f.interval.endSeconds).toBe(true);
      const c0 = clean[0]!;
      for (let i = Math.floor(c0.startSeconds * sampleRate); i < Math.floor(c0.endSeconds * sampleRate); i++) {
        expect(Math.abs(x(i))).toBeLessThan(0.99);
      }
      let peak = 0;
      for (let i = Math.floor(c0.startSeconds * sampleRate); i < Math.floor(c0.endSeconds * sampleRate); i++)
        peak = Math.max(peak, Math.abs(x(i)));
      expect(peak).toBeGreaterThan(0.01);

      const words = a.detectorInput.transcript.words as Required<typeof a.detectorInput.transcript.words>;
      for (let i = 0; i < words.length; i++) {
        expect(words[i]!.start).toBeGreaterThanOrEqual(0);
        expect(words[i]!.end).toBeLessThanOrEqual(4);
        expect(words[i]!.end).toBeGreaterThan(words[i]!.start);
        if (i) expect(words[i]!.start).toBeGreaterThanOrEqual(words[i - 1]!.end);
      }
      for (const c of a.detectorInput.edits.cuts) expect(c.end).toBeLessThanOrEqual(4);
      for (const e of a.detectorInput.edits.inserts) expect(e.at + e.duration).toBeLessThanOrEqual(4);
    });
  }

  it("differs across seeds and defaults", () => {
    const a = generateLabeledFixture({ seed: 1 });
    const b = generateLabeledFixture({ seed: 2 });
    expect(a.groundTruth.sampleRate).toBe(48000);
    expect(a.groundTruth.durationSeconds).toBe(8);
    expect(Array.from(a.detectorInput.wav)).not.toEqual(Array.from(b.detectorInput.wav));
  });

  it("keeps ground truth out of detector input", () => {
    const { detectorInput } = generateLabeledFixture({ seed: 3, sampleRate: 8000 });
    const keys = new Set<string>();
    const walk = (v: unknown) => {
      if (v instanceof Uint8Array) return;
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === "object")
        for (const [k, c] of Object.entries(v)) {
          keys.add(k.toLowerCase());
          walk(c);
        }
    };
    walk(detectorInput);
    for (const k of ["groundtruth", "defects", "defect", "category", "severity", "label"]) expect(keys.has(k)).toBe(false);
  });
});
