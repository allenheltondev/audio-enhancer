import { describe, expect, it } from "vitest";
import { ClippingScanner, detectClipping } from "./clipping";

const RATE = 48000;

/** `length` samples of silence with each [start, count, value] written into it. */
function audio(length: number, ...runs: [start: number, count: number, value: number][]): Float32Array {
  const out = new Float32Array(length);
  for (const [start, count, value] of runs) out.fill(value, start, start + count);
  return out;
}

/** A sine wave, clamped to full scale as an overdriven recording is. */
function sine(length: number, hz: number, amplitude: number): Float32Array {
  return Float32Array.from({ length }, (_, i) => Math.max(-1, Math.min(1, amplitude * Math.sin((2 * Math.PI * hz * i) / RATE))));
}

const spans = (channels: Float32Array[]) =>
  detectClipping(channels, RATE).map((f) => [f.channel, f.timebase.startSample, f.timebase.endSample]);

describe("detectClipping", () => {
  it("reports a positive rail run with its interval, peak and duration", () => {
    expect(detectClipping([audio(RATE, [4800, 480, 1])], RATE)).toEqual([
      {
        id: "clipping:0:4800-5280",
        category: "clipping",
        severity: "high",
        interval: { startSeconds: 0.1, endSeconds: 0.11 },
        timebase: { sampleRate: RATE, startSample: 4800, endSample: 5280 },
        channel: 0,
        evidence: { peak: 1, peakDbfs: 0, clippedSamples: 480, durationMs: 10, rail: "positive" },
      },
    ]);
  });

  it("reports a negative rail run with an absolute peak", () => {
    const [finding, ...rest] = detectClipping([audio(1000, [100, 10, -1])], RATE);
    expect(rest).toEqual([]);
    expect(finding!.evidence).toMatchObject({ peak: 1, clippedSamples: 10, rail: "negative" });
    expect(finding!.severity).toBe("low");
  });

  it("keeps a peak beyond full scale", () => {
    expect(detectClipping([audio(100, [10, 48, -1.25])], RATE)[0]).toMatchObject({ severity: "medium", evidence: { peak: 1.25 } });
  });

  it("needs 3 near-rail samples in a row on one rail", () => {
    expect(spans([audio(100, [10, 3, 0.99])])).toEqual([[0, 10, 13]]);
    expect(spans([audio(100, [10, 3, -0.99])])).toEqual([[0, 10, 13]]);
    expect(spans([audio(100, [10, 2, 1])])).toEqual([]);
    expect(spans([audio(100, [10, 50, 0.989])])).toEqual([]);
  });

  it("ignores isolated peaks, however many", () => {
    const samples = new Float32Array(RATE);
    for (let i = 0; i < RATE - 1; i += 100) {
      samples[i] = i % 200 ? -1 : 1;
      samples[i + 1] = samples[i]!;
    }
    expect(detectClipping([samples], RATE)).toEqual([]);
  });

  it("does not count alternating rails as one run", () => {
    expect(spans([Float32Array.from({ length: 100 }, (_, i) => (i % 2 ? -1 : 1))])).toEqual([]);
  });

  it("passes loud clean controls", () => {
    for (const hz of [50, 100, 440, 1000]) expect(detectClipping([sine(RATE, hz, 0.98)], RATE)).toEqual([]);
  });

  it("returns nothing for silence, an empty channel and no channels", () => {
    expect(detectClipping([new Float32Array(RATE)], RATE)).toEqual([]);
    expect(detectClipping([new Float32Array(0)], RATE)).toEqual([]);
    expect(detectClipping([], RATE)).toEqual([]);
  });

  it("merges an overdriven tone, both rails, into one event", () => {
    const findings = detectClipping([sine(RATE, 100, 1.5)], RATE);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.evidence).toMatchObject({ peak: 1, rail: "both" });
    expect(findings[0]!.interval.startSeconds).toBeLessThan(0.002);
    expect(findings[0]!.interval.endSeconds).toBeGreaterThan(0.998);
  });

  it("merges runs up to 20 ms apart and keeps farther ones separate", () => {
    const gap = 0.02 * RATE;
    expect(spans([audio(4000, [0, 10, 1], [10 + gap, 10, -1])])).toEqual([[0, 0, 20 + gap]]);
    expect(spans([audio(4000, [0, 10, 1], [11 + gap, 10, -1])])).toEqual([
      [0, 0, 10],
      [0, 11 + gap, 21 + gap],
    ]);
  });

  it("does not let isolated peaks extend or bridge events", () => {
    expect(spans([audio(4000, [0, 10, 1], [900, 1, 1], [1800, 10, 1])])).toEqual([
      [0, 0, 10],
      [0, 1800, 1810],
    ]);
  });

  it("reports stereo clipping by channel", () => {
    expect(spans([audio(1000), audio(1000, [200, 20, 1])])).toEqual([[1, 200, 220]]);
    expect(spans([audio(1000, [200, 20, 1]), audio(1000, [200, 20, -1])])).toEqual([
      [0, 200, 220],
      [1, 200, 220],
    ]);
  });

  it("stamps the scan context and survives a JSON round trip", () => {
    const context = { sourceRevision: "track-v3", editRevision: "cuts-9f2" };
    const findings = detectClipping([audio(100, [10, 5, 1])], RATE, context);
    expect(findings[0]).toMatchObject(context);
    expect(JSON.parse(JSON.stringify(findings))).toEqual(findings);
  });
});

describe("ClippingScanner", () => {
  const left = audio(3000, [100, 10, 1], [500, 2, 1], [1200, 40, -1], [2990, 10, 1]);
  const right = audio(3000, [1195, 3, 1]);
  const whole = detectClipping([left, right], RATE);

  it("finds the same events wherever the audio is split", () => {
    expect(whole).toHaveLength(4);
    for (let at = 0; at <= left.length; at++) {
      const scanner = new ClippingScanner(RATE)
        .add([left.subarray(0, at), right.subarray(0, at)])
        .add([left.subarray(at), right.subarray(at)]);
      expect(scanner.findings()).toEqual(whole);
    }
  });

  it("finds a run fed one sample at a time, and reading early changes nothing", () => {
    const scanner = new ClippingScanner(RATE);
    for (let i = 0; i < left.length; i++) {
      scanner.add([left.subarray(i, i + 1), right.subarray(i, i + 1)]);
      scanner.findings();
    }
    expect(scanner.findings()).toEqual(whole);
  });
});
