import { describe, expect, it } from "vitest";
import { detectDiscontinuities, type EditJoin } from "./discontinuities";

const RATE = 1000; // 1 kHz: one sample per millisecond, easy to reason about

/** A constant signal: no discontinuity anywhere. */
function constant(value: number, frames: number): Float32Array {
  return new Float32Array(frames).fill(value);
}

/** A ramp from `from` to `to` over `frames` samples: smooth, no step. */
function ramp(from: number, to: number, frames: number): Float32Array {
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) out[i] = from + ((to - from) * i) / (frames - 1);
  return out;
}

/** A signal that is `before` up to `at`, then `after` from `at` on: a hard splice at `at`. */
function splice(before: number, after: number, at: number, frames: number): Float32Array {
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) out[i] = i < at ? before : after;
  return out;
}

const join = (id: string, atSeconds: number, sourceBeforeSeconds = 0, sourceAfterSeconds = 0): EditJoin => ({
  id, atSeconds, sourceBeforeSeconds, sourceAfterSeconds,
});

describe("detectDiscontinuities", () => {
  describe("no join data", () => {
    it("is unavailable for null, undefined and an empty list, with a reason mentioning join data", () => {
      const audio = [constant(0.5, 1000)];
      for (const joins of [null, undefined, []]) {
        const result = detectDiscontinuities(audio, RATE, joins);
        expect(result.status).toBe("unavailable");
        expect(result.findings).toEqual([]);
        expect(result.reason).toMatch(/join data/i);
      }
    });
  });

  describe("hard splice", () => {
    it("flags a step larger than the threshold, once per affected channel", () => {
      const audio = [splice(0.1, 0.9, 500, 1000), splice(-0.8, 0.2, 500, 1000)];
      const result = detectDiscontinuities(audio, RATE, [join("j1", 0.5, 1.0, 2.0)]);
      expect(result.status).toBe("ok");
      expect(result.findings).toHaveLength(2);
      const [f0, f1] = result.findings;
      expect(f0).toMatchObject({ category: "discontinuity", joinId: "j1", channel: 0 });
      expect(f0!.evidence.jump).toBeCloseTo(0.8);
      expect(f0!.evidence.before).toBeCloseTo(0.1);
      expect(f0!.evidence.after).toBeCloseTo(0.9);
      expect(f1!.channel).toBe(1);
      expect(f1!.evidence.jump).toBeCloseTo(1.0);
    });

    it("maps the finding back to the source boundary", () => {
      const audio = [splice(0, 1, 500, 1000)];
      const result = detectDiscontinuities(audio, RATE, [join("j1", 0.5, 12.34, 12.56)]);
      const finding = result.findings[0]!;
      expect(finding.sourceInterval).toEqual({ startSeconds: 12.34, endSeconds: 12.56 });
    });

    it("reports an interval that contains the join and is at most 0.05 s wide", () => {
      const audio = [splice(0, 1, 500, 1000)];
      const result = detectDiscontinuities(audio, RATE, [join("j1", 0.5)]);
      const { interval } = result.findings[0]!;
      expect(interval.startSeconds).toBeLessThanOrEqual(0.5);
      expect(interval.endSeconds).toBeGreaterThanOrEqual(0.5);
      expect(interval.endSeconds - interval.startSeconds).toBeLessThanOrEqual(0.05);
    });

    it("flags only the channels whose step exceeds the threshold", () => {
      const audio = [splice(0.1, 0.9, 500, 1000), constant(0.5, 1000)];
      const result = detectDiscontinuities(audio, RATE, [join("j1", 0.5)]);
      expect(result.findings).toHaveLength(1);
      expect(result.findings[0]!.channel).toBe(0);
    });

    it("does not flag a step just under the threshold", () => {
      const audio = [splice(0.1, 0.3, 500, 1000)]; // jump 0.2
      const result = detectDiscontinuities(audio, RATE, [join("j1", 0.5)]);
      expect(result.status).toBe("ok");
      expect(result.findings).toEqual([]);
    });
  });

  describe("smooth and continuous signals", () => {
    it("does not flag a smooth fade", () => {
      const audio = [ramp(0, 1, 1000)];
      const result = detectDiscontinuities(audio, RATE, [join("j1", 0.5)]);
      expect(result.status).toBe("ok");
      expect(result.findings).toEqual([]);
    });

    it("does not flag a continuous signal", () => {
      const audio = [constant(0.5, 1000)];
      const result = detectDiscontinuities(audio, RATE, [join("j1", 0.5)]);
      expect(result.status).toBe("ok");
      expect(result.findings).toEqual([]);
    });
  });

  describe("scope", () => {
    it("ignores a natural transient away from any join", () => {
      const audio = [splice(0, 1, 100, 1000)]; // a step at sample 100, but the join is at 500
      const result = detectDiscontinuities(audio, RATE, [join("j1", 0.5)]);
      expect(result.status).toBe("ok");
      expect(result.findings).toEqual([]);
    });

    it("examines every declared join", () => {
      // Steps at 200 (0 -> 0.5) and 800 (0.5 -> 1), both above the threshold.
      const stepped = new Float32Array(1000);
      for (let i = 0; i < 1000; i++) stepped[i] = i < 200 ? 0 : i < 800 ? 0.5 : 1;
      const result = detectDiscontinuities([stepped], RATE, [join("j1", 0.2), join("j2", 0.8)]);
      expect(result.findings.map((f) => f.joinId)).toEqual(["j1", "j2"]);
    });
  });

  describe("track edges", () => {
    it("does not flag a join at the start of the track", () => {
      const audio = [splice(0.9, 0.1, 0, 1000)]; // step at sample 0: the first sample differs from "before"
      const result = detectDiscontinuities(audio, RATE, [join("j1", 0)]);
      expect(result.status).toBe("ok");
      expect(result.findings).toEqual([]);
    });

    it("does not flag a join at the end of the track", () => {
      const audio = [splice(0.1, 0.9, 1000, 1000)]; // step exactly at the end: no sample after it
      const result = detectDiscontinuities(audio, RATE, [join("j1", 1)]);
      expect(result.status).toBe("ok");
      expect(result.findings).toEqual([]);
    });

    it("does not flag a join past the end of the track", () => {
      const audio = [constant(0.5, 1000)];
      const result = detectDiscontinuities(audio, RATE, [join("j1", 2)]);
      expect(result.status).toBe("ok");
      expect(result.findings).toEqual([]);
    });
  });

  describe("multiple joins and channels", () => {
    it("flags each affected join and channel independently", () => {
      const stepped = new Float32Array(1000);
      for (let i = 0; i < 1000; i++) stepped[i] = i < 200 ? 0 : i < 800 ? 0.5 : 1;
      const other = constant(0.5, 1000);
      const result = detectDiscontinuities([stepped, other], RATE, [join("j1", 0.2), join("j2", 0.8)]);
      expect(result.findings).toHaveLength(2);
      expect(result.findings.map((f) => [f.joinId, f.channel])).toEqual([["j1", 0], ["j2", 0]]);
    });
  });
});
