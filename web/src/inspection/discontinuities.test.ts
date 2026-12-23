import { describe, expect, it } from "vitest";
import { detectDiscontinuities, JUMP_THRESHOLD } from "./discontinuities";
import type { EditJoin } from "./discontinuities";

const SR = 8000;

/** A mono track of `seconds` whose sample at time `t` is `fill(t)`. */
function track(seconds: number, fill: (t: number) => number): Float32Array {
  const samples = new Float32Array(Math.round(seconds * SR));
  for (let i = 0; i < samples.length; i++) samples[i] = fill(i / SR);
  return samples;
}

/** A join at `atSeconds` in the rendered audio, with the source times either side of the boundary. */
function join(atSeconds: number, id = "join-1", sourceBeforeSeconds = 0.5, sourceAfterSeconds = 1.25): EditJoin {
  return { id, atSeconds, sourceBeforeSeconds, sourceAfterSeconds };
}

describe("detectDiscontinuities", () => {
  describe("without join data", () => {
    it("reports unavailable for null, undefined and empty joins", () => {
      for (const joins of [null, undefined, []]) {
        const result = detectDiscontinuities([track(1, () => 0)], SR, joins);
        expect(result.status).toBe("unavailable");
        expect(result.findings).toEqual([]);
        expect(result.reason).toMatch(/join data/i);
      }
    });

    it("mentions join data even when there is no audio either", () => {
      const result = detectDiscontinuities([], SR, []);
      expect(result.status).toBe("unavailable");
      expect(result.reason).toMatch(/join data/i);
    });
  });

  it("reports unavailable when there are no audio samples", () => {
    const result = detectDiscontinuities([], SR, [join(0.5)]);
    expect(result.status).toBe("unavailable");
    expect(result.findings).toEqual([]);
    expect(result.reason).toBeTruthy();
    const empty = detectDiscontinuities([new Float32Array(0)], SR, [join(0.5)]);
    expect(empty.status).toBe("unavailable");
    expect(empty.findings).toEqual([]);
  });

  it("reports unavailable for an invalid sample rate", () => {
    const result = detectDiscontinuities([track(1, () => 0)], 0, [join(0.5)]);
    expect(result.status).toBe("unavailable");
    expect(result.findings).toEqual([]);
    expect(result.reason).toBeTruthy();
  });

  describe("hard splices", () => {
    it("flags a level step at the join once per affected channel", () => {
      const at = 1;
      const samples = track(2, (t) => (t < at ? 0.1 : 0.5));
      const result = detectDiscontinuities([samples], SR, [join(at, "join-1", 0.75, 1.5)]);
      expect(result.status).toBe("ok");
      expect(result.reason).toBeUndefined();
      expect(result.findings).toHaveLength(1);
      const finding = result.findings[0]!;
      expect(finding.category).toBe("discontinuity");
      expect(finding.joinId).toBe("join-1");
      expect(finding.channel).toBe(0);
      expect(finding.evidence.jump).toBeGreaterThan(JUMP_THRESHOLD);
      expect(finding.evidence.jump).toBeCloseTo(0.4);
      expect(finding.evidence.before).toBeCloseTo(0.1);
      expect(finding.evidence.after).toBeCloseTo(0.5);
      expect(finding.interval.startSeconds).toBeLessThanOrEqual(at);
      expect(finding.interval.endSeconds).toBeGreaterThanOrEqual(at);
      expect(finding.interval.endSeconds - finding.interval.startSeconds).toBeLessThanOrEqual(0.05);
      expect(finding.sourceInterval).toEqual({ startSeconds: 0.75, endSeconds: 1.5 });
    });

    it("flags each affected channel separately", () => {
      const at = 1;
      const stepped = track(2, (t) => (t < at ? 0.1 : 0.5));
      const flat = track(2, () => 0.2);
      const one = detectDiscontinuities([stepped, flat], SR, [join(at)]);
      expect(one.findings).toHaveLength(1);
      expect(one.findings[0]!.channel).toBe(0);
      const both = detectDiscontinuities([stepped, stepped], SR, [join(at)]);
      expect(both.findings.map((f) => f.channel)).toEqual([0, 1]);
    });

    it("does not flag a step below the threshold", () => {
      const at = 1;
      const samples = track(2, (t) => (t < at ? 0.1 : 0.1 + JUMP_THRESHOLD - 0.05));
      const result = detectDiscontinuities([samples], SR, [join(at)]);
      expect(result.status).toBe("ok");
      expect(result.findings).toEqual([]);
    });

    it("reports only one finding per channel even with several jumps in the window", () => {
      const at = 1;
      // a step at the join and another 2 ms later, both inside the examination window
      const samples = track(2, (t) => (t < at ? 0.1 : t < at + 0.002 ? 0.5 : 0.9));
      const result = detectDiscontinuities([samples], SR, [join(at)]);
      expect(result.findings).toHaveLength(1);
      expect(result.findings[0]!.evidence.jump).toBeCloseTo(0.4);
    });

    it("finds a splice when the join time is rounded to the millisecond", () => {
      const rate = 44100;
      const at = 1;
      const stepAt = Math.round(at * rate) + 22; // about half a millisecond later than the declared join time
      const samples = new Float32Array(rate * 2).map((_, i) => (i < stepAt ? 0.1 : 0.5));
      const result = detectDiscontinuities([samples], rate, [join(at)]);
      expect(result.findings).toHaveLength(1);
      expect(result.findings[0]!.evidence.jump).toBeCloseTo(0.4);
    });
  });

  describe("smooth joins", () => {
    it("does not flag a continuous signal across the join", () => {
      const samples = track(2, (t) => 0.4 * Math.sin(2 * Math.PI * 220 * t));
      const result = detectDiscontinuities([samples], SR, [join(1)]);
      expect(result.status).toBe("ok");
      expect(result.findings).toEqual([]);
    });

    it("does not flag a crossfade between two takes", () => {
      const at = 1;
      const fade = 0.02;
      const a = (t: number) => 0.3 * Math.sin(2 * Math.PI * 220 * t);
      const b = (t: number) => 0.3 * Math.sin(2 * Math.PI * 330 * t);
      const samples = track(2, (t) => {
        if (t < at - fade / 2) return a(t);
        if (t > at + fade / 2) return b(t);
        const x = (t - (at - fade / 2)) / fade; // equal-power crossfade around the join
        return a(t) * Math.cos((Math.PI / 2) * x) + b(t) * Math.sin((Math.PI / 2) * x);
      });
      const result = detectDiscontinuities([samples], SR, [join(at)]);
      expect(result.status).toBe("ok");
      expect(result.findings).toEqual([]);
    });

    it("never flags a natural transient away from the joins", () => {
      const samples = track(2, (t) => 0.1 * Math.sin(2 * Math.PI * 220 * t));
      samples[Math.round(1.5 * SR)] = 0.9; // a click halfway between the joins
      const result = detectDiscontinuities([samples], SR, [join(0.5), join(1)]);
      expect(result.status).toBe("ok");
      expect(result.findings).toEqual([]);
    });
  });

  describe("track edges", () => {
    it("does not flag joins at the start or end of the track", () => {
      const samples = track(2, (t) => (t < 1 ? 0.1 : 0.5)); // a step in the middle, not at a join
      const result = detectDiscontinuities([samples], SR, [join(0, "start"), join(2, "end")]);
      expect(result.status).toBe("ok");
      expect(result.findings).toEqual([]);
    });

    it("does not flag a jump at the very end when the join sits at the track end", () => {
      const samples = track(2, () => 0.1);
      samples[samples.length - 1] = 0.9; // a jump into the last sample
      const result = detectDiscontinuities([samples], SR, [join(2)]);
      expect(result.findings).toEqual([]);
    });

    it("does not flag a jump at the very start when the join sits at 0", () => {
      const samples = track(2, () => 0.1);
      samples[0] = 0.9;
      const result = detectDiscontinuities([samples], SR, [join(0)]);
      expect(result.findings).toEqual([]);
    });
  });

  it("examines each declared join only", () => {
    const samples = track(3, (t) => (t < 2 ? 0.1 : 0.5)); // a step at t=2
    const result = detectDiscontinuities([samples], SR, [join(1, "first"), join(2, "second")]);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]!.joinId).toBe("second");
  });

  it("skips joins that cannot be located", () => {
    const samples = track(2, (t) => (t < 1 ? 0.1 : 0.5));
    const result = detectDiscontinuities([samples], SR, [
      { id: "nan", atSeconds: NaN, sourceBeforeSeconds: 0, sourceAfterSeconds: 1 },
      { id: "negative", atSeconds: -1, sourceBeforeSeconds: 0, sourceAfterSeconds: 1 },
      { id: "past", atSeconds: 5, sourceBeforeSeconds: 0, sourceAfterSeconds: 1 },
      join(1, "real"),
    ]);
    expect(result.status).toBe("ok");
    expect(result.findings.map((f) => f.joinId)).toEqual(["real"]);
  });
});
