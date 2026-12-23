import { describe, expect, it } from "vitest";
import { detectClipping } from "./clipping";

const SR = 48000;
const buf = (n = SR) => new Float32Array(n);
const fill = (a: Float32Array, s: number, e: number, v: number) => a.fill(v, s, e);

describe("detectClipping", () => {
  it("returns nothing for silence and empty channels", () => {
    expect(detectClipping([buf()], SR)).toEqual([]);
    expect(detectClipping([new Float32Array(0)], SR)).toEqual([]);
    expect(detectClipping([], SR)).toEqual([]);
  });

  it("finds positive and negative rail clipping", () => {
    const p = buf(); fill(p, 4800, 5280, 1);
    const n = buf(); fill(n, 4800, 5280, -1);
    for (const [d, peak] of [[p, 1], [n, 1]] as const) {
      const f = detectClipping([d], SR);
      expect(f).toHaveLength(1);
      expect(f[0]).toMatchObject({ category: "clipping", channel: 0, evidence: { peak } });
      expect(f[0]!.interval).toEqual({ startSeconds: 0.1, endSeconds: 0.11 });
    }
  });

  it("ignores isolated peaks and short touches", () => {
    const d = buf(); d[100] = 1; fill(d, 500, 502, -1);
    expect(detectClipping([d], SR)).toEqual([]);
  });

  it("ignores a loud clean sine below the threshold", () => {
    const d = buf();
    for (let i = 0; i < d.length; i++) d[i] = 0.95 * Math.sin((2 * Math.PI * 440 * i) / SR);
    expect(detectClipping([d], SR)).toEqual([]);
  });

  it("merges repeated flat tops of a clipped sine into one event", () => {
    const d = buf(SR / 2);
    for (let i = 0; i < d.length; i++) d[i] = Math.max(-1, Math.min(1, 1.5 * Math.sin((2 * Math.PI * 200 * i) / SR)));
    const f = detectClipping([d], SR);
    expect(f).toHaveLength(1);
    expect(f[0]!.evidence.peak).toBe(1);
  });

  it("keeps distant events separate", () => {
    const d = buf(); fill(d, 1000, 1010, 1); fill(d, 20000, 20010, 1);
    expect(detectClipping([d], SR)).toHaveLength(2);
  });

  it("reports per channel", () => {
    const l = buf(); fill(l, 1000, 1100, 1);
    const r = buf(); fill(r, 1000, 1100, -0.995);
    const q = buf();
    const f = detectClipping([l, q, r], SR);
    expect(f.map((x) => x.channel)).toEqual([0, 2]);
    expect(f[1]!.evidence.peak).toBeCloseTo(0.995);
  });

  it("detects events across common chunk boundaries", () => {
    const d = buf(); fill(d, 4090, 4110, 1);
    const f = detectClipping([d], SR);
    expect(f).toHaveLength(1);
    expect(f[0]!.interval.startSeconds).toBeCloseTo(4090 / SR);
    expect(f[0]!.interval.endSeconds).toBeCloseTo(4110 / SR);
  });
});
