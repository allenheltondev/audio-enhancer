import { describe, expect, it } from "vitest";
import { JUMP_THRESHOLD, detectDiscontinuities, type EditJoin } from "./discontinuities";

const RATE = 48_000;

/** A track of `seconds` of samples from `value(index)`. */
function track(seconds: number, value: (i: number) => number, rate = RATE): Float32Array {
  const samples = new Float32Array(Math.round(seconds * rate));
  for (let i = 0; i < samples.length; i++) samples[i] = value(i);
  return samples;
}

/** A sine at `hz` with amplitude `amp`, as a function of sample index. */
const sine = (hz: number, amp: number, rate = RATE) => (i: number) => amp * Math.sin((2 * Math.PI * hz * i) / rate);

/** A join declared at `atSeconds` with the source times either side of it. */
function join(id: string, atSeconds: number, sourceBeforeSeconds = atSeconds + 10, sourceAfterSeconds = atSeconds + 20): EditJoin {
  return { id, atSeconds, sourceBeforeSeconds, sourceAfterSeconds };
}

/** Sample index of a time, as the detector rounds it. */
const at = (seconds: number, rate = RATE) => Math.round(seconds * rate);

/** A hard splice: `before` up to the join's sample, `after` from it on. */
function hardSplice(seconds: number, before: number, after: number, total = 2): Float32Array {
  const cut = at(seconds);
  return track(total, (i) => (i < cut ? before : after));
}

describe("no join data", () => {
  it.each([
    ["undefined", undefined],
    ["null", null],
    ["an empty list", []],
  ])("is unavailable for %s, with a reason about join data and no findings", (_, joins) => {
    const report = detectDiscontinuities([track(1, () => 0)], RATE, joins);
    expect(report.status).toBe("unavailable");
    expect(report.reason).toMatch(/join data/i);
    expect(report.findings).toEqual([]);
  });

  it("is unavailable when there is no audio to check the joins against", () => {
    const report = detectDiscontinuities([], RATE, [join("a", 0.5)]);
    expect(report.status).toBe("unavailable");
    expect(report.reason).toBeTruthy();
    expect(report.findings).toEqual([]);
  });
});

describe("hard splices", () => {
  it("flags a level step at a join, with the join's interval and source times", () => {
    const channels = [hardSplice(0.5, 0.2, 0.6)];
    const report = detectDiscontinuities(channels, RATE, [join("j1", 0.5, 3, 7)]);
    expect(report.status).toBe("ok");
    expect(report.findings).toHaveLength(1);
    const [finding] = report.findings;
    expect(finding).toMatchObject({
      category: "discontinuity",
      joinId: "j1",
      channel: 0,
      sourceInterval: { startSeconds: 3, endSeconds: 7 },
    });
    expect(finding!.interval.startSeconds).toBeLessThanOrEqual(0.5);
    expect(finding!.interval.endSeconds).toBeGreaterThanOrEqual(0.5);
    expect(finding!.interval.endSeconds - finding!.interval.startSeconds).toBeLessThanOrEqual(0.05);
    expect(finding!.evidence.jump).toBeCloseTo(0.4, 5);
    expect(finding!.evidence.before).toBeCloseTo(0.2, 5);
    expect(finding!.evidence.after).toBeCloseTo(0.6, 5);
  });

  it("flags once per affected channel, and only the channel that splices", () => {
    const both = detectDiscontinuities([hardSplice(0.5, 0, 0.9), hardSplice(0.5, 0, -0.9)], RATE, [join("j", 0.5)]);
    expect(both.findings.map((f) => f.channel)).toEqual([0, 1]);

    const one = detectDiscontinuities([hardSplice(0.5, 0, 0.9), track(2, () => 0.1)], RATE, [join("j", 0.5)]);
    expect(one.findings.map((f) => [f.joinId, f.channel])).toEqual([["j", 0]]);
  });

  it("flags a step whose sample lands a little off the stated join time", () => {
    // The step is 1 ms after the declared time, which rounding of join times can produce.
    const channels = [hardSplice(0.5 + 0.001, 0, 0.5)];
    const report = detectDiscontinuities(channels, RATE, [join("j", 0.5)]);
    expect(report.findings).toHaveLength(1);
  });

  it("reports the largest step once when several pass the threshold near one join", () => {
    const cut = at(0.5);
    const channels = [track(2, (i) => (i === cut - 5 ? 0.5 : i === cut ? 0.9 : 0))];
    const report = detectDiscontinuities(channels, RATE, [join("j", 0.5)]);
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]!.evidence.jump).toBeGreaterThanOrEqual(0.9 - 1e-6);
  });

  it("uses the sample rate to place the join", () => {
    // At 44.1 kHz the splice is at sample 55125; a detector using 48 kHz would look at 60000 instead.
    const rate = 44_100;
    const cut = at(1.25, rate);
    const report = detectDiscontinuities([track(2.5, (i) => (i < cut ? -0.4 : 0.4), rate)], rate, [join("j", 1.25)]);
    expect(report.findings).toHaveLength(1);
  });
});

describe("what does not flag", () => {
  it("ignores a step of exactly the threshold or less, and flags just above it", () => {
    const below = detectDiscontinuities([hardSplice(0.5, 0, JUMP_THRESHOLD - 0.01)], RATE, [join("j", 0.5)]);
    expect(below.findings).toEqual([]);
    const above = detectDiscontinuities([hardSplice(0.5, 0, JUMP_THRESHOLD + 0.01)], RATE, [join("j", 0.5)]);
    expect(above.findings).toHaveLength(1);
  });

  it("does not flag a smooth equal-power crossfade across a join", () => {
    // Two different phases of the same tone, crossfaded over 10 ms centered on the join, as the
    // renderer does.
    const join0 = 0.5;
    const half = 0.005 * RATE;
    const centre = at(join0);
    const a = sine(440, 0.5);
    const b = (i: number) => 0.5 * Math.sin((2 * Math.PI * 440 * i) / RATE + 1.3);
    const channels = [track(1, (i) => {
      const t = (i - centre + half) / (2 * half); // 0 at the fade's start, 1 at its end
      if (t <= 0) return a(i);
      if (t >= 1) return b(i);
      const gainA = Math.cos((t * Math.PI) / 2);
      const gainB = Math.sin((t * Math.PI) / 2);
      return gainA * a(i) + gainB * b(i);
    })];
    const report = detectDiscontinuities(channels, RATE, [join("j", join0)]);
    expect(report.status).toBe("ok");
    expect(report.findings).toEqual([]);
  });

  it("does not flag continuous signal at a join", () => {
    const report = detectDiscontinuities([track(1, sine(220, 0.8))], RATE, [join("j", 0.5)]);
    expect(report.status).toBe("ok");
    expect(report.findings).toEqual([]);
  });

  it("does not flag a sharp transient away from every join", () => {
    // A click far from the join; the join itself sits on a smooth signal.
    const clickAt = at(0.2);
    const channels = [track(1, (i) => (i === clickAt ? 0.95 : i === clickAt + 1 ? -0.95 : 0.1))];
    const report = detectDiscontinuities(channels, RATE, [join("j", 0.7)]);
    expect(report.status).toBe("ok");
    expect(report.findings).toEqual([]);
  });

  it("does not flag joins at the track's start or end", () => {
    // Steps right at the first and last samples, where the joins are declared.
    const channels = [track(1, (i) => (i === 0 ? 0.9 : i === RATE - 1 ? -0.9 : 0))];
    const report = detectDiscontinuities(channels, RATE, [join("start", 0), join("end", 1)]);
    expect(report.status).toBe("ok");
    expect(report.findings).toEqual([]);
  });

  it("reports ok with no findings when every join is clean", () => {
    const channels = [track(2, sine(200, 0.5))];
    const report = detectDiscontinuities(channels, RATE, [join("a", 0.5), join("b", 1.5)]);
    expect(report).toEqual({ status: "ok", findings: [] });
  });
});

describe("several joins", () => {
  it("flags only the joins that splice", () => {
    // A hard splice at 1 s (0.1 to 0.7), then a continuous slow wobble from there on.
    const channels = [track(3, (i) => (i < at(1) ? 0.1 : 0.7 + 0.05 * Math.sin(i / 200)))];
    const report = detectDiscontinuities(channels, RATE, [join("hard", 1), join("smooth", 2.2)]);
    expect(report.findings.map((f) => f.joinId)).toEqual(["hard"]);
  });
});
