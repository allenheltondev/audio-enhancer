import { describe, expect, it } from "vitest";
import { detectClipping } from "./clipping";
import { findingDurationSeconds } from "./finding";

const rate = 48000;

/** Silence with each [startSample, length, value] stretch written into it. */
function signal(length: number, ...stretches: [number, number, number][]): Float32Array {
  const samples = new Float32Array(length);
  for (const [start, count, value] of stretches) samples.fill(value, start, start + count);
  return samples;
}

/** A sine wave, hard-clipped at the rails when its amplitude goes past them. */
function sine(length: number, amplitude: number, hertz = 440, sampleRate = rate): Float32Array {
  return Float32Array.from({ length }, (_, i) =>
    Math.max(-1, Math.min(1, amplitude * Math.sin((2 * Math.PI * hertz * i) / sampleRate))),
  );
}

const spans = (channels: Float32Array[], sampleRate = rate) =>
  detectClipping(channels, sampleRate).map((f) => [f.channel, f.timebase.startSample, f.timebase.endSample]);

describe("detectClipping", () => {
  it.each([
    ["positive", 1],
    ["negative", -1],
  ])("reports a sustained run on the %s rail", (rail, value) => {
    const [finding, ...rest] = detectClipping([signal(rate, [4800, 480, value])], rate);

    expect(rest).toEqual([]);
    expect(finding).toEqual({
      id: "clipping:0:4800-5280",
      category: "clipping",
      severity: "high",
      interval: { startSeconds: 0.1, endSeconds: 0.11 },
      timebase: { sampleRate: rate, startSample: 4800, endSample: 5280 },
      channel: 0,
      evidence: { peak: 1, peakDbfs: 0, clippedSamples: 480, rail },
    });
    expect(findingDurationSeconds(finding!)).toBeCloseTo(0.01);
  });

  it("counts samples from the near-rail level up, reporting the largest", () => {
    expect(detectClipping([signal(100, [10, 20, 0.989])], rate)).toEqual([]);
    expect(detectClipping([signal(100, [10, 20, -0.989])], rate)).toEqual([]);

    const [finding] = detectClipping([signal(100, [10, 20, -0.99], [15, 1, -1.25])], rate);
    expect(finding?.evidence.peak).toBe(1.25);
    expect(finding?.evidence.peakDbfs).toBeCloseTo(1.94);
  });

  it.each([
    [8000, 3],
    [44100, 5],
    [48000, 5],
    [96000, 10],
  ])("needs a minimum sustained length at %i Hz: %i samples", (sampleRate, minimum) => {
    expect(spans([signal(1000, [100, minimum - 1, 1])], sampleRate)).toEqual([]);
    expect(spans([signal(1000, [100, minimum, 1])], sampleRate)).toEqual([[0, 100, 100 + minimum]]);
  });

  it("ignores isolated peaks, even many close together", () => {
    const samples = signal(rate);
    for (let i = 0; i < rate; i += 100) samples[i] = i % 200 === 0 ? 1 : -1;
    expect(detectClipping([samples], rate)).toEqual([]);
  });

  it("does not join samples that jump from one rail to the other", () => {
    const samples = Float32Array.from({ length: 1000 }, (_, i) => (i % 2 ? -1 : 1));
    expect(detectClipping([samples], rate)).toEqual([]);
  });

  it("passes loud clean audio", () => {
    expect(detectClipping([sine(rate, 0.98), sine(rate, 0.98, 80)], rate)).toEqual([]);
  });

  it("merges the flat tops of an overdriven tone into one event", () => {
    const [finding, ...rest] = detectClipping([sine(rate, 2)], rate);

    expect(rest).toEqual([]);
    expect(finding?.evidence).toMatchObject({ peak: 1, rail: "both" });
    expect(finding?.interval.startSeconds).toBeLessThan(0.001);
    expect(finding?.interval.endSeconds).toBeGreaterThan(0.999);
    expect(finding?.evidence.clippedSamples).toBeLessThan(rate);
  });

  it("merges stretches up to 50 ms apart and keeps farther ones separate", () => {
    const gap = 0.05 * rate;
    expect(spans([signal(rate, [100, 100, 1], [200 + gap, 100, -1])])).toEqual([[0, 100, 300 + gap]]);
    expect(spans([signal(rate, [100, 100, 1], [201 + gap, 100, -1])])).toEqual([
      [0, 100, 200],
      [0, 201 + gap, 301 + gap],
    ]);
  });

  it("reports each affected channel of a stereo recording on its own", () => {
    const left = signal(rate, [1000, 100, 1], [30000, 100, 1]);
    const right = signal(rate, [1000, 100, -1]);
    expect(spans([left, right])).toEqual([
      [0, 1000, 1100],
      [1, 1000, 1100],
      [0, 30000, 30100],
    ]);
    expect(spans([signal(rate), right])).toEqual([[1, 1000, 1100]]);
  });

  it.each([1024, 4096, rate])("keeps an event spanning the %i-sample chunk boundary whole", (boundary) => {
    const samples = signal(2 * rate, [boundary - 3, 6, 1]);
    expect(spans([samples])).toEqual([[0, boundary - 3, boundary + 3]]);
  });

  it("reports clipping that runs to the first and last samples", () => {
    expect(spans([signal(100, [0, 100, 1])])).toEqual([[0, 0, 100]]);
  });

  it("grades severity by the time spent clipped", () => {
    const severity = (count: number) => detectClipping([signal(1000, [0, count, 1])], rate)[0]?.severity;
    expect([severity(47), severity(48), severity(479), severity(480)]).toEqual(["low", "medium", "medium", "high"]);
  });

  it("finds nothing in silence or empty input", () => {
    expect(detectClipping([signal(rate)], rate)).toEqual([]);
    expect(detectClipping([new Float32Array(0)], rate)).toEqual([]);
    expect(detectClipping([], rate)).toEqual([]);
  });

  it("stamps the scan's revisions onto each finding", () => {
    const context = { sourceRevision: "track-v3", editRevision: "cuts-9f2" };
    expect(detectClipping([signal(100, [0, 10, 1])], rate, context)[0]).toMatchObject(context);
  });
});
