import { describe, expect, it } from "vitest";
import { detectLevelChanges } from "./levels";

const SR = 16000;
// Speech-like: tone with syllable-rate modulation; amp per-second function; silent gaps.
function speech(seconds: number, amp: (t: number) => number, silent: (t: number) => boolean = () => false) {
  const x = new Float32Array(Math.round(seconds * SR));
  for (let i = 0; i < x.length; i++) {
    const t = i / SR;
    if (silent(t)) continue;
    const env = 0.6 + 0.4 * Math.sin(2 * Math.PI * 4 * t);
    x[i] = amp(t) * env * Math.sin(2 * Math.PI * 180 * t);
  }
  return x;
}
const db = (d: number) => 0.2 * Math.pow(10, d / 20);

describe("detectLevelChanges", () => {
  it("reports a downward gain step with signed difference and interval", () => {
    const r = detectLevelChanges([speech(10, (t) => (t >= 6 ? db(-12) : db(0)))], SR);
    expect(r).toHaveLength(1);
    expect(r[0]!.evidence.differenceDb).toBeGreaterThan(-15);
    expect(r[0]!.evidence.differenceDb).toBeLessThan(-9);
    expect(Math.abs(r[0]!.interval.startSeconds - 6)).toBeLessThan(0.35);
    expect(Math.abs(r[0]!.interval.endSeconds - 10)).toBeLessThan(0.35);
  });
  it("reports an upward step inside speech with pauses excluded", () => {
    const sil = (t: number) => (t > 3 && t < 4) || (t > 7 && t < 8);
    const r = detectLevelChanges([speech(12, (t) => (t >= 5 && t < 9 ? db(10) : db(0)), sil)], SR);
    expect(r).toHaveLength(1);
    expect(r[0]!.evidence.differenceDb).toBeGreaterThan(7);
    expect(Math.abs(r[0]!.interval.startSeconds - 5)).toBeLessThan(0.35);
    expect(Math.abs(r[0]!.interval.endSeconds - 9)).toBeLessThan(0.35);
  });
  it("ignores short emphasis", () => {
    expect(detectLevelChanges([speech(8, (t) => (t >= 4 && t < 4.4 ? db(12) : db(0)))], SR)).toEqual([]);
  });
  it("ignores uniformly quiet or loud speech", () => {
    expect(detectLevelChanges([speech(8, () => db(-30))], SR)).toEqual([]);
    expect(detectLevelChanges([speech(8, () => db(5))], SR)).toEqual([]);
  });
  it("ignores pauses alone", () => {
    expect(detectLevelChanges([speech(10, () => db(0), (t) => t > 4 && t < 6)], SR)).toEqual([]);
  });
  it("reports nothing with insufficient context", () => {
    expect(detectLevelChanges([speech(1.8, (t) => (t >= 1 ? db(-15) : db(0)))], SR)).toEqual([]);
    expect(detectLevelChanges([new Float32Array(SR * 5)], SR)).toEqual([]);
    expect(detectLevelChanges([], SR)).toEqual([]);
  });
  it("tags the affected channel only", () => {
    const r = detectLevelChanges([speech(10, () => db(0)), speech(10, (t) => (t >= 6 ? db(-12) : db(0)))], SR);
    expect(r.map((f) => f.channel)).toEqual([1]);
  });
});
