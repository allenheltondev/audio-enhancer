import { describe, expect, it } from "vitest";
import { detectClipping } from "./clipping";

const RATE = 48000;

const silence = (length = RATE) => new Float32Array(length);

/** `value` from sample `start` up to `end`, over silence or the given buffer. */
function plateau(start: number, end: number, value = 1, samples: Float32Array = silence()): Float32Array {
  return samples.fill(value, start, end);
}

/** One second of a sine, hard-limited to the rails as an overdriven converter would. */
function sine(hz: number, amplitude: number, rate = RATE): Float32Array {
  return Float32Array.from({ length: rate }, (_, i) =>
    Math.max(-1, Math.min(1, amplitude * Math.sin((2 * Math.PI * hz * i) / rate))),
  );
}

const ranges = (channels: Float32Array[]) =>
  detectClipping(channels, RATE).map((f) => [f.channel, f.timebase.startSample, f.timebase.endSample]);

describe("detectClipping", () => {
  it("finds nothing in no audio, empty channels or silence", () => {
    expect(detectClipping([], RATE)).toEqual([]);
    expect(detectClipping([new Float32Array(0)], RATE)).toEqual([]);
    expect(detectClipping([silence(), silence()], RATE)).toEqual([]);
  });

  it.each([
    ["positive", 1],
    ["negative", -1],
  ] as const)("reports the interval, peak, duration and channel on the %s rail", (rail, value) => {
    expect(detectClipping([plateau(4800, 5280, value)], RATE)).toEqual([
      {
        id: "clipping:0:4800-5280",
        category: "clipping",
        severity: "medium",
        interval: { startSeconds: 0.1, endSeconds: 0.11 },
        timebase: { sampleRate: RATE, startSample: 4800, endSample: 5280 },
        channel: 0,
        evidence: { peak: 1, peakDbfs: 0, clippedSamples: 480, durationMs: 10, rail },
      },
    ]);
  });

  it("counts samples at the near-rail level and reports the highest, above the rail too", () => {
    const samples = plateau(100, 200, 0.99);
    samples[150] = -1.25;
    plateau(151, 200, 0.99, samples);
    const [finding] = detectClipping([samples], RATE);
    expect(finding?.evidence.peak).toBe(1.25);
    expect(finding?.timebase).toMatchObject({ startSample: 100, endSample: 200 });
    expect(detectClipping([plateau(100, 200, 0.989)], RATE)).toEqual([]);
  });

  it("needs 0.5 ms (24 samples at 48 kHz) near the rail", () => {
    expect(ranges([plateau(100, 123)])).toEqual([]);
    expect(ranges([plateau(100, 124)])).toEqual([[0, 100, 124]]);
  });

  it("adds up short flat tops within 2 ms", () => {
    const close = plateau(100, 112);
    plateau(184, 196, -1, close);
    expect(ranges([close])).toEqual([[0, 100, 196]]);
    const apart = plateau(100, 112);
    plateau(196, 208, 1, apart);
    expect(ranges([apart])).toEqual([]);
  });

  it("ignores isolated peaks, however many", () => {
    const samples = silence();
    for (let i = 10; i < samples.length; i += 8) samples.fill(i % 16 === 10 ? 1 : -1, i, i + 2);
    expect(detectClipping([samples], RATE)).toEqual([]);
  });

  it.each([100, 220, 440, 1000, 4000])("leaves a clean %i Hz sine alone, even at full scale", (hz) => {
    for (const amplitude of [0.95, 0.989, 1]) expect(detectClipping([sine(hz, amplitude)], RATE)).toEqual([]);
  });

  it.each([100, 440, 1000, 3000])("reports an overdriven %i Hz tone as one event", (hz) => {
    const findings = detectClipping([sine(hz, 1.5)], RATE);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.severity).toBe("high");
    expect(findings[0]?.evidence).toMatchObject({ peak: 1, rail: "both" });
    expect(findings[0]?.interval.startSeconds).toBeLessThan(0.01);
    expect(findings[0]?.interval.endSeconds).toBeGreaterThan(0.99);
  });

  it("merges events up to 20 ms apart and separates those further apart", () => {
    const near = plateau(1000, 1100);
    plateau(2060, 2160, -1, near);
    expect(ranges([near])).toEqual([[0, 1000, 2160]]);
    const far = plateau(1000, 1100);
    plateau(2061, 2161, -1, far);
    expect(ranges([far])).toEqual([
      [0, 1000, 1100],
      [0, 2061, 2161],
    ]);
  });

  it("reports stereo channels separately, in time order", () => {
    expect(ranges([plateau(9000, 9100), plateau(500, 600)])).toEqual([
      [1, 500, 600],
      [0, 9000, 9100],
    ]);
    expect(ranges([plateau(500, 600), plateau(500, 600, -1)])).toEqual([
      [0, 500, 600],
      [1, 500, 600],
    ]);
    expect(ranges([silence(), plateau(500, 600)])).toEqual([[1, 500, 600]]);
  });

  // Window multiples and the block sizes audio is commonly decoded or streamed in.
  it.each([96, 128, 4096, 32768])("keeps an event spanning the boundary at sample %i whole", (boundary) => {
    expect(ranges([plateau(boundary - 12, boundary + 12)])).toEqual([[0, boundary - 12, boundary + 12]]);
  });

  it("reports events that touch either end of the buffer", () => {
    const samples = plateau(0, 100, 1, silence(1000));
    expect(ranges([samples])).toEqual([[0, 0, 100]]);
    expect(ranges([plateau(900, 1000, -1, silence(1000))])).toEqual([[0, 900, 1000]]);
  });

  it("stamps the scan's revisions on findings", () => {
    const context = { sourceRevision: "track-v3", editRevision: "cuts-9f2" };
    expect(detectClipping([plateau(0, 100)], RATE, context)[0]).toMatchObject(context);
  });

  it("rejects a sample rate that is not positive", () => {
    expect(() => detectClipping([silence()], 0)).toThrow(RangeError);
  });
});
