import { describe, expect, it } from "vitest";
import { detectDiscontinuities, JUMP_THRESHOLD, type EditJoin } from "./discontinuities";

const RATE = 8000;

/** A join at `at` seconds in the rendered audio, with source times either side. */
const join = (id: string, at: number, sourceBefore = at - 0.5, sourceAfter = at + 0.5): EditJoin => ({
  id,
  atSeconds: at,
  sourceBeforeSeconds: sourceBefore,
  sourceAfterSeconds: sourceAfter,
});

/** Silent mono audio of `seconds`, with an optional step of `step` at `at` seconds. */
function track(seconds: number, at?: number, step = 0): Float32Array {
  const samples = new Float32Array(Math.round(seconds * RATE));
  if (at !== undefined && step !== 0) {
    const frame = Math.round(at * RATE);
    for (let i = frame; i < samples.length; i++) samples[i] = step;
  }
  return samples;
}

describe("detectDiscontinuities", () => {
  it("reports unavailable when there is no join data", () => {
    const audio = [track(1)];
    for (const joins of [null, undefined, []]) {
      const result = detectDiscontinuities(audio, RATE, joins);
      expect(result.status).toBe("unavailable");
      expect(result.findings).toEqual([]);
      expect(result.reason).toMatch(/join data/i);
    }
  });

  it("flags a hard splice: a level step at the join", () => {
    const audio = [track(1, 0.5, 0.5)];
    const result = detectDiscontinuities(audio, RATE, [join("j1", 0.5)]);
    expect(result.status).toBe("ok");
    expect(result.findings).toHaveLength(1);
    const finding = result.findings[0]!;
    expect(finding.category).toBe("discontinuity");
    expect(finding.joinId).toBe("j1");
    expect(finding.channel).toBe(0);
    expect(finding.interval.startSeconds).toBeLessThan(0.5);
    expect(finding.interval.endSeconds).toBeGreaterThan(0.5);
    expect(finding.interval.endSeconds - finding.interval.startSeconds).toBeLessThanOrEqual(0.05);
    expect(finding.sourceInterval).toEqual({ startSeconds: 0, endSeconds: 1 });
    expect(finding.evidence.jump).toBeGreaterThan(JUMP_THRESHOLD);
    expect(finding.evidence.before).toBe(0);
    expect(finding.evidence.after).toBe(0.5);
  });

  it("flags once per affected channel", () => {
    const left = track(1, 0.5, 0.5);
    const right = track(1, 0.5, -0.5);
    const result = detectDiscontinuities([left, right], RATE, [join("j1", 0.5)]);
    expect(result.findings).toHaveLength(2);
    expect(result.findings.map((f) => f.channel)).toEqual([0, 1]);
  });

  it("does not flag a smooth fade at the join", () => {
    // A linear ramp across the join: consecutive samples differ by far less than the threshold.
    const samples = new Float32Array(RATE);
    for (let i = 0; i < samples.length; i++) samples[i] = (i / samples.length) * 0.2;
    const result = detectDiscontinuities([samples], RATE, [join("j1", 0.5)]);
    expect(result.status).toBe("ok");
    expect(result.findings).toEqual([]);
  });

  it("does not flag a continuous signal", () => {
    const samples = Float32Array.from({ length: RATE }, (_, i) => Math.sin(i / 10) * 0.5);
    const result = detectDiscontinuities([samples], RATE, [join("j1", 0.5)]);
    expect(result.findings).toEqual([]);
  });

  it("never flags a natural transient away from a join", () => {
    // A click in the middle of the audio, far from the declared join.
    const samples = new Float32Array(RATE);
    samples[100] = 1;
    samples[101] = -1;
    const result = detectDiscontinuities([samples], RATE, [join("j1", 0.5)]);
    expect(result.findings).toEqual([]);
  });

  it("skips joins at the start of the track", () => {
    const audio = [track(1, 0, 0.5)];
    const result = detectDiscontinuities(audio, RATE, [join("j1", 0)]);
    expect(result.findings).toEqual([]);
  });

  it("skips joins at the end of the track", () => {
    const audio = [track(1)];
    const result = detectDiscontinuities(audio, RATE, [join("j1", 1)]);
    expect(result.findings).toEqual([]);
  });

  it("reports every join that jumps, in order", () => {
    const samples = new Float32Array(RATE * 2);
    samples.fill(0.5, RATE); // a step at 1 second
    const joins = [join("j1", 0.5), join("j2", 1), join("j3", 1.5)];
    const result = detectDiscontinuities([samples], RATE, joins);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]!.joinId).toBe("j2");
  });

  it("handles empty audio without flagging", () => {
    const result = detectDiscontinuities([new Float32Array(0)], RATE, [join("j1", 0.5)]);
    expect(result.status).toBe("ok");
    expect(result.findings).toEqual([]);
  });

  it("handles no channels without flagging", () => {
    const result = detectDiscontinuities([], RATE, [join("j1", 0.5)]);
    expect(result.status).toBe("ok");
    expect(result.findings).toEqual([]);
  });
});
