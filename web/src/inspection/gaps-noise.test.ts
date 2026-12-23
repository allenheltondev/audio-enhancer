import { describe, expect, it } from "vitest";
import { detectGapsAndNoise } from "./gaps-noise";

const SR = 16000;
function rng(seed: number) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a;
  t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const noise = (r: () => number, amp: number) => (r() * 2 - 1) * amp;
function build(seconds: number, fn: (t: number, i: number) => number) {
  const x = new Float32Array(seconds * SR); for (let i = 0; i < x.length; i++) x[i] = fn(i / SR, i); return x;
}
const speech = (t: number, amp = 0.2) => ((t % 0.6) < 0.35 ? amp : amp * 0.05) * Math.sin(2 * Math.PI * 180 * t);
const dbAmp = (db: number) => Math.pow(10, db / 20);

describe("detectGapsAndNoise", () => {
  it("reports nothing for empty or missing evidence", () => {
    expect(detectGapsAndNoise([], SR)).toEqual([]);
    expect(detectGapsAndNoise([new Float32Array(0)], SR)).toEqual([]);
    expect(detectGapsAndNoise([build(8, () => 0.01 * Math.sin(1))], SR).filter((f) => f.category === "noise")).toEqual([]);
  });
  it("flags a 3 s digital silence but not a 1 s one", () => {
    const r = rng(1);
    const x = build(10, (t) => (t >= 3 && t < 6) || (t >= 8 && t < 9) ? 0 : speech(t) + noise(r, 0.002));
    const f = detectGapsAndNoise([x], SR);
    expect(f).toHaveLength(1);
    expect(f[0]!.category).toBe("silence");
    expect(f[0]!.interval.startSeconds).toBeCloseTo(3, 1);
    expect(f[0]!.evidence.durationSeconds).toBeCloseTo(3, 1);
  });
  it("respects intentional pauses and reports uncovered remainder", () => {
    const x = build(10, (t) => (t >= 2 && t < 7 ? 0 : speech(t)));
    expect(detectGapsAndNoise([x], SR, { intentionalPauses: [{ start: 1.9, end: 7.1 }] })).toEqual([]);
    const f = detectGapsAndNoise([x], SR, { intentionalPauses: [{ start: 2, end: 4 }] });
    expect(f).toHaveLength(1);
    expect(f[0]!.interval.startSeconds).toBeCloseTo(4, 1);
  });
  it("does not treat quiet speech or room tone as silence or noise", () => {
    const r = rng(2);
    const quiet = build(8, (t) => speech(t, 0.003) + noise(r, 0.0005));
    expect(detectGapsAndNoise([quiet], SR)).toEqual([]);
    const tone = build(10, (t) => (t > 4 && t < 5 ? speech(t) : 0) + noise(r, 0.003));
    expect(detectGapsAndNoise([tone], SR)).toEqual([]);
  });
  it("flags a sustained noise rise as noise only, once", () => {
    const r = rng(3);
    const x = build(14, (t) => speech(t, 0.2) * (t < 2 || t > 11 ? 1 : 0) + noise(r, t >= 4 && t < 9 ? 0.003 * dbAmp(15) : 0.003));
    const f = detectGapsAndNoise([x], SR);
    expect(f).toHaveLength(1);
    expect(f[0]!.category).toBe("noise");
    expect(f[0]!.evidence.differenceDb!).toBeGreaterThan(11);
    expect(f[0]!.evidence.differenceDb!).toBeLessThan(19);
    expect(f[0]!.interval.startSeconds).toBeCloseTo(4, 0);
  });
  it("ignores short noise bursts and keeps channels independent", () => {
    const r = rng(4);
    const a = build(10, (t) => noise(r, t >= 4 && t < 5 ? 0.1 : 0.003));
    const b = build(10, (t) => (t >= 2 && t < 6 ? 0 : noise(r, 0.003)));
    const f = detectGapsAndNoise([a, b], SR);
    expect(f.map((v) => [v.category, v.channel])).toEqual([["silence", 1]]);
  });
});
