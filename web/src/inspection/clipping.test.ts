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

  it("finds positive and negative rail runs", () => {
    const a = buf(); fill(a, 4800, 5280, 1);
    const b = buf(); fill(b, 4800, 5280, -1);
    const pos = detectClipping([a], SR)[0]!;
    const neg = detectClipping([b], SR)[0]!;
    expect(pos.interval).toEqual({ startSeconds: 0.1, endSeconds: 5280 / SR });
    expect(pos.evidence.peak).toBe(1);
    expect(neg.evidence.peak).toBe(1);
  });

  it("ignores isolated peaks", () => {
    const a = buf(); a[100] = 1; a[500] = -1; fill(a, 900, 902, 1);
    expect(detectClipping([a], SR)).toEqual([]);
  });

  it("ignores a loud clean sine below the level", () => {
    const a = buf();
    for (let i = 0; i < a.length; i++) a[i] = 0.95 * Math.sin((2 * Math.PI * 220 * i) / SR);
    expect(detectClipping([a], SR)).toEqual([]);
  });

  it("merges close runs and keeps distant ones apart", () => {
    const a = buf();
    fill(a, 1000, 1100, 1); fill(a, 1150, 1250, 0.995); fill(a, 20000, 20100, 1);
    const f = detectClipping([a], SR);
    expect(f).toHaveLength(2);
    expect(f[0]!.interval.endSeconds).toBe(1250 / SR);
    expect(f[0]!.evidence.peak).toBe(1);
  });

  it("reports each clipped channel separately", () => {
    const l = buf(), r = buf(), q = buf();
    fill(l, 100, 300, 1); fill(r, 100, 300, -1);
    const f = detectClipping([l, q, r], SR);
    expect(f.map((x) => x.channel)).toEqual([0, 2]);
  });

  it("treats an event across a chunk boundary as one", () => {
    const a = buf();
    fill(a, 32768 - 50, 32768 + 50, 1);
    expect(detectClipping([a], SR)).toHaveLength(1);
  });
});
