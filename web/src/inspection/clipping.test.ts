import { describe, expect, it } from "vitest";
import { CLIPPING_WINDOW_SECONDS, NEAR_RAIL_PEAK, detectClipping } from "./clipping";

const RATE = 48000;
/** `seconds` of silence. */
const buffer = (seconds: number) => new Float32Array(Math.round(seconds * RATE));
/** Fills [startSeconds, endSeconds) with `value`; returns the buffer. */
const rail = (b: Float32Array, start: number, end: number, value: number) => {
  b.fill(value, Math.round(start * RATE), Math.round(end * RATE));
  return b;
};
/** A clean sine, loud but below the rail unless `amplitude` says otherwise. */
const sine = (seconds: number, amplitude: number, hz = 440) => {
  const b = buffer(seconds);
  for (let i = 0; i < b.length; i++) b[i] = amplitude * Math.sin((2 * Math.PI * hz * i) / RATE);
  return b;
};

describe("detectClipping", () => {
  it("finds sustained clipping at the positive rail, with peak, duration and channel", () => {
    const findings = detectClipping([rail(buffer(1), 0.2, 0.3, 1)], RATE);
    expect(findings).toHaveLength(1);
    const f = findings[0]!;
    expect(f.category).toBe("clipping");
    expect(f.channel).toBe(0);
    expect(f.interval.startSeconds).toBeCloseTo(0.2, 5);
    expect(f.interval.endSeconds).toBeCloseTo(0.3, 5);
    expect(f.evidence.peak).toBe(1);
    expect(f.evidence.durationSeconds).toBeCloseTo(0.1, 5);
    expect(f.evidence.rail).toBe("positive");
    expect(f.evidence.clippedSamples).toBe(4800);
  });

  it("finds sustained clipping at the negative rail, peak reported as absolute", () => {
    const findings = detectClipping([rail(buffer(1), 0.2, 0.3, -1)], RATE);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.evidence.peak).toBe(1);
    expect(findings[0]!.evidence.rail).toBe("negative");
  });

  it("merges both rails of one continuous event into a single finding", () => {
    const b = rail(rail(buffer(1), 0.2, 0.3, 1), 0.25, 0.3, -1);
    const findings = detectClipping([b], RATE);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.interval.startSeconds).toBeCloseTo(0.2, 5);
    expect(findings[0]!.interval.endSeconds).toBeCloseTo(0.3, 5);
    expect(findings[0]!.evidence.rail).toBe("both");
  });

  it("detects near-rail clipping below full scale, and ignores level just under the threshold", () => {
    const near = detectClipping([rail(buffer(1), 0.2, 0.3, 0.995)], RATE);
    expect(near).toHaveLength(1);
    expect(near[0]!.evidence.peak).toBeCloseTo(0.995, 5);
    expect(detectClipping([rail(buffer(1), 0.2, 0.3, NEAR_RAIL_PEAK - 0.01)], RATE)).toEqual([]);
  });

  it("ignores isolated peaks and bursts shorter than the minimum sustained duration", () => {
    const single = buffer(1);
    single[24000] = 1;
    single[36000] = -1;
    expect(detectClipping([single], RATE)).toEqual([]);
    // A 2 ms burst fills over a tenth of one window but spans less than MIN_CLIPPING_SECONDS.
    expect(detectClipping([rail(buffer(1), 0.5, 0.502, 1)], RATE)).toEqual([]);
    // Isolated peaks in adjacent windows must not merge into an event either.
    const spaced = buffer(1);
    spaced[24000] = 1;
    spaced[24000 + Math.round(CLIPPING_WINDOW_SECONDS * RATE)] = 1;
    expect(detectClipping([spaced], RATE)).toEqual([]);
  });

  it("ignores loud clean controls", () => {
    expect(detectClipping([sine(1, 0.9)], RATE)).toEqual([]);
    expect(detectClipping([sine(1, 0.95)], RATE)).toEqual([]);
    expect(detectClipping([sine(1, 0.9, 50)], RATE)).toEqual([]);
  });

  it("reports one finding per affected channel in stereo", () => {
    const clipped = rail(buffer(1), 0.2, 0.3, 1);
    const clean = sine(1, 0.5);
    const one = detectClipping([clipped, clean], RATE);
    expect(one).toHaveLength(1);
    expect(one[0]!.channel).toBe(0);
    // Simultaneous two-channel clipping yields two findings.
    const two = detectClipping([clipped, rail(buffer(1), 0.2, 0.3, -1)], RATE);
    expect(two.map((f) => f.channel)).toEqual([0, 1]);
    expect(two[1]!.interval.startSeconds).toBeCloseTo(0.2, 5);
  });

  it("merges events spanning window boundaries into one finding", () => {
    // 20 ms of rail starting mid-window, crossing two window edges.
    const findings = detectClipping([rail(buffer(1), 0.005, 0.025, 1)], RATE);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.interval.startSeconds).toBeCloseTo(0.005, 5);
    expect(findings[0]!.interval.endSeconds).toBeCloseTo(0.025, 5);
  });

  it("keeps separated events as separate findings", () => {
    const b = rail(rail(buffer(1), 0.1, 0.2, 1), 0.5, 0.6, 1);
    const findings = detectClipping([b], RATE);
    expect(findings).toHaveLength(2);
    expect(findings[0]!.interval.startSeconds).toBeCloseTo(0.1, 5);
    expect(findings[1]!.interval.startSeconds).toBeCloseTo(0.5, 5);
  });

  it("reports events touching the buffer edges", () => {
    const atStart = detectClipping([rail(buffer(1), 0, 0.05, 1)], RATE);
    expect(atStart).toHaveLength(1);
    expect(atStart[0]!.interval.startSeconds).toBe(0);
    const atEnd = detectClipping([rail(buffer(1), 0.95, 1, 1)], RATE);
    expect(atEnd).toHaveLength(1);
    expect(atEnd[0]!.interval.endSeconds).toBe(1);
  });

  it("returns [] for silence, empty channels and no channels", () => {
    expect(detectClipping([buffer(1)], RATE)).toEqual([]);
    expect(detectClipping([new Float32Array(0)], RATE)).toEqual([]);
    expect(detectClipping([], RATE)).toEqual([]);
  });
});
