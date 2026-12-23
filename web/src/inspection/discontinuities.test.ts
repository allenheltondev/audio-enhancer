import { describe, expect, it } from "vitest";
import { detectDiscontinuities, type EditJoin } from "./discontinuities";

const sr = 1000;
const join: EditJoin = { id: "j1", atSeconds: 0.5, sourceBeforeSeconds: 3, sourceAfterSeconds: 9 };
const tone = (n: number, f: (i: number) => number) => Float32Array.from({ length: n }, (_, i) => f(i));

describe("detectDiscontinuities", () => {
  it("flags a hard splice once per channel and maps to source", () => {
    const step = tone(1000, (i) => (i < 500 ? 0.5 : -0.4));
    const quiet = tone(1000, () => 0.1);
    const r = detectDiscontinuities([step, quiet, step], sr, [join]);
    expect(r.status).toBe("ok");
    expect(r.findings.map((f) => f.channel)).toEqual([0, 2]);
    const f = r.findings[0]!;
    expect(f.sourceInterval).toEqual({ startSeconds: 3, endSeconds: 9 });
    expect(f.interval.startSeconds).toBeLessThanOrEqual(0.5);
    expect(f.interval.endSeconds).toBeGreaterThanOrEqual(0.5);
    expect(f.interval.endSeconds - f.interval.startSeconds).toBeLessThanOrEqual(0.05);
    expect(f.evidence.jump).toBeCloseTo(0.9);
  });
  it("ignores smooth fades and continuous signals", () => {
    const sine = tone(1000, (i) => 0.8 * Math.sin(i / 20));
    const fade = tone(1000, (i) => (i < 450 ? 0.5 : i > 550 ? -0.5 : 0.5 - (i - 450) / 100));
    expect(detectDiscontinuities([sine, fade], sr, [join]).findings).toEqual([]);
  });
  it("ignores transients away from joins", () => {
    const click = tone(1000, (i) => (i === 100 ? 0.9 : 0));
    expect(detectDiscontinuities([click], sr, [join]).findings).toEqual([]);
  });
  it("ignores joins at track edges", () => {
    const x = tone(1000, (i) => (i === 0 || i === 999 ? 0.9 : 0));
    const edges = [0, 1].map((t) => ({ ...join, id: `e${t}`, atSeconds: t }));
    expect(detectDiscontinuities([x], sr, edges).findings).toEqual([]);
  });
  it("reports unavailable without join data", () => {
    for (const j of [null, undefined, []]) {
      const r = detectDiscontinuities([new Float32Array(10)], sr, j);
      expect(r.status).toBe("unavailable");
      expect(r.findings).toEqual([]);
      expect(r.reason).toMatch(/join data/);
    }
  });
});
