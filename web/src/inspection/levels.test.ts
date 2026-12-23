import { describe, expect, it } from "vitest";
import { detectLevelChanges } from "./levels";

const SR = 48000;

function rng(seed: number) { // mulberry32, same as fixtures.ts
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

// Speech-like segment: harmonics under 4 Hz syllabic modulation, normalized to
// an exact RMS level.
function speech(levelDb: number, samples: number, sampleRate: number, seed: number): Float32Array {
  const out = new Float32Array(samples);
  const rand = rng(seed);
  for (let i = 0; i < samples; i++) {
    const t = i / sampleRate;
    const syllable = 0.75 + 0.25 * Math.sin(2 * Math.PI * 4 * t);
    out[i] = syllable * (0.6 * Math.sin(2 * Math.PI * 170 * t) + 0.3 * Math.sin(2 * Math.PI * 340 * t)
      + 0.1 * Math.sin(2 * Math.PI * 510 * t)) + (rand() * 2 - 1) * 0.002;
  }
  let sum = 0;
  for (let i = 0; i < samples; i++) sum += out[i]! * out[i]!;
  const gain = Math.pow(10, levelDb / 20) / Math.max(Math.sqrt(sum / samples), 1e-9);
  for (let i = 0; i < samples; i++) out[i]! *= gain;
  return out;
}

interface Segment { start: number; end: number; levelDb: number | null } // null = digital silence

function build(segments: Segment[], totalSeconds: number, sampleRate = SR, seed = 7): Float32Array {
  const total = Math.round(totalSeconds * sampleRate);
  const out = new Float32Array(total);
  let k = seed;
  for (const seg of segments) {
    if (seg.levelDb === null) continue;
    const s = Math.round(seg.start * sampleRate);
    const e = Math.min(total, Math.round(seg.end * sampleRate));
    if (e <= s) continue;
    out.set(speech(seg.levelDb, e - s, sampleRate, k++), s);
  }
  return out;
}

describe("detectLevelChanges", () => {
  it("reports a sustained +10 dB step with a signed difference and matching interval", () => {
    const samples = build([
      { start: 0, end: 2.5, levelDb: -20 },
      { start: 2.5, end: 4.5, levelDb: -10 },
      { start: 4.5, end: 8, levelDb: -20 },
    ], 8);
    const findings = detectLevelChanges([samples], SR);
    expect(findings).toHaveLength(1);
    const f = findings[0]!;
    expect(f.category).toBe("level-change");
    expect(f.channel).toBe(0);
    expect(Math.abs(f.interval.startSeconds - 2.5)).toBeLessThanOrEqual(0.35);
    expect(Math.abs(f.interval.endSeconds - 4.5)).toBeLessThanOrEqual(0.35);
    expect(f.evidence.differenceDb).toBeGreaterThan(0);
    expect(Math.abs(f.evidence.differenceDb - 10)).toBeLessThanOrEqual(3);
    expect(Math.abs(f.evidence.levelDb + 10)).toBeLessThanOrEqual(3);
    expect(Math.abs(f.evidence.baselineDb + 20)).toBeLessThanOrEqual(3);
  });

  it("reports a sustained -10 dB step as a negative difference", () => {
    const samples = build([
      { start: 0, end: 2.5, levelDb: -20 },
      { start: 2.5, end: 4.5, levelDb: -30 },
      { start: 4.5, end: 8, levelDb: -20 },
    ], 8);
    const findings = detectLevelChanges([samples], SR);
    expect(findings).toHaveLength(1);
    const f = findings[0]!;
    expect(f.evidence.differenceDb).toBeLessThan(0);
    expect(Math.abs(f.evidence.differenceDb + 10)).toBeLessThanOrEqual(3);
    expect(Math.abs(f.interval.startSeconds - 2.5)).toBeLessThanOrEqual(0.35);
    expect(Math.abs(f.interval.endSeconds - 4.5)).toBeLessThanOrEqual(0.35);
  });

  it("works at other sample rates", () => {
    const samples = build([
      { start: 0, end: 2.5, levelDb: -20 },
      { start: 2.5, end: 4.5, levelDb: -10 },
      { start: 4.5, end: 8, levelDb: -20 },
    ], 8, 16000);
    const findings = detectLevelChanges([samples], 16000);
    expect(findings).toHaveLength(1);
    expect(Math.abs(findings[0]!.evidence.differenceDb - 10)).toBeLessThanOrEqual(3);
    expect(Math.abs(findings[0]!.interval.startSeconds - 2.5)).toBeLessThanOrEqual(0.35);
  });

  it("reports each distinct stepped stretch as its own event", () => {
    const samples = build([
      { start: 0, end: 2, levelDb: -20 },
      { start: 2, end: 3.5, levelDb: -10 },
      { start: 3.5, end: 6, levelDb: -20 },
      { start: 6, end: 7.5, levelDb: -30 },
      { start: 7.5, end: 10, levelDb: -20 },
    ], 10);
    const findings = detectLevelChanges([samples], SR);
    expect(findings).toHaveLength(2);
    const up = findings.find((f) => f.evidence.differenceDb > 0)!;
    const down = findings.find((f) => f.evidence.differenceDb < 0)!;
    expect(Math.abs(up.interval.startSeconds - 2)).toBeLessThanOrEqual(0.35);
    expect(Math.abs(up.interval.endSeconds - 3.5)).toBeLessThanOrEqual(0.35);
    expect(Math.abs(down.interval.startSeconds - 6)).toBeLessThanOrEqual(0.35);
    expect(Math.abs(down.interval.endSeconds - 7.5)).toBeLessThanOrEqual(0.35);
  });

  it("ignores a short natural emphasis", () => {
    const samples = build([
      { start: 0, end: 3, levelDb: -20 },
      { start: 3, end: 3.4, levelDb: -8 },
      { start: 3.4, end: 8, levelDb: -20 },
    ], 8);
    expect(detectLevelChanges([samples], SR)).toEqual([]);
  });

  it("ignores uniformly quiet speech", () => {
    const samples = build([{ start: 0, end: 8, levelDb: -38 }], 8);
    expect(detectLevelChanges([samples], SR)).toEqual([]);
  });

  it("ignores uniformly loud speech", () => {
    const samples = build([{ start: 0, end: 8, levelDb: -6 }], 8);
    expect(detectLevelChanges([samples], SR)).toEqual([]);
  });

  it("reports nothing when active speech totals under 2 s", () => {
    const samples = build([
      { start: 0, end: 0.8, levelDb: -20 },
      { start: 0.8, end: 1.6, levelDb: -10 },
    ], 4);
    expect(detectLevelChanges([samples], SR)).toEqual([]);
  });

  it("reports nothing when no segment stands out from the rest", () => {
    // A permanent half/half split leaves no surrounding baseline to compare
    // against, so nothing is reported rather than guessing.
    const samples = build([
      { start: 0, end: 2, levelDb: -20 },
      { start: 2, end: 4, levelDb: -10 },
    ], 4);
    expect(detectLevelChanges([samples], SR)).toEqual([]);
  });

  it("excludes pauses from level and baseline and merges a step across a pause", () => {
    const samples = build([
      { start: 0, end: 1.5, levelDb: -20 },
      { start: 1.5, end: 2, levelDb: null },
      { start: 2, end: 3, levelDb: -20 },
      { start: 3, end: 3.75, levelDb: -10 },
      { start: 3.75, end: 4.25, levelDb: null },
      { start: 4.25, end: 5, levelDb: -10 },
      { start: 5, end: 5.5, levelDb: null },
      { start: 5.5, end: 8, levelDb: -20 },
    ], 8);
    const findings = detectLevelChanges([samples], SR);
    expect(findings).toHaveLength(1);
    const f = findings[0]!;
    expect(Math.abs(f.interval.startSeconds - 3)).toBeLessThanOrEqual(0.35);
    expect(Math.abs(f.interval.endSeconds - 5)).toBeLessThanOrEqual(0.35);
    expect(Math.abs(f.evidence.differenceDb - 10)).toBeLessThanOrEqual(3);
    expect(Math.abs(f.evidence.baselineDb + 20)).toBeLessThanOrEqual(3);
  });

  it("does not report pauses on their own", () => {
    const samples = build([
      { start: 0, end: 1.5, levelDb: -20 },
      { start: 1.5, end: 2, levelDb: null },
      { start: 2, end: 4, levelDb: -20 },
      { start: 4, end: 4.5, levelDb: null },
      { start: 4.5, end: 8, levelDb: -20 },
    ], 8);
    expect(detectLevelChanges([samples], SR)).toEqual([]);
  });

  it("returns no findings for silence or empty input", () => {
    expect(detectLevelChanges([], SR)).toEqual([]);
    expect(detectLevelChanges([new Float32Array(0)], SR)).toEqual([]);
    expect(detectLevelChanges([new Float32Array(SR * 3)], SR)).toEqual([]);
  });

  it("reports only the affected channel", () => {
    const steady = build([{ start: 0, end: 8, levelDb: -20 }], 8, SR, 11);
    const stepped = build([
      { start: 0, end: 2.5, levelDb: -20 },
      { start: 2.5, end: 4.5, levelDb: -10 },
      { start: 4.5, end: 8, levelDb: -20 },
    ], 8, SR, 12);
    const findings = detectLevelChanges([steady, stepped], SR);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.channel).toBe(1);
  });
});
