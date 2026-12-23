import { describe, expect, it } from "vitest";
import { detectLevelChanges } from "./levels";

const SR = 16000;
// Speech-like: tone with word-rate amplitude modulation, gain per time via gainDb(t), pauses via silent(t).
function make(dur: number, gainDb: (t: number) => number, silent: (t: number) => boolean = () => false) {
  const x = new Float32Array(Math.round(dur * SR));
  for (let i = 0; i < x.length; i++) {
    const t = i / SR;
    if (silent(t)) { x[i] = 0.0005 * Math.sin(i); continue; }
    const env = 0.6 + 0.4 * Math.sin(2 * Math.PI * 3 * t);
    x[i] = 0.1 * env * Math.pow(10, gainDb(t) / 20) * Math.sin(2 * Math.PI * 180 * t);
  }
  return x;
}

describe("detectLevelChanges", () => {
  it("reports a -12 dB sustained step", () => {
    const r = detectLevelChanges([make(12, (t) => (t >= 6 ? -12 : 0))], SR);
    expect(r).toHaveLength(1);
    expect(r[0]!.channel).toBe(0);
    expect(Math.abs(r[0]!.interval.startSeconds - 6)).toBeLessThan(0.35);
    expect(Math.abs(r[0]!.interval.endSeconds - 12)).toBeLessThan(0.35);
    expect(Math.abs(r[0]!.evidence.differenceDb + 12)).toBeLessThan(3);
  });
  it("reports a +10 dB middle section with pauses excluded", () => {
    const sil = (t: number) => (t > 2 && t < 3) || (t > 5 && t < 6.5);
    const r = detectLevelChanges([make(12, (t) => (t >= 4 && t < 8 ? 10 : 0), sil)], SR);
    expect(r).toHaveLength(1);
    expect(Math.abs(r[0]!.interval.startSeconds - 4)).toBeLessThan(0.35);
    expect(r[0]!.evidence.differenceDb).toBeGreaterThan(7);
  });
  it("ignores short emphasis", () => {
    expect(detectLevelChanges([make(10, (t) => (t >= 5 && t < 5.4 ? 12 : 0))], SR)).toEqual([]);
  });
  it("ignores uniformly quiet or loud speech", () => {
    expect(detectLevelChanges([make(10, () => -25)], SR)).toEqual([]);
    expect(detectLevelChanges([make(10, () => 8)], SR)).toEqual([]);
  });
  it("reports nothing with insufficient context, silence or empty input", () => {
    expect(detectLevelChanges([make(1.8, (t) => (t > 0.9 ? -15 : 0))], SR)).toEqual([]);
    expect(detectLevelChanges([make(10, () => 0, () => true)], SR)).toEqual([]);
    expect(detectLevelChanges([new Float32Array(0)], SR)).toEqual([]);
    expect(detectLevelChanges([], SR)).toEqual([]);
  });
  it("tags the affected channel only", () => {
    const r = detectLevelChanges([make(12, () => 0), make(12, (t) => (t >= 6 ? -12 : 0))], SR);
    expect(r.map((f) => f.channel)).toEqual([1]);
  });
});
