import { describe, expect, it } from "vitest";
import { buildLevels, loudest, pickLevel, rangePeak, reducePeaks } from "./waveform";

describe("reducePeaks", () => {
  it("reduces samples to min/max per bucket, across channels", () => {
    const left = new Float32Array([0, 0.5, -0.25, 0.1, -0.9, 0.2, 0, 0]);
    const right = new Float32Array([0, 0.1, 0.7, 0, 0, 0, 0, -0.3]);
    const peaks = reducePeaks([left, right], 8, 2); // 4 samples per bucket
    expect(peaks.rate).toBe(2);
    expect([...peaks.min]).toEqual([-0.25, expect.closeTo(-0.9)]);
    expect([...peaks.max].map((v) => Math.round(v * 100) / 100)).toEqual([0.7, 0.2]);
  });
  it("keeps a partial last bucket and handles no audio", () => {
    const peaks = reducePeaks([new Float32Array([0.1, 0.2, 0.3, 0.4, 0.5])], 4, 1);
    expect(peaks.min.length).toBe(2);
    expect(peaks.max[1]).toBeCloseTo(0.5);
    expect(reducePeaks([], 8000).min.length).toBe(0);
  });
  it("handles a non-integer number of samples per bucket", () => {
    const samples = new Float32Array(8000).map((_, i) => (i % 100 === 0 ? 1 : 0));
    const peaks = reducePeaks([samples], 8000, 30);
    expect(peaks.max.length).toBe(30);
    expect(Math.min(...peaks.max)).toBe(1); // every bucket (266.7 samples) holds a spike
  });
});

describe("levels", () => {
  const base = reducePeaks([new Float32Array(8000).map((_, i) => Math.sin(i / 10) * (i / 8000))], 8000, 200);
  const levels = buildLevels(base, 16);
  it("halves the rate each level and keeps the extremes", () => {
    expect(levels.map((l) => l.rate)).toEqual([200, 100, 50, 25, 12.5]);
    expect(levels[1]!.max[0]).toBe(Math.max(base.max[0]!, base.max[1]!));
    expect(Math.max(...levels[4]!.max)).toBe(Math.max(...base.max));
    expect(loudest(levels)).toBeCloseTo(Math.max(...base.max.map(Math.abs), ...base.min.map(Math.abs)));
  });
  it("picks the coarsest level not coarser than a pixel", () => {
    expect(pickLevel(levels, 1 / 400).rate).toBe(200); // zoomed in past the base
    expect(pickLevel(levels, 1 / 100).rate).toBe(100);
    expect(pickLevel(levels, 0.03).rate).toBe(50);
    expect(pickLevel(levels, 10).rate).toBe(12.5);
  });
  it("gives the extremes of a time range", () => {
    const [lo, hi] = rangePeak(base, 0, 1);
    expect(hi).toBe(Math.max(...base.max));
    expect(lo).toBe(Math.min(...base.min));
    expect(rangePeak(base, 0.5, 0.5001)).toEqual([base.min[100], base.max[100]]);
    expect(rangePeak(base, 5, 6)).toEqual([0, 0]); // past the end
  });
});
