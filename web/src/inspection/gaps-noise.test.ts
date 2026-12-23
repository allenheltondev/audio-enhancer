import { describe, expect, it } from "vitest";
import { detectGapsAndNoise } from "./gaps-noise";
const SR = 8000;
function rng(seed: number) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32) * 2 - 1; }
// segments: [seconds, rmsLinear, "noise"|"speech"]
function build(segs: [number, number, ("noise" | "speech")?][], seed = 1) {
  const r = rng(seed), total = segs.reduce((a, s) => a + s[0], 0), out = new Float32Array(Math.round(total * SR));
  let p = 0;
  for (const [d, amp, kind] of segs) {
    const n = Math.round(d * SR);
    for (let i = 0; i < n; i++) {
      let v = amp === 0 ? 0 : r() * amp * Math.sqrt(3);
      if (kind === "speech") v *= Math.max(0, Math.sin(2 * Math.PI * 4 * (i / SR))) ** 2 * 2;
      out[p++] = v;
    }
  }
  return out;
}
const room = 0.003; // about -50 dBFS
describe("detectGapsAndNoise", () => {
  it("reports nothing for empty input", () => {
    expect(detectGapsAndNoise([], SR)).toEqual([]);
    expect(detectGapsAndNoise([new Float32Array(0)], SR)).toEqual([]);
  });
  it("flags a 3 s digital gap with ±0.35 s", () => {
    const f = detectGapsAndNoise([build([[4, room], [3, 0], [4, room]])], SR);
    expect(f).toHaveLength(1);
    expect(f[0]!.category).toBe("silence");
    expect(f[0]!.interval.startSeconds).toBeCloseTo(3.65, 1);
    expect(f[0]!.interval.endSeconds).toBeCloseTo(7.35, 1);
  });
  it("ignores a 1 s gap, quiet speech and steady room tone", () => {
    expect(detectGapsAndNoise([build([[4, room], [1, 0], [4, room]])], SR)).toEqual([]);
    expect(detectGapsAndNoise([build([[10, 0.0015, "speech"]])], SR)).toEqual([]);
    expect(detectGapsAndNoise([build([[12, room]])], SR)).toEqual([]);
  });
  it("respects intentional pauses and reports uncovered remainder", () => {
    const x = build([[4, room], [3, 0], [4, room]]);
    expect(detectGapsAndNoise([x], SR, { intentionalPauses: [{ start: 3.9, end: 7.1 }] })).toEqual([]);
    const f = detectGapsAndNoise([build([[4, room], [6, 0], [4, room]])], SR, { intentionalPauses: [{ start: 3.9, end: 6 }] });
    expect(f).toHaveLength(1);
    expect(f[0]!.evidence.durationSeconds).toBeCloseTo(4, 1);
  });
  it("flags a sustained noise rise only as noise", () => {
    const f = detectGapsAndNoise([build([[5, room], [3, room * 10 ** (20 / 20)], [5, room]])], SR);
    expect(f).toHaveLength(1);
    expect(f[0]!.category).toBe("noise");
    expect(f[0]!.evidence.differenceDb!).toBeGreaterThan(16);
    expect(f[0]!.evidence.differenceDb!).toBeLessThan(24);
  });
  it("does not flag a short burst, speech, or a small rise", () => {
    expect(detectGapsAndNoise([build([[5, room], [0.5, 0.05], [5, room]])], SR)).toEqual([]);
    expect(detectGapsAndNoise([build([[5, room], [4, 0.05, "speech"], [5, room]])], SR)).toEqual([]);
    expect(detectGapsAndNoise([build([[5, room], [4, room * 2], [5, room]])], SR)).toEqual([]);
  });
  it("silent gap in room tone gives silence only; reports nothing without context", () => {
    expect(detectGapsAndNoise([build([[5, room], [3, 0], [5, room]])], SR).map((x) => x.category)).toEqual(["silence"]);
    expect(detectGapsAndNoise([build([[4, 0.05]])], SR)).toEqual([]);
  });
  it("reports per channel", () => {
    const f = detectGapsAndNoise([build([[8, room]]), build([[2, room], [3, 0], [3, room]])], SR);
    expect(f.map((x) => x.channel)).toEqual([1]);
  });
});
