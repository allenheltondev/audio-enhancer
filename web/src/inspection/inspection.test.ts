import { describe, expect, it } from "vitest";
import { FINDING_CATEGORIES, findingDurationSeconds, parseFinding, serializeFinding, validateFinding, type Finding } from "./finding";
import { generateLabeledFixture } from "./fixtures";

const good: Finding = {
  id: "a", category: "clipping", severity: "low",
  interval: { startSeconds: 1, endSeconds: 2 },
  timebase: { sampleRate: 1000, startSample: 1000, endSample: 2000 },
  channel: 0, evidence: { peak: 1, label: "x", ok: true }, sourceRevision: "s", editRevision: "e",
};

describe("finding", () => {
  it("round-trips", () => {
    const r = parseFinding(serializeFinding(good));
    expect(r).toEqual({ ok: true, finding: good });
    expect(findingDurationSeconds(good)).toBe(1);
    expect(FINDING_CATEGORIES).toContain("repeated-phrase");
  });
  it("rejects bad input without throwing", () => {
    const bad = (patch: object) => validateFinding({ ...good, ...patch }).ok;
    expect(bad({ category: "x" })).toBe(false);
    expect(bad({ severity: "x" })).toBe(false);
    expect(bad({ id: "" })).toBe(false);
    expect(bad({ interval: { startSeconds: -1, endSeconds: 2 } })).toBe(false);
    expect(bad({ interval: { startSeconds: 2, endSeconds: 2 } })).toBe(false);
    expect(bad({ interval: { startSeconds: 1, endSeconds: NaN } })).toBe(false);
    expect(bad({ timebase: { ...good.timebase, sampleRate: 0 } })).toBe(false);
    expect(bad({ timebase: { ...good.timebase, startSample: 1.5 } })).toBe(false);
    expect(bad({ timebase: { ...good.timebase, endSample: 1000 } })).toBe(false);
    expect(bad({ timebase: { ...good.timebase, endSample: 2500 } })).toBe(false);
    expect(bad({ channel: -1 })).toBe(false);
    expect(bad({ channel: 0.5 })).toBe(false);
    expect(bad({ evidence: null })).toBe(false);
    expect(bad({ evidence: { a: Infinity } })).toBe(false);
    expect(bad({ sourceRevision: 3 })).toBe(false);
    expect(validateFinding(null).ok).toBe(false);
    expect(parseFinding("{nope").ok).toBe(false);
  });
});

function samplesOf(wav: Uint8Array): Int16Array {
  const v = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const out = new Int16Array((wav.length - 44) / 2);
  for (let i = 0; i < out.length; i++) out[i] = v.getInt16(44 + i * 2, true);
  return out;
}

const same = (x: Uint8Array, y: Uint8Array) => x.length === y.length && x.every((v, i) => v === y[i]);

describe("fixtures", () => {
  for (const sampleRate of [8000, 16000, 48000]) {
    it(`is valid at ${sampleRate} Hz`, () => {
      const f = generateLabeledFixture({ seed: 3, sampleRate });
      const { detectorInput: d, groundTruth: g } = f;
      const s = samplesOf(d.wav);
      expect(String.fromCharCode(...d.wav.slice(0, 4))).toBe("RIFF");
      expect(new DataView(d.wav.buffer).getUint32(24, true)).toBe(sampleRate);
      expect(Math.abs(s.length - sampleRate * 8)).toBeLessThanOrEqual(1);
      const by = (c: string) => g.defects.find((x) => x.category === c)!;
      const slice = (x: Finding) => s.slice(x.timebase.startSample, x.timebase.endSample);
      const clip = slice(by("clipping"));
      expect(clip.filter((v) => Math.abs(v) / 32768 >= 0.99).length / clip.length).toBeGreaterThan(0.5);
      expect(Math.max(...slice(by("silence")).map(Math.abs)) / 32768).toBeLessThanOrEqual(0.001);
      expect(by("noise")).toBeTruthy();
      for (const x of g.defects) expect(validateFinding(x).ok).toBe(true);
      const sorted = [...g.defects].sort((a, b) => a.interval.startSeconds - b.interval.startSeconds);
      sorted.forEach((x, i) => {
        expect(x.interval.endSeconds).toBeLessThanOrEqual(g.durationSeconds);
        if (i) expect(x.interval.startSeconds).toBeGreaterThanOrEqual(sorted[i - 1]!.interval.endSeconds);
      });
      const c = g.cleanIntervals[0]!;
      for (const x of g.defects) {
        expect(c.endSeconds <= x.interval.startSeconds || c.startSeconds >= x.interval.endSeconds).toBe(true);
      }
      const cs = s.slice(Math.round(c.startSeconds * sampleRate), Math.round(c.endSeconds * sampleRate));
      expect(Math.max(...cs.map(Math.abs)) / 32768).toBeLessThan(0.99);
      expect(Math.max(...cs.map(Math.abs)) / 32768).toBeGreaterThan(0.001);
      let prev = 0;
      for (const w of d.transcript.words) {
        expect(w.start).toBeGreaterThanOrEqual(prev);
        expect(w.end).toBeGreaterThan(w.start);
        expect(w.end).toBeLessThanOrEqual(8);
        prev = w.end;
      }
      for (const cut of d.edits.cuts) expect(cut.end).toBeLessThanOrEqual(8);
      for (const i of d.edits.inserts) expect(i.at + i.duration).toBeLessThanOrEqual(8);
    });
  }
  it("is reproducible and seed-sensitive", () => {
    const a = generateLabeledFixture({ seed: 1 });
    const b = generateLabeledFixture({ seed: 1 });
    const c = generateLabeledFixture({ seed: 2 });
    expect(same(a.detectorInput.wav, b.detectorInput.wav)).toBe(true);
    expect(a.groundTruth).toEqual(b.groundTruth);
    expect(same(a.detectorInput.wav, c.detectorInput.wav)).toBe(false);
  });
  it("keeps ground truth out of detector input", () => {
    const json = JSON.stringify({ ...generateLabeledFixture({ seed: 1 }).detectorInput, wav: [] });
    expect(json).not.toMatch(/groundTruth|defect|category|severity/i);
  });
});
