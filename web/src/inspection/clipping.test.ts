import { describe, expect, it } from "vitest";
import { detectClipping } from "./clipping";

const RATE = 48000;

/** `length` samples of silence with the given stretches set to a value: [start, end, value]. */
function signal(length: number, ...stretches: [number, number, number][]): Float32Array {
  const out = new Float32Array(length);
  for (const [start, end, value] of stretches) out.fill(value, start, end);
  return out;
}

/** A second of sine wave, hard clipped at full scale as a recorder would. */
function sine(hz: number, amplitude: number, rate = RATE): Float32Array {
  return Float32Array.from({ length: rate }, (_, i) => Math.max(-1, Math.min(1, amplitude * Math.sin((2 * Math.PI * hz * i) / rate))));
}

const spans = (channels: Float32Array[], rate = RATE) =>
  detectClipping(channels, rate).map((f) => [f.channel, f.timebase.startSample, f.timebase.endSample]);

describe("detectClipping", () => {
  it("reports a positive-rail stretch with its interval, peak and duration", () => {
    const [finding, ...rest] = detectClipping([signal(RATE, [4800, 5280, 1])], RATE);
    expect(rest).toEqual([]);
    expect(finding).toEqual({
      id: "clipping:0:4800-5280",
      category: "clipping",
      severity: "medium",
      interval: { startSeconds: 0.1, endSeconds: 0.11 },
      timebase: { sampleRate: RATE, startSample: 4800, endSample: 5280 },
      channel: 0,
      evidence: { peak: 1, peakDbfs: 0, durationMs: 10, clippedSamples: 480, rail: "positive" },
    });
  });

  it("reports a negative-rail stretch with an absolute peak", () => {
    const [finding, ...rest] = detectClipping([signal(RATE, [4800, 5280, -1])], RATE);
    expect(rest).toEqual([]);
    expect(finding!.evidence).toMatchObject({ peak: 1, rail: "negative" });
  });

  it("counts samples from the near-rail level up, including float overshoot", () => {
    expect(spans([signal(1000, [100, 200, 0.99])])).toEqual([[0, 100, 200]]);
    expect(spans([signal(1000, [100, 200, -0.99])])).toEqual([[0, 100, 200]]);
    expect(spans([signal(1000, [100, 200, 0.989], [300, 400, -0.989])])).toEqual([]);
    expect(detectClipping([signal(1000, [100, 200, 1.25])], RATE)[0]!.evidence.peak).toBe(1.25);
  });

  it("ignores isolated peaks and runs shorter than 0.5 ms", () => {
    const peaks = signal(RATE, [10, 11, 1], [500, 501, -1], [900, 902, 1], [2000, 2023, 1], [3000, 3023, -1]);
    expect(spans([peaks])).toEqual([]);
    expect(spans([signal(RATE, [2000, 2024, 1])])).toEqual([[0, 2000, 2024]]);
  });

  it("does not add up short runs on opposite rails", () => {
    expect(spans([signal(1000, [100, 115, 1], [115, 130, -1])])).toEqual([]);
  });

  it("never counts an isolated peak at a low sample rate", () => {
    expect(spans([signal(100, [10, 12, 1])], 1000)).toEqual([]);
    expect(spans([signal(100, [10, 13, 1])], 1000)).toEqual([[0, 10, 13]]);
  });

  it("leaves loud clean audio alone", () => {
    for (const hz of [40, 100, 440, 3000]) expect(detectClipping([sine(hz, 0.98)], RATE)).toEqual([]);
    for (const hz of [100, 440, 3000]) expect(detectClipping([sine(hz, 1)], RATE)).toEqual([]);
  });

  it("merges the flat tops of a clipped waveform into one event", () => {
    const [finding, ...rest] = detectClipping([sine(200, 1.5)], RATE);
    expect(rest).toEqual([]);
    expect(finding!.evidence).toMatchObject({ peak: 1, rail: "both" });
    expect(finding!.interval.startSeconds).toBeLessThan(0.002);
    expect(finding!.interval.endSeconds).toBeGreaterThan(0.998);
    expect(finding!.evidence.clippedSamples).toBeLessThan(finding!.timebase.endSample - finding!.timebase.startSample);
  });

  it("merges runs up to 10 ms apart and keeps farther ones separate", () => {
    expect(spans([signal(2000, [100, 200, 1], [680, 780, -1])])).toEqual([[0, 100, 780]]);
    expect(spans([signal(2000, [100, 200, 1], [681, 781, -1])])).toEqual([[0, 100, 200], [0, 681, 781]]);
  });

  it("names the affected channel in stereo", () => {
    const clean = sine(440, 0.9);
    expect(spans([clean, signal(RATE, [4800, 5280, 1])])).toEqual([[1, 4800, 5280]]);
  });

  it("reports one finding per channel, in time order", () => {
    const left = signal(RATE, [4800, 5280, 1], [30000, 30480, 1]);
    const right = signal(RATE, [4800, 5280, -1], [20000, 20480, 1]);
    expect(spans([left, right])).toEqual([
      [0, 4800, 5280],
      [1, 4800, 5280],
      [1, 20000, 20480],
      [0, 30000, 30480],
    ]);
  });

  it("reports an event spanning chunk boundaries once", () => {
    for (const boundary of [128, 4096, 65536, RATE]) {
      // Too short on either side of the boundary to count alone.
      const samples = signal(boundary + 1000, [boundary - 12, boundary + 12, 1]);
      expect(spans([samples])).toEqual([[0, boundary - 12, boundary + 12]]);
    }
  });

  it("covers an event that reaches both ends of the buffer", () => {
    expect(spans([signal(480, [0, 480, -1])])).toEqual([[0, 0, 480]]);
  });

  it("finds nothing in silence or empty input", () => {
    expect(detectClipping([new Float32Array(RATE)], RATE)).toEqual([]);
    expect(detectClipping([new Float32Array(0)], RATE)).toEqual([]);
    expect(detectClipping([], RATE)).toEqual([]);
  });

  it("grades severity by the clipped time", () => {
    const severity = (samples: number) => detectClipping([signal(RATE, [0, samples, 1])], RATE)[0]!.severity;
    expect([severity(239), severity(240), severity(2399), severity(2400)]).toEqual(["low", "medium", "medium", "high"]);
  });

  it("stamps the scan's revisions onto findings", () => {
    const context = { sourceRevision: "track-v3", editRevision: "cuts-9f2" };
    expect(detectClipping([signal(1000, [100, 200, 1])], RATE, context)[0]).toMatchObject(context);
  });
});
