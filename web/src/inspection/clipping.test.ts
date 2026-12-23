import { describe, expect, it } from "vitest";
import { detectClipping, MIN_HOT_WINDOWS, NEAR_RAIL_LEVEL, WINDOW_SECONDS } from "./clipping";

const RATE = 48000;
const WINDOW = Math.round(WINDOW_SECONDS * RATE); // 480 samples per window at 48 kHz

/** A channel of `seconds` of silence. */
function silence(seconds: number): Float32Array {
  return new Float32Array(Math.round(seconds * RATE));
}

/** `seconds` of a constant level. */
function constant(level: number, seconds: number): Float32Array {
  return new Float32Array(Math.round(seconds * RATE)).fill(level);
}

/** Silence with `level` placed from `from` to `to` seconds. */
function burst(level: number, from: number, to: number, total = 1): Float32Array {
  const out = silence(total);
  out.fill(level, Math.round(from * RATE), Math.round(to * RATE));
  return out;
}

describe("detectClipping", () => {
  it("returns [] for silence and empty channels", () => {
    expect(detectClipping([silence(1)], RATE)).toEqual([]);
    expect(detectClipping([new Float32Array(0)], RATE)).toEqual([]);
    expect(detectClipping([], RATE)).toEqual([]);
  });

  it("detects sustained clipping at the positive rail", () => {
    // 100 ms at full scale: 10 hot windows, well past the 3-window minimum.
    const findings = detectClipping([burst(1, 0.2, 0.3)], RATE);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.category).toBe("clipping");
    expect(findings[0]!.channel).toBe(0);
    expect(findings[0]!.interval.startSeconds).toBeCloseTo(0.2, 5);
    expect(findings[0]!.interval.endSeconds).toBeCloseTo(0.3, 5);
    expect(findings[0]!.evidence.peak).toBe(1);
  });

  it("detects sustained clipping at the negative rail", () => {
    const findings = detectClipping([burst(-1, 0.1, 0.2)], RATE);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.interval.startSeconds).toBeCloseTo(0.1, 5);
    expect(findings[0]!.interval.endSeconds).toBeCloseTo(0.2, 5);
    expect(findings[0]!.evidence.peak).toBe(1);
  });

  it("detects near-rail levels, not only exact full scale", () => {
    const findings = detectClipping([burst(NEAR_RAIL_LEVEL, 0.1, 0.2)], RATE);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.evidence.peak).toBeCloseTo(NEAR_RAIL_LEVEL, 5);
  });

  it("ignores isolated peaks shorter than the minimum sustained duration", () => {
    // A single 10 ms window at the rail: one hot window, below the 3-window minimum.
    expect(detectClipping([burst(1, 0.1, 0.1 + WINDOW_SECONDS)], RATE)).toEqual([]);
    // Two hot windows: still below the minimum.
    expect(detectClipping([burst(1, 0.1, 0.1 + 2 * WINDOW_SECONDS)], RATE)).toEqual([]);
    // A single sample at the rail among silence.
    const spike = silence(1);
    spike[Math.round(0.5 * RATE)] = 1;
    expect(detectClipping([spike], RATE)).toEqual([]);
  });

  it("ignores loud clean audio below the near-rail level", () => {
    // -1 dBFS sustained: loud, but not near the rail.
    const loud = constant(0.89, 1);
    expect(detectClipping([loud], RATE)).toEqual([]);
  });

  it("reports one finding per channel for simultaneous stereo clipping", () => {
    const left = burst(1, 0.2, 0.3);
    const right = burst(-1, 0.2, 0.3);
    const findings = detectClipping([left, right], RATE);
    expect(findings).toHaveLength(2);
    expect(findings.map((f) => f.channel).sort()).toEqual([0, 1]);
    expect(findings.every((f) => f.interval.startSeconds === findings[0]!.interval.startSeconds)).toBe(true);
  });

  it("reports only the clipping channel when just one side clips", () => {
    const left = burst(1, 0.2, 0.3);
    const right = constant(0.5, 1);
    const findings = detectClipping([left, right], RATE);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.channel).toBe(0);
  });

  it("merges hot windows separated by a short clean gap into one event", () => {
    // Two 50 ms clipped stretches 10 ms apart (one clean window): merged into one event.
    const samples = silence(1);
    samples.fill(1, Math.round(0.1 * RATE), Math.round(0.15 * RATE));
    samples.fill(1, Math.round(0.16 * RATE), Math.round(0.21 * RATE));
    const findings = detectClipping([samples], RATE);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.interval.startSeconds).toBeCloseTo(0.1, 5);
    expect(findings[0]!.interval.endSeconds).toBeCloseTo(0.21, 5);
  });

  it("splits events separated by a longer clean gap", () => {
    // Two 50 ms clipped stretches 50 ms apart: two separate events.
    const samples = silence(1);
    samples.fill(1, Math.round(0.1 * RATE), Math.round(0.15 * RATE));
    samples.fill(1, Math.round(0.2 * RATE), Math.round(0.25 * RATE));
    const findings = detectClipping([samples], RATE);
    expect(findings).toHaveLength(2);
    expect(findings[0]!.interval.startSeconds).toBeCloseTo(0.1, 5);
    expect(findings[1]!.interval.startSeconds).toBeCloseTo(0.2, 5);
  });

  it("detects an event spanning a window boundary", () => {
    // Clipping that starts mid-window and ends mid-window still forms one event whose
    // interval covers the whole affected stretch.
    const from = 0.105; // mid-window (windows are 10 ms)
    const to = 0.145;
    const findings = detectClipping([burst(1, from, to)], RATE);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.interval.startSeconds).toBeLessThanOrEqual(from);
    expect(findings[0]!.interval.endSeconds).toBeGreaterThanOrEqual(to);
    expect(findings[0]!.interval.endSeconds - findings[0]!.interval.startSeconds).toBeLessThan(0.1);
  });

  it("reports the peak of the loudest window in the event", () => {
    const samples = silence(1);
    samples.fill(0.995, Math.round(0.1 * RATE), Math.round(0.15 * RATE));
    samples.fill(1, Math.round(0.16 * RATE), Math.round(0.17 * RATE));
    const findings = detectClipping([samples], RATE);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.evidence.peak).toBe(1);
  });

  it("handles a clipping event at the very start and end of the buffer", () => {
    const atStart = detectClipping([burst(1, 0, 0.05)], RATE);
    expect(atStart).toHaveLength(1);
    expect(atStart[0]!.interval.startSeconds).toBe(0);

    const atEnd = detectClipping([burst(1, 0.95, 1)], RATE);
    expect(atEnd).toHaveLength(1);
    expect(atEnd[0]!.interval.endSeconds).toBeCloseTo(1, 5);
  });

  it("requires at least MIN_HOT_WINDOWS consecutive hot windows", () => {
    // Exactly the minimum: 3 windows = 30 ms.
    const exact = burst(1, 0.1, 0.1 + MIN_HOT_WINDOWS * WINDOW_SECONDS);
    expect(detectClipping([exact], RATE)).toHaveLength(1);
    // One window short.
    const short = burst(1, 0.1, 0.1 + (MIN_HOT_WINDOWS - 1) * WINDOW_SECONDS);
    expect(detectClipping([short], RATE)).toEqual([]);
  });

  it("works at other sample rates", () => {
    // 44.1 kHz: window is round(0.01 * 44100) = 441 samples.
    const rate = 44100;
    const samples = new Float32Array(rate);
    samples.fill(1, Math.round(0.1 * rate), Math.round(0.2 * rate));
    const findings = detectClipping([samples], rate);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.interval.startSeconds).toBeCloseTo(0.1, 4);
    expect(findings[0]!.interval.endSeconds).toBeCloseTo(0.2, 4);
  });

  it("does not merge events across channels", () => {
    // Channel 0 clips early, channel 1 clips late: two findings, not one merged event.
    const left = burst(1, 0.1, 0.15);
    const right = burst(1, 0.5, 0.55);
    const findings = detectClipping([left, right], RATE);
    expect(findings).toHaveLength(2);
    const channels = findings.map((f) => f.channel).sort();
    expect(channels).toEqual([0, 1]);
  });

  it("exposes the documented thresholds", () => {
    expect(NEAR_RAIL_LEVEL).toBe(0.99);
    expect(WINDOW_SECONDS).toBe(0.01);
    expect(MIN_HOT_WINDOWS).toBe(3);
    expect(WINDOW).toBe(480);
  });
});
