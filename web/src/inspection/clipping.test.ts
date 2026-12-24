import { describe, expect, it } from "vitest";
import { detectClipping } from "./clipping";

const SR = 48000;
const sine = (n: number, amp: number, hz = 440) => Float32Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * hz * i) / SR));
const fill = (a: Float32Array, from: number, to: number, v: number) => a.fill(v, from, to);

describe("detectClipping", () => {
  it("returns nothing for silence and empty channels", () => {
    expect(detectClipping([new Float32Array(SR)], SR)).toEqual([]);
    expect(detectClipping([new Float32Array(0)], SR)).toEqual([]);
    expect(detectClipping([], SR)).toEqual([]);
  });

  it("flags positive and negative rails", () => {
    const pos = sine(SR, 0.3); fill(pos, 1000, 1200, 1);
    const neg = sine(SR, 0.3); fill(neg, 2400, 2600, -1);
    const [p] = detectClipping([pos], SR);
    expect(p!).toMatchObject({ category: "clipping", channel: 0, evidence: { peak: 1 } });
    expect(p!.interval).toEqual({ startSeconds: 1000 / SR, endSeconds: 1200 / SR });
    const [n] = detectClipping([neg], SR);
    expect(n!.evidence.peak).toBe(1);
    expect(n!.interval.startSeconds).toBe(2400 / SR);
  });

  it("ignores isolated peaks and short spikes", () => {
    const a = sine(SR, 0.3); a[500] = 1; fill(a, 900, 902, -1);
    expect(detectClipping([a], SR)).toEqual([]);
  });

  it("ignores loud clean audio, including a full-scale sine", () => {
    expect(detectClipping([sine(SR, 0.98)], SR)).toEqual([]);
    expect(detectClipping([sine(SR, 1, 100)], SR)).toEqual([]);
  });

  it("merges nearby runs into one event", () => {
    const a = sine(SR, 0.3); fill(a, 1000, 1100, 1); fill(a, 1200, 1300, -1);
    const f = detectClipping([a], SR);
    expect(f).toHaveLength(1);
    expect(f[0]!.interval).toEqual({ startSeconds: 1000 / SR, endSeconds: 1300 / SR });
  });

  it("keeps distant events separate", () => {
    const a = sine(SR, 0.3); fill(a, 1000, 1100, 1); fill(a, 20000, 20100, 1);
    expect(detectClipping([a], SR)).toHaveLength(2);
  });

  it("reports each stereo channel separately", () => {
    const l = sine(SR, 0.3); const r = sine(SR, 0.3);
    fill(l, 1000, 1100, 1); fill(r, 1000, 1100, -0.9995);
    const f = detectClipping([l, r], SR);
    expect(f.map((x) => x.channel)).toEqual([0, 1]);
    expect(f[1]!.evidence.peak).toBeCloseTo(0.9995);
    const onlyR = detectClipping([sine(SR, 0.3), r], SR);
    expect(onlyR.map((x) => x.channel)).toEqual([1]);
  });

  it("detects events spanning typical chunk boundaries as one", () => {
    const a = sine(SR * 2, 0.3); fill(a, 4096 - 100, 4096 + 100, 1);
    const f = detectClipping([a], SR);
    expect(f).toHaveLength(1);
    expect(f[0]!.interval.endSeconds - f[0]!.interval.startSeconds).toBeCloseTo(200 / SR);
  });
});
