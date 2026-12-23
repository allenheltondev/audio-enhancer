import { describe, expect, it } from "vitest";
import { detectDiscontinuities, type EditJoin } from "./discontinuities";

const SR = 44100;

/** A sine as samples. */
function tone(seconds: number, { freq = 220, amp = 0.2, offset = 0 } = {}): Float32Array {
  return Float32Array.from({ length: Math.round(seconds * SR) }, (_, i) => offset + amp * Math.sin((2 * Math.PI * freq * i) / SR));
}

/** Joins `a` and `b` end to end: the join is at `a.length` samples. */
function splice(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/** A linear crossfade of `seconds` between the end of `a` and the start of `b`, with `b` starting where it ends. */
function crossfade(a: Float32Array, b: Float32Array, seconds: number): Float32Array {
  const n = Math.round(seconds * SR);
  const head = a.subarray(0, a.length - n);
  const tail = a.subarray(a.length - n);
  const mixed = Float32Array.from({ length: n }, (_, i) => {
    const g = (i + 1) / (n + 1);
    return (1 - g) * tail[i]! + g * b[i]!;
  });
  return splice(splice(head, mixed), b.subarray(n));
}

/** A join at `seconds` in the rendered audio, with source times that just bracket it. */
function join(id: string, seconds: number): EditJoin {
  return { id, atSeconds: seconds, sourceBeforeSeconds: seconds + 10, sourceAfterSeconds: seconds + 12 };
}

describe("detectDiscontinuities: joins that need no data", () => {
  it("reports unavailable for null, undefined or no joins, with a reason that mentions join data", () => {
    const audio = [tone(1)];
    for (const joins of [null, undefined, []]) {
      const result = detectDiscontinuities(audio, SR, joins);
      expect(result.status).toBe("unavailable");
      expect(result.findings).toEqual([]);
      expect(result.reason).toMatch(/join data/i);
    }
  });
  it("reports unavailable when there is no audio or no sample rate", () => {
    expect(detectDiscontinuities([], SR, [join("a", 0.5)]).status).toBe("unavailable");
    expect(detectDiscontinuities([tone(1)], 0, [join("a", 0.5)]).status).toBe("unavailable");
  });
});

describe("detectDiscontinuities: hard splices", () => {
  it("flags a hard level step at its join, once per channel, with the jump and the samples either side", () => {
    // Left at offset 0.2 and right at offset 0.6 (a level step of about 0.4), tone of amplitude 0.2 on both sides.
    const left = tone(1, { offset: 0.2 });
    const right = tone(1, { offset: 0.6 });
    const audio = splice(left, right);
    const at = left.length / SR;
    const result = detectDiscontinuities([audio], SR, [join("cut-1", at)]);

    expect(result.status).toBe("ok");
    expect(result.findings).toHaveLength(1);
    const [finding] = result.findings;
    expect(finding!.category).toBe("discontinuity");
    expect(finding!.joinId).toBe("cut-1");
    expect(finding!.channel).toBe(0);
    expect(finding!.evidence.jump).toBeCloseTo(0.4, 1);
    expect(finding!.evidence.before).toBeCloseTo(left[left.length - 1]!, 5);
    expect(finding!.evidence.after).toBeCloseTo(right[0]!, 5);
    expect(finding!.sourceInterval).toEqual({ startSeconds: at + 10, endSeconds: at + 12 });
  });

  it("flags a join in each channel that splices, and leaves a clean channel alone", () => {
    const left = tone(1, { offset: 0.2 });
    const right = tone(1, { offset: 0.6 });
    const clean = tone(2, { freq: 330 });
    const at = left.length / SR;
    const result = detectDiscontinuities([clean, splice(left, right)], SR, [join("cut", at)]);
    expect(result.findings.map((f) => f.channel)).toEqual([1]);
  });

  it("flags once per channel when both channels splice at the same join", () => {
    const left = tone(1, { offset: 0.2 });
    const right = tone(1, { offset: 0.6 });
    const at = left.length / SR;
    const spliced = splice(left, right);
    const result = detectDiscontinuities([spliced, spliced], SR, [join("cut", at)]);
    expect(result.findings.map((f) => f.channel)).toEqual([0, 1]);
    expect(result.findings.every((f) => f.joinId === "cut")).toBe(true);
  });

  it("gives an interval that contains the join and is at most 0.05 s wide", () => {
    const left = tone(1, { offset: 0.2 });
    const right = tone(1, { offset: 0.6 });
    const at = left.length / SR;
    const [finding] = detectDiscontinuities([splice(left, right)], SR, [join("cut", at)]).findings;
    expect(finding!.interval.startSeconds).toBeLessThanOrEqual(at);
    expect(finding!.interval.endSeconds).toBeGreaterThanOrEqual(at);
    expect(finding!.interval.endSeconds - finding!.interval.startSeconds).toBeLessThanOrEqual(0.05);
  });

  it("does not flag a step below the jump threshold", () => {
    const left = tone(1, { offset: 0.2 });
    const right = tone(1, { offset: 0.2 + 0.15 });
    const at = left.length / SR;
    expect(detectDiscontinuities([splice(left, right)], SR, [join("cut", at)]).findings).toEqual([]);
  });
});

describe("detectDiscontinuities: smooth fades and continuous signals", () => {
  it("does not flag a continuous tone at a declared join", () => {
    const audio = tone(2, { amp: 0.8, freq: 440 });
    const result = detectDiscontinuities([audio], SR, [join("a", 1)]);
    expect(result).toEqual({ status: "ok", findings: [] });
  });

  it("does not flag a 10 ms crossfade between two loud tones", () => {
    const a = tone(1, { amp: 0.8, freq: 440 });
    const b = tone(1, { amp: 0.8, freq: 660 });
    const audio = crossfade(a, b, 0.01);
    const at = a.length / SR - 0.005;
    expect(detectDiscontinuities([audio], SR, [join("fade", at)]).findings).toEqual([]);
  });

  it("does not flag a fade in from silence", () => {
    const fadeIn = Float32Array.from(tone(0.5, { amp: 0.8, freq: 440 }), (v, i) => v * Math.min(1, i / (0.01 * SR)));
    const audio = splice(new Float32Array(SR / 2), fadeIn);
    expect(detectDiscontinuities([audio], SR, [join("fade", 0.5)]).findings).toEqual([]);
  });
});

describe("detectDiscontinuities: where the check looks", () => {
  it("ignores a hard transient away from every join", () => {
    const audio = tone(1);
    audio[Math.round(0.5 * SR)] = 0.9; // a click, far from the join at 0.2 s
    expect(detectDiscontinuities([audio], SR, [join("a", 0.2)]).findings).toEqual([]);
  });

  it("ignores a transient just outside the join's examined window", () => {
    const audio = tone(1);
    audio[Math.round(0.2 * SR) + Math.round(0.03 * SR)] = 0.9; // 30 ms after the join
    expect(detectDiscontinuities([audio], SR, [join("a", 0.2)]).findings).toEqual([]);
  });

  it("does not flag joins at the start or end of the track", () => {
    const left = tone(1, { offset: 0.2 });
    const right = tone(1, { offset: 0.6 });
    const audio = splice(left, right);
    const end = audio.length / SR;
    const result = detectDiscontinuities([audio], SR, [join("start", 0), join("end", end)]);
    expect(result).toEqual({ status: "ok", findings: [] });
  });

  it("reports ok with no findings when every join is at an edge", () => {
    const audio = tone(1, { offset: 0.2 });
    audio[0] = 0.9;
    expect(detectDiscontinuities([audio], SR, [join("start", 0)]).status).toBe("ok");
  });

  it("maps each join to its own findings, in join order", () => {
    const first = tone(1, { offset: 0.2 });
    const second = tone(1, { offset: 0.6 });
    const third = tone(1, { offset: -0.4 });
    const audio = splice(splice(first, second), third);
    const a = first.length / SR;
    const b = (first.length + second.length) / SR;
    const result = detectDiscontinuities([audio], SR, [join("b", b), join("a", a)]);
    expect(result.findings.map((f) => f.joinId)).toEqual(["b", "a"]);
    expect(result.findings[0]!.evidence.jump).toBeCloseTo(1, 1);
  });
});
