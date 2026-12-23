import { describe, expect, it } from "vitest";
import { detectClipping, MIN_CLIP_SECONDS, NEAR_RAIL, WINDOW_SECONDS } from "./clipping";

const RATE = 48000;

/** A channel of `seconds` of `fill`, with `clips` ranges (seconds, end exclusive) set to `level`. */
function channel(seconds: number, fill: number, clips: Array<{ start: number; end: number; level: number }>): Float32Array {
  const samples = new Float32Array(Math.round(seconds * RATE)).fill(fill);
  for (const clip of clips) {
    const from = Math.round(clip.start * RATE);
    const to = Math.min(samples.length, Math.round(clip.end * RATE));
    for (let i = from; i < to; i++) samples[i] = clip.level;
  }
  return samples;
}

describe("detectClipping", () => {
  it("returns [] for silence and empty channels", () => {
    expect(detectClipping([], RATE)).toEqual([]);
    expect(detectClipping([new Float32Array(0)], RATE)).toEqual([]);
    expect(detectClipping([new Float32Array(RATE)], RATE)).toEqual([]);
    expect(detectClipping([new Float32Array(RATE), new Float32Array(0)], RATE)).toEqual([]);
  });

  it("detects sustained clipping at the positive rail", () => {
    const samples = channel(1, 0, [{ start: 0.2, end: 0.3, level: 1 }]);
    const findings = detectClipping([samples], RATE);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.category).toBe("clipping");
    expect(findings[0]!.channel).toBe(0);
    expect(findings[0]!.interval.startSeconds).toBeCloseTo(0.2, 3);
    expect(findings[0]!.interval.endSeconds).toBeCloseTo(0.3, 3);
    expect(findings[0]!.evidence.peak).toBe(1);
  });

  it("detects sustained clipping at the negative rail", () => {
    const samples = channel(1, 0, [{ start: 0.5, end: 0.6, level: -1 }]);
    const findings = detectClipping([samples], RATE);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.evidence.peak).toBe(1);
    expect(findings[0]!.interval.startSeconds).toBeCloseTo(0.5, 3);
    expect(findings[0]!.interval.endSeconds).toBeCloseTo(0.6, 3);
  });

  it("detects clipping at the near-rail threshold but not below it", () => {
    const atRail = channel(1, 0, [{ start: 0.1, end: 0.2, level: NEAR_RAIL }]);
    expect(detectClipping([atRail], RATE)).toHaveLength(1);

    const belowRail = channel(1, 0, [{ start: 0.1, end: 0.2, level: NEAR_RAIL - 0.01 }]);
    expect(detectClipping([belowRail], RATE)).toEqual([]);
  });

  it("ignores isolated peaks shorter than the minimum sustained duration", () => {
    // A single sample at full scale: one window at most, under MIN_CLIP_SECONDS.
    const spike = new Float32Array(RATE);
    spike[Math.round(0.5 * RATE)] = 1;
    expect(detectClipping([spike], RATE)).toEqual([]);

    // A click a few samples wide, still under MIN_CLIP_SECONDS.
    const click = channel(1, 0, [{ start: 0.5, end: 0.5 + MIN_CLIP_SECONDS / 2, level: 1 }]);
    expect(detectClipping([click], RATE)).toEqual([]);
  });

  it("ignores loud clean audio that stays below the near-rail level", () => {
    const loud = channel(1, 0, [{ start: 0, end: 1, level: 0.95 }]);
    expect(detectClipping([loud], RATE)).toEqual([]);

    const sine = new Float32Array(RATE).map((_, i) => 0.98 * Math.sin((2 * Math.PI * 440 * i) / RATE));
    expect(detectClipping([sine], RATE)).toEqual([]);
  });

  it("merges adjacent affected windows into one event", () => {
    // Clipping runs across several consecutive windows without a clean gap.
    const samples = channel(1, 0, [{ start: 0.1, end: 0.1 + 5 * WINDOW_SECONDS, level: 1 }]);
    const findings = detectClipping([samples], RATE);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.interval.endSeconds - findings[0]!.interval.startSeconds).toBeCloseTo(5 * WINDOW_SECONDS, 3);
  });

  it("reports separate events when a clean gap separates them", () => {
    const samples = channel(1, 0, [
      { start: 0.1, end: 0.1 + 3 * WINDOW_SECONDS, level: 1 },
      { start: 0.5, end: 0.5 + 3 * WINDOW_SECONDS, level: -1 },
    ]);
    const findings = detectClipping([samples], RATE);
    expect(findings).toHaveLength(2);
    expect(findings[0]!.interval.startSeconds).toBeCloseTo(0.1, 3);
    expect(findings[1]!.interval.startSeconds).toBeCloseTo(0.5, 3);
  });

  it("detects an event spanning a window boundary as one finding", () => {
    // Clipping starts mid-window and continues into the next windows.
    const start = 2.5 * WINDOW_SECONDS; // halfway through window 2
    const samples = channel(1, 0, [{ start, end: start + 4 * WINDOW_SECONDS, level: 1 }]);
    const findings = detectClipping([samples], RATE);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.interval.startSeconds).toBeCloseTo(2 * WINDOW_SECONDS, 3);
    expect(findings[0]!.interval.endSeconds).toBeCloseTo(7 * WINDOW_SECONDS, 3);
  });

  it("reports one finding per channel for simultaneous stereo clipping", () => {
    const left = channel(1, 0, [{ start: 0.2, end: 0.3, level: 1 }]);
    const right = channel(1, 0, [{ start: 0.2, end: 0.3, level: -1 }]);
    const findings = detectClipping([left, right], RATE);
    expect(findings).toHaveLength(2);
    expect(findings.map((f) => f.channel).sort()).toEqual([0, 1]);
    expect(findings.every((f) => f.interval.startSeconds === findings[0]!.interval.startSeconds)).toBe(true);
  });

  it("reports only the affected channel in stereo", () => {
    const left = channel(1, 0, [{ start: 0.2, end: 0.3, level: 1 }]);
    const right = channel(1, 0.5, []); // clean channel at moderate level
    const findings = detectClipping([left, right], RATE);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.channel).toBe(0);
  });

  it("reports the peak of the merged event, not just the first window", () => {
    const samples = channel(1, 0, [
      { start: 0.1, end: 0.1 + 2 * WINDOW_SECONDS, level: 0.995 },
      { start: 0.1 + 2 * WINDOW_SECONDS, end: 0.1 + 4 * WINDOW_SECONDS, level: 1 },
    ]);
    const findings = detectClipping([samples], RATE);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.evidence.peak).toBe(1);
  });

  it("handles clipping at the very start and end of the buffer", () => {
    const atStart = channel(1, 0, [{ start: 0, end: 0.05, level: 1 }]);
    const findingsStart = detectClipping([atStart], RATE);
    expect(findingsStart).toHaveLength(1);
    expect(findingsStart[0]!.interval.startSeconds).toBe(0);

    const atEnd = channel(1, 0, [{ start: 0.95, end: 1, level: -1 }]);
    const findingsEnd = detectClipping([atEnd], RATE);
    expect(findingsEnd).toHaveLength(1);
    expect(findingsEnd[0]!.interval.endSeconds).toBeCloseTo(1, 3);
  });
});
