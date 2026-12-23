import { describe, expect, it } from "vitest";
import { detectDiscontinuities, type EditJoin } from "./discontinuities";

const SR = 48_000;
const JOIN_SAMPLE = 24_000; // 0.5 s
const join = (overrides: Partial<EditJoin> = {}): EditJoin => ({
  id: "join-1",
  atSeconds: 0.5,
  sourceBeforeSeconds: 4.2,
  sourceAfterSeconds: 7.9,
  ...overrides,
});

/** A continuous 220 Hz tone, plus whatever `level` adds at each sample. */
function channel(seconds: number, level: (i: number) => number = () => 0): Float32Array {
  const out = new Float32Array(Math.round(seconds * SR));
  for (let i = 0; i < out.length; i++) out[i] = 0.3 * Math.sin((2 * Math.PI * 220 * i) / SR) + level(i);
  return out;
}

const hardStep = (size: number, at = JOIN_SAMPLE) => (i: number) => (i >= at ? size : 0);
const fadedStep = (size: number, fadeSeconds = 0.01, at = JOIN_SAMPLE) => (i: number) =>
  size * Math.min(1, Math.max(0, (i - at) / (fadeSeconds * SR)));

describe("no join data", () => {
  it.each([undefined, null, []])("is unavailable with a reason, never a clean ok (%j)", (joins) => {
    const report = detectDiscontinuities([channel(1)], SR, joins);
    expect(report.status).toBe("unavailable");
    expect(report.reason).toMatch(/join data/i);
    expect(report.findings).toEqual([]);
  });

  it("is unavailable when there is no audio to check the joins in", () => {
    const report = detectDiscontinuities([], SR, [join()]);
    expect(report.status).toBe("unavailable");
    expect(report.reason).toMatch(/no audio/i);
    expect(report.findings).toEqual([]);
  });
});

describe("hard splices", () => {
  it("flag once, with the join, its channel, the source times and the size of the jump", () => {
    const report = detectDiscontinuities([channel(1, hardStep(0.4))], SR, [join()]);
    expect(report.status).toBe("ok");
    expect(report.findings).toHaveLength(1);
    const [finding] = report.findings;
    expect(finding).toMatchObject({
      category: "discontinuity",
      joinId: "join-1",
      channel: 0,
      sourceInterval: { startSeconds: 4.2, endSeconds: 7.9 },
    });
    expect(finding!.interval.startSeconds).toBeLessThanOrEqual(0.5);
    expect(finding!.interval.endSeconds).toBeGreaterThanOrEqual(0.5);
    expect(finding!.interval.endSeconds - finding!.interval.startSeconds).toBeLessThanOrEqual(0.05);
    expect(finding!.evidence.jump).toBeCloseTo(0.4, 1);
    expect(finding!.evidence.after - finding!.evidence.before).toBeCloseTo(0.4, 1);
  });

  it("flags each affected channel once, and only the affected channels", () => {
    const channels = [channel(1, hardStep(0.4)), channel(1, hardStep(-0.4)), channel(1)];
    const report = detectDiscontinuities(channels, SR, [join()]);
    expect(report.findings.map((f) => f.channel)).toEqual([0, 1]);
  });

  it("flags once per channel even when the step spans several samples", () => {
    const ramp = (i: number) => (i < JOIN_SAMPLE ? 0 : i === JOIN_SAMPLE ? 0.3 : 0.6);
    const report = detectDiscontinuities([channel(1, ramp)], SR, [join()]);
    expect(report.findings).toHaveLength(1);
  });

  it("still flags when the splice lands a sample after the declared join time", () => {
    const report = detectDiscontinuities([channel(1, hardStep(0.4, JOIN_SAMPLE + 1))], SR, [join()]);
    expect(report.findings).toHaveLength(1);
  });

  it("reports each join separately, in join order", () => {
    const joins = [join({ id: "a", atSeconds: 0.25 }), join({ id: "b", atSeconds: 0.75 })];
    const signal = channel(1, (i) => (i >= 12_000 ? 0.4 : 0) + (i >= 36_000 ? -0.8 : 0));
    const report = detectDiscontinuities([signal], SR, joins);
    expect(report.findings.map((f) => f.joinId)).toEqual(["a", "b"]);
  });

  it("does not flag a level step under the threshold", () => {
    const report = detectDiscontinuities([channel(1, hardStep(0.2))], SR, [join()]);
    expect(report.status).toBe("ok");
    expect(report.findings).toEqual([]);
  });
});

describe("smooth joins and continuous signals", () => {
  it("does not flag a level change faded over 10 ms, though the same change hard does", () => {
    const faded = detectDiscontinuities([channel(1, fadedStep(0.4))], SR, [join()]);
    expect(faded).toEqual({ status: "ok", findings: [] });
    const hard = detectDiscontinuities([channel(1, hardStep(0.4))], SR, [join()]);
    expect(hard.findings).toHaveLength(1);
  });

  it("does not flag a continuous tone at a join", () => {
    const report = detectDiscontinuities([channel(1)], SR, [join()]);
    expect(report).toEqual({ status: "ok", findings: [] });
  });
});

describe("natural transients away from joins", () => {
  it("never flag, even a loud one a few milliseconds from the join", () => {
    const clicks = (i: number) => (i === 2_000 || i === JOIN_SAMPLE + 960 ? 0.9 : 0);
    const report = detectDiscontinuities([channel(1, clicks)], SR, [join()]);
    expect(report).toEqual({ status: "ok", findings: [] });
  });
});

describe("track edges", () => {
  it("a join at the start of the track does not flag", () => {
    const start = (i: number) => (i >= 1 ? 0.5 : 0);
    const report = detectDiscontinuities([channel(1, start)], SR, [join({ atSeconds: 0 })]);
    expect(report).toEqual({ status: "ok", findings: [] });
  });

  it("a join at the end of the track does not flag", () => {
    const end = (i: number) => (i >= 48_000 - 1 ? -0.5 : 0);
    const report = detectDiscontinuities([channel(1, end)], SR, [join({ atSeconds: 1 })]);
    expect(report).toEqual({ status: "ok", findings: [] });
  });
});

describe("bad join values", () => {
  it("skips a join whose time is not a number, without throwing", () => {
    const report = detectDiscontinuities([channel(1, hardStep(0.4))], SR, [join({ atSeconds: Number.NaN })]);
    expect(report).toEqual({ status: "ok", findings: [] });
  });
});
