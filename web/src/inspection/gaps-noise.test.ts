import { describe, expect, it } from "vitest";
import { detectGapsAndNoise } from "./gaps-noise";
const SR = 8000;
function rng(seed: number) { let s = seed >>> 0; return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296) * 2 - 1; }
const dbAmp = (d: number) => Math.pow(10, d / 20);
// segments: [seconds, kind, levelDb]; noise RMS ≈ level, speech = bursty tone
function build(segs: [number, "silence" | "noise" | "speech", number?][], seed = 1): Float32Array {
  const r = rng(seed), out: number[] = [];
  let t = 0;
  for (const [sec, kind, lvl = 0] of segs) {
    for (let i = 0; i < sec * SR; i++, t++) {
      if (kind === "silence") out.push(0);
      else if (kind === "noise") out.push(r() * Math.sqrt(3) * dbAmp(lvl));
      else { const on = Math.floor(t / (SR * 0.3)) % 4 !== 3;
        out.push((on ? Math.sin(2 * Math.PI * 220 * t / SR) * Math.SQRT2 * dbAmp(lvl) : 0) + r() * Math.sqrt(3) * dbAmp(-55)); }
    }
  }
  return Float32Array.from(out);
}
const speech = (s: number, lvl = -20): [number, "speech", number] => [s, "speech", lvl];
const room = (s: number, lvl = -55): [number, "noise", number] => [s, "noise", lvl];
describe("detectGapsAndNoise", () => {
  it("reports nothing for empty input", () => {
    expect(detectGapsAndNoise([], SR)).toEqual([]);
    expect(detectGapsAndNoise([new Float32Array(0)], SR)).toEqual([]);
  });
  it("flags a 3 s digital silence with padding, not a 1 s one", () => {
    const x = build([speech(3), [3, "silence"], speech(3), [1, "silence"], speech(3)]);
    const f = detectGapsAndNoise([x], SR);
    expect(f.map(a => a.category)).toEqual(["silence"]);
    expect(f[0]!.interval.startSeconds).toBeCloseTo(2.65, 1);
    expect(f[0]!.interval.endSeconds).toBeCloseTo(6.35, 1);
  });
  it("does not treat quiet speech or room tone as silence/noise", () => {
    const x = build([room(4), speech(4, -45), room(4), speech(4, -20), room(4)]);
    expect(detectGapsAndNoise([x], SR)).toEqual([]);
  });
  it("respects intentional pauses and reports the uncovered remainder", () => {
    const x = build([speech(2), [6, "silence"], speech(2)]);
    expect(detectGapsAndNoise([x], SR, { intentionalPauses: [{ start: 2, end: 8 }] })).toEqual([]);
    const f = detectGapsAndNoise([x], SR, { intentionalPauses: [{ start: 2, end: 4 }] });
    expect(f).toHaveLength(1);
    expect(f[0]!.interval.startSeconds).toBeCloseTo(3.65, 1);
  });
  it("flags a sustained noise rise only as noise, with signed difference", () => {
    const x = build([speech(2), room(6), speech(2), room(4, -40), speech(2), room(6)]);
    const f = detectGapsAndNoise([x], SR);
    expect(f.map(a => a.category)).toEqual(["noise"]);
    expect(f[0]!.evidence.differenceDb!).toBeGreaterThan(11);
    expect(f[0]!.evidence.differenceDb!).toBeLessThan(19);
    expect(f[0]!.interval.startSeconds).toBeGreaterThan(7);
    expect(f[0]!.interval.endSeconds).toBeLessThan(15);
  });
  it("ignores a short noise burst", () => {
    const x = build([room(6), room(0.8, -35), room(6)]);
    expect(detectGapsAndNoise([x], SR)).toEqual([]);
  });
  it("silence inside room tone yields silence only", () => {
    const x = build([room(5), [3, "silence"], room(5)]);
    expect(detectGapsAndNoise([x], SR).map(a => a.category)).toEqual(["silence"]);
  });
  it("reports nothing without baseline context", () => {
    expect(detectGapsAndNoise([build([room(3, -35)])], SR)).toEqual([]);
  });
  it("reports per channel", () => {
    const a = build([speech(3), [3, "silence"], speech(3)]);
    const f = detectGapsAndNoise([build([speech(9)]), a], SR);
    expect(f.map(x => x.channel)).toEqual([1]);
  });
});
