import { describe, expect, it } from "vitest";
import { detectLevelChanges } from "./levels";
const SR = 8000;
// Speech stand-in: noise-modulated tone with syllable-rate envelope, deterministic.
function speech(sec: number, db: number, seed = 1): Float32Array {
  const n = Math.round(sec * SR), out = new Float32Array(n); let s = seed;
  const amp = Math.pow(10, db / 20) * Math.SQRT2;
  for (let i = 0; i < n; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    const env = 0.8 + 0.2 * Math.sin(2 * Math.PI * 4 * i / SR);
    out[i] = amp * env * (0.8 * Math.sin(2 * Math.PI * 220 * i / SR) + 0.2 * (s / 4294967296 - 0.5)) / 0.9;
  }
  return out;
}
const silence = (sec: number) => new Float32Array(Math.round(sec * SR));
const cat = (...p: Float32Array[]) => { const o = new Float32Array(p.reduce((a, b) => a + b.length, 0)); let k = 0; for (const b of p) { o.set(b, k); k += b.length; } return o; };

describe("detectLevelChanges", () => {
  it("reports a downward gain step with interval and signed difference", () => {
    const f = detectLevelChanges([cat(speech(4, -20), speech(3, -32), speech(4, -20))], SR);
    expect(f).toHaveLength(1);
    expect(f[0]!.interval.startSeconds).toBeCloseTo(4, 0);
    expect(f[0]!.interval.endSeconds).toBeCloseTo(7, 0);
    expect(Math.abs(f[0]!.interval.startSeconds - 4)).toBeLessThan(0.35);
    expect(Math.abs(f[0]!.interval.endSeconds - 7)).toBeLessThan(0.35);
    expect(Math.abs(f[0]!.evidence.differenceDb + 12)).toBeLessThan(3);
  });
  it("reports an upward step and ignores pauses", () => {
    const f = detectLevelChanges([cat(speech(3, -30), silence(2), speech(2, -30), silence(1), speech(2, -18), speech(3, -30))], SR);
    expect(f).toHaveLength(1);
    expect(f[0]!.evidence.differenceDb).toBeGreaterThan(9);
    expect(Math.abs(f[0]!.interval.startSeconds - 8)).toBeLessThan(0.35);
  });
  it("does not report short emphasis", () => {
    expect(detectLevelChanges([cat(speech(4, -25), speech(0.4, -12), speech(4, -25))], SR)).toEqual([]);
  });
  it("does not report uniformly quiet or loud speech, or pauses", () => {
    expect(detectLevelChanges([cat(speech(3, -45), silence(1), speech(3, -45))], SR)).toEqual([]);
    expect(detectLevelChanges([cat(speech(6, -6))], SR)).toEqual([]);
  });
  it("reports nothing with insufficient context, silence or empty input", () => {
    expect(detectLevelChanges([cat(speech(1, -20), speech(0.8, -35))], SR)).toEqual([]);
    expect(detectLevelChanges([silence(5)], SR)).toEqual([]);
    expect(detectLevelChanges([new Float32Array(0)], SR)).toEqual([]);
    expect(detectLevelChanges([], SR)).toEqual([]);
  });
  it("reports per channel", () => {
    const f = detectLevelChanges([cat(speech(6, -20)), cat(speech(3, -20), speech(3, -35), speech(3, -20))], SR);
    expect(f.map(x => x.channel)).toEqual([1]);
  });
});
