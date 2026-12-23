import { describe, expect, it } from "vitest";
import { detectDiscontinuities, type EditJoin } from "./discontinuities";

const sr = 8000;
const join: EditJoin = { id: "j1", atSeconds: 0.5, sourceBeforeSeconds: 3, sourceAfterSeconds: 7 };
const make = (n: number, f: (i: number) => number) => Float32Array.from({ length: n }, (_, i) => f(i));

describe("detectDiscontinuities", () => {
  it("flags a hard splice once per affected channel", () => {
    const step = make(sr, (i) => (i < 4000 ? -0.5 : 0.5));
    const flat = make(sr, () => 0.1);
    const r = detectDiscontinuities([step, flat, step], sr, [join]);
    expect(r.status).toBe("ok");
    expect(r.findings.map((f) => f.channel)).toEqual([0, 2]);
    const f = r.findings[0]!;
    expect(f.sourceInterval).toEqual({ startSeconds: 3, endSeconds: 7 });
    expect(f.interval.endSeconds - f.interval.startSeconds).toBeLessThanOrEqual(0.05);
    expect(f.interval.startSeconds).toBeLessThanOrEqual(0.5);
    expect(f.interval.endSeconds).toBeGreaterThanOrEqual(0.5);
    expect(f.evidence.jump).toBeCloseTo(1);
  });
  it("ignores smooth fades and continuous signals", () => {
    const fade = make(sr, (i) => Math.min(1, Math.max(0, (i - 3900) / 200)));
    const sine = make(sr, (i) => 0.8 * Math.sin((2 * Math.PI * 100 * i) / sr));
    expect(detectDiscontinuities([fade, sine], sr, [join]).findings).toEqual([]);
  });
  it("ignores transients away from joins", () => {
    const d = make(sr, (i) => (i === 1000 ? 0.9 : 0));
    const r = detectDiscontinuities([d], sr, [join]);
    expect(r.status).toBe("ok");
    expect(r.findings).toEqual([]);
  });
  it("ignores joins at track edges", () => {
    const d = make(sr, (i) => (i === 0 || i === sr - 1 ? 1 : 0));
    const joins = [{ ...join, id: "a", atSeconds: 0 }, { ...join, id: "b", atSeconds: 1 }];
    expect(detectDiscontinuities([d], sr, joins).findings).toEqual([]);
  });
  it("reports unavailable without join data", () => {
    for (const j of [null, undefined, []]) {
      const r = detectDiscontinuities([new Float32Array(10)], sr, j);
      expect(r.status).toBe("unavailable");
      expect(r.reason).toMatch(/join data/i);
      expect(r.findings).toEqual([]);
    }
  });
});
