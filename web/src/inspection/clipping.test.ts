import { describe, expect, it } from "vitest";
import { MIN_EVENT_SECONDS, NEAR_RAIL, WINDOW_SECONDS, detectClipping } from "./clipping";

const RATE = 48000;
/** Samples of `seconds` at a constant level. */
const constant = (level: number, seconds: number): Float32Array => new Float32Array(Math.round(seconds * RATE)).fill(level);
/** Silence of `seconds` with `blips` isolated single-sample peaks at the given positions (seconds). */
const withBlips = (seconds: number, blips: number[]): Float32Array => {
  const samples = new Float32Array(Math.round(seconds * RATE));
  for (const at of blips) samples[Math.round(at * RATE)] = 1;
  return samples;
};
/** A sine wave of `seconds` at `amplitude` and `hz`. */
const sine = (amplitude: number, seconds: number, hz = 440): Float32Array =>
  new Float32Array(Math.round(seconds * RATE)).map((_, i) => amplitude * Math.sin((2 * Math.PI * hz * i) / RATE));

describe("detectClipping", () => {
  it("flags sustained clipping at the positive rail", () => {
    const findings = detectClipping([constant(1, 0.1)], RATE);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.category).toBe("clipping");
    expect(findings[0]!.channel).toBe(0);
    expect(findings[0]!.interval.startSeconds).toBeCloseTo(0);
    expect(findings[0]!.interval.endSeconds).toBeCloseTo(0.1);
    expect(findings[0]!.evidence.peak).toBe(1);
  });

  it("flags sustained clipping at the negative rail", () => {
    const findings = detectClipping([constant(-1, 0.1)], RATE);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.evidence.peak).toBe(1);
    expect(findings[0]!.interval.endSeconds).toBeCloseTo(0.1);
  });

  it("flags near-rail levels just under full scale", () => {
    const findings = detectClipping([constant(NEAR_RAIL, 0.1)], RATE);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.evidence.peak).toBeCloseTo(NEAR_RAIL);
  });

  it("ignores isolated peaks", () => {
    // Single-sample spikes, far apart: each marks one window, under the sustained minimum.
    expect(detectClipping([withBlips(2, [0.5, 1.0, 1.5])], RATE)).toEqual([]);
    // A few samples at the rail, still far under MIN_EVENT_SECONDS.
    const short = new Float32Array(Math.round(0.01 * RATE)).fill(1);
    const padded = new Float32Array(RATE);
    padded.set(short, RATE / 2);
    expect(detectClipping([padded], RATE)).toEqual([]);
  });

  it("ignores loud but clean signal below the near-rail level", () => {
    expect(detectClipping([sine(0.95, 1)], RATE)).toEqual([]);
    expect(detectClipping([constant(0.98, 0.5)], RATE)).toEqual([]);
  });

  it("ignores silence and empty channels", () => {
    expect(detectClipping([new Float32Array(RATE)], RATE)).toEqual([]);
    expect(detectClipping([new Float32Array(0)], RATE)).toEqual([]);
    expect(detectClipping([], RATE)).toEqual([]);
  });

  it("reports each clipped channel of a stereo buffer separately", () => {
    const clean = sine(0.5, 0.2);
    const clipped = constant(1, 0.2);
    // Left clipped, right clean.
    const left = detectClipping([clipped, clean], RATE);
    expect(left).toHaveLength(1);
    expect(left[0]!.channel).toBe(0);
    // Right clipped, left clean.
    const right = detectClipping([clean, clipped], RATE);
    expect(right).toHaveLength(1);
    expect(right[0]!.channel).toBe(1);
    // Both clipped at the same time: two findings.
    const both = detectClipping([clipped, constant(-1, 0.2)], RATE);
    expect(both).toHaveLength(2);
    expect(both.map((f) => f.channel).sort()).toEqual([0, 1]);
  });

  it("merges adjacent windows into one event, including across window boundaries", () => {
    // Clipping that starts mid-window and runs over several window boundaries.
    const windowSamples = Math.round(WINDOW_SECONDS * RATE);
    const samples = new Float32Array(RATE);
    const from = Math.round(windowSamples / 2); // half-way into window 0
    const to = from + Math.round(0.05 * RATE); // 50 ms, over 5 windows
    samples.fill(1, from, to);
    const findings = detectClipping([samples], RATE);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.interval.startSeconds).toBeCloseTo(0);
    expect(findings[0]!.interval.endSeconds).toBeCloseTo(to / RATE);
  });

  it("reports two separate events when clipping is interrupted", () => {
    const samples = new Float32Array(RATE);
    samples.fill(1, 0, Math.round(0.05 * RATE)); // 50 ms clipped
    samples.fill(1, Math.round(0.5 * RATE), Math.round(0.55 * RATE)); // another 50 ms, well after
    const findings = detectClipping([samples], RATE);
    expect(findings).toHaveLength(2);
    expect(findings[0]!.interval.endSeconds).toBeLessThan(0.1);
    expect(findings[1]!.interval.startSeconds).toBeGreaterThan(0.4);
  });

  it("drops events shorter than the minimum sustained duration", () => {
    const windowSamples = Math.round(WINDOW_SECONDS * RATE);
    expect(MIN_EVENT_SECONDS / WINDOW_SECONDS).toBeGreaterThan(2);
    // Exactly two windows of clipping: under the three-window minimum.
    const samples = new Float32Array(RATE);
    samples.fill(1, 0, 2 * windowSamples);
    expect(detectClipping([samples], RATE)).toEqual([]);
    // Three windows: at the minimum, reported.
    const enough = new Float32Array(RATE);
    enough.fill(1, 0, 3 * windowSamples);
    expect(detectClipping([enough], RATE)).toHaveLength(1);
  });

  it("reports the peak of the loudest window in the event", () => {
    const samples = constant(0.995, 0.1);
    samples[Math.round(0.05 * RATE)] = 1; // one full-scale sample inside the event
    const findings = detectClipping([samples], RATE);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.evidence.peak).toBe(1);
  });
});
