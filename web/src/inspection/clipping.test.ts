import { describe, expect, it } from "vitest";
import { detectClipping } from "./clipping";

const SR = 48000;
const sine = (n: number, freq: number, amp: number, offset = 0) =>
  Float32Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * freq * (i + offset)) / SR));
const clipped = (n: number, freq: number, gain: number) =>
  Float32Array.from(sine(n, freq, gain), (v) => Math.max(-1, Math.min(1, v)));

describe("detectClipping", () => {
  it("returns [] for silence and empty channels", () => {
    expect(detectClipping([new Float32Array(SR)], SR)).toEqual([]);
    expect(detectClipping([new Float32Array(0)], SR)).toEqual([]);
    expect(detectClipping([], SR)).toEqual([]);
  });

  it("flags a sustained positive rail run with peak and interval", () => {
    const d = new Float32Array(SR);
    d.fill(1, 4800, 5280);
    const f = detectClipping([d], SR);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ category: "clipping", channel: 0, evidence: { peak: 1 } });
    expect(f[0]!.interval.startSeconds).toBeCloseTo(0.1);
    expect(f[0]!.interval.endSeconds).toBeCloseTo(0.11);
  });

  it("flags the negative rail", () => {
    const d = new Float32Array(SR);
    d.fill(-1, 100, 300);
    const f = detectClipping([d], SR);
    expect(f).toHaveLength(1);
    expect(f[0]!.evidence.peak).toBe(1);
  });

  it("ignores isolated peaks", () => {
    const d = new Float32Array(SR);
    d[1000] = 1;
    d[5000] = -1;
    d.fill(1, 9000, 9002);
    expect(detectClipping([d], SR)).toEqual([]);
  });

  it("ignores loud clean tones that touch full scale", () => {
    expect(detectClipping([sine(SR, 100, 1)], SR)).toEqual([]);
    expect(detectClipping([sine(SR, 440, 0.98)], SR)).toEqual([]);
  });

  it("merges a clipped waveform into one event and reports each channel", () => {
    const a = clipped(SR / 5, 100, 3);
    const b = new Float32Array(SR / 5);
    const f = detectClipping([a, b, a], SR);
    expect(f.map((x) => x.channel)).toEqual([0, 2]);
    expect(f[0]!.interval.endSeconds).toBeGreaterThan(0.15);
  });

  it("keeps separated events apart", () => {
    const d = new Float32Array(SR);
    d.fill(1, 1000, 1200);
    d.fill(-1, 20000, 20200);
    expect(detectClipping([d], SR)).toHaveLength(2);
  });

  it("finds an event spanning a chunk boundary as one", () => {
    const d = new Float32Array(SR);
    d.fill(1, 4000, 4400); // straddles a 4096-sample boundary
    const f = detectClipping([d], SR);
    expect(f).toHaveLength(1);
    expect(f[0]!.interval.startSeconds).toBeCloseTo(4000 / SR);
    expect(f[0]!.interval.endSeconds).toBeCloseTo(4400 / SR);
  });
});
