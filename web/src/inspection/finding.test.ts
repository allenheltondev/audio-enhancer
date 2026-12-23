import { describe, expect, it } from "vitest";
import { findingDurationSeconds, findingId, type Finding } from "./finding";

const finding: Finding = {
  id: findingId("clipping", 1, 4800, 5280),
  category: "clipping",
  severity: "medium",
  interval: { startSeconds: 0.1, endSeconds: 0.11 },
  timebase: { sampleRate: 48000, startSample: 4800, endSample: 5280 },
  channel: 1,
  evidence: { peak: 1, peakDbfs: 0, clippedSamples: 480, rail: "positive" },
  sourceRevision: "track-v3",
  editRevision: "cuts-9f2",
};

describe("finding", () => {
  it("builds a deterministic id from category, channel and interval", () => {
    expect(finding.id).toBe("clipping:1:4800-5280");
    expect(findingId("silence", undefined, 0, 48000)).toBe("silence:all:0-48000");
  });

  it("reports its duration from the interval", () => {
    expect(findingDurationSeconds(finding)).toBeCloseTo(0.01);
  });

  it("survives a JSON round trip unchanged", () => {
    expect(JSON.parse(JSON.stringify(finding))).toEqual(finding);
  });
});
