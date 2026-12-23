import { describe, expect, it } from "vitest";
import { detectLevelChanges } from "./levels";

const SR = 48000;

function rng(seed: number) { // mulberry32, as in fixtures.ts
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/**
 * Speech-like signal: two tones under a shallow syllabic amplitude modulation (frame levels
 * wander by about ±2 dB), scaled to `levelDb` RMS. `gains` are [start, end, db] steps applied
 * multiplicatively, `pauses` are [start, end] ranges zeroed out. Times sit on the 50 ms frame
 * grid so steps and pauses align with analysis frames.
 */
function speech(seconds: number, options: { levelDb?: number; gains?: [number, number, number][]; pauses?: [number, number][]; seed?: number } = {}): Float32Array {
  const { levelDb = -20, gains = [], pauses = [], seed = 7 } = options;
  const rand = rng(seed);
  const n = Math.round(seconds * SR);
  const out = new Float32Array(n);
  const phase = rand() * Math.PI * 2;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const env = 0.85 + 0.15 * Math.sin(2 * Math.PI * 2.3 * t + phase);
    out[i] = env * (Math.sin(2 * Math.PI * 170 * t) + 0.5 * Math.sin(2 * Math.PI * 323 * t + phase));
  }
  let sum = 0;
  for (let i = 0; i < n; i++) sum += out[i]! * out[i]!;
  const scale = Math.pow(10, levelDb / 20) / Math.sqrt(sum / n);
  for (let i = 0; i < n; i++) out[i] = out[i]! * scale;
  for (const [start, end, db] of gains) {
    const g = Math.pow(10, db / 20);
    for (let i = Math.round(start * SR); i < Math.min(n, Math.round(end * SR)); i++) out[i] = out[i]! * g;
  }
  for (const [start, end] of pauses) {
    for (let i = Math.round(start * SR); i < Math.min(n, Math.round(end * SR)); i++) out[i] = 0;
  }
  return out;
}

describe("detectLevelChanges: gain steps", () => {
  it("reports a sustained step up in the middle, with signed difference and interval", () => {
    const findings = detectLevelChanges([speech(8, { gains: [[3, 5, 12]] })], SR);
    expect(findings).toHaveLength(1);
    const f = findings[0]!;
    expect(f.category).toBe("level-change");
    expect(f.channel).toBe(0);
    expect(Math.abs(f.interval.startSeconds - 3)).toBeLessThanOrEqual(0.2);
    expect(Math.abs(f.interval.endSeconds - 5)).toBeLessThanOrEqual(0.2);
    expect(f.evidence.differenceDb).toBeGreaterThan(0);
    expect(Math.abs(f.evidence.differenceDb - 12)).toBeLessThanOrEqual(2);
    expect(Math.abs(f.evidence.levelDb - f.evidence.baselineDb - f.evidence.differenceDb)).toBeLessThanOrEqual(0.2);
  });

  it("reports a sustained step down with a negative difference", () => {
    const findings = detectLevelChanges([speech(8, { gains: [[3, 5, -12]] })], SR);
    expect(findings).toHaveLength(1);
    const f = findings[0]!;
    expect(Math.abs(f.interval.startSeconds - 3)).toBeLessThanOrEqual(0.2);
    expect(Math.abs(f.interval.endSeconds - 5)).toBeLessThanOrEqual(0.2);
    expect(f.evidence.differenceDb).toBeLessThan(0);
    expect(Math.abs(f.evidence.differenceDb + 12)).toBeLessThanOrEqual(2);
  });

  it("reports a step that sustains to the end of the buffer, and one that starts at the beginning", () => {
    const atEnd = detectLevelChanges([speech(6, { gains: [[4, 6, 10]] })], SR);
    expect(atEnd).toHaveLength(1);
    expect(Math.abs(atEnd[0]!.interval.startSeconds - 4)).toBeLessThanOrEqual(0.2);
    expect(Math.abs(atEnd[0]!.interval.endSeconds - 6)).toBeLessThanOrEqual(0.2);
    expect(Math.abs(atEnd[0]!.evidence.differenceDb - 10)).toBeLessThanOrEqual(2);

    const atStart = detectLevelChanges([speech(6, { gains: [[0, 2, 10]] })], SR);
    expect(atStart).toHaveLength(1);
    expect(Math.abs(atStart[0]!.interval.startSeconds - 0)).toBeLessThanOrEqual(0.2);
    expect(Math.abs(atStart[0]!.interval.endSeconds - 2)).toBeLessThanOrEqual(0.2);
  });

  it("reports two separate events as two findings", () => {
    const findings = detectLevelChanges([speech(10, { gains: [[1.5, 3, 10], [6, 7.5, -10]] })], SR);
    expect(findings).toHaveLength(2);
    const [up, down] = findings;
    expect(Math.abs(up!.interval.startSeconds - 1.5)).toBeLessThanOrEqual(0.2);
    expect(Math.abs(up!.interval.endSeconds - 3)).toBeLessThanOrEqual(0.2);
    expect(up!.evidence.differenceDb).toBeGreaterThan(0);
    expect(Math.abs(down!.interval.startSeconds - 6)).toBeLessThanOrEqual(0.2);
    expect(Math.abs(down!.interval.endSeconds - 7.5)).toBeLessThanOrEqual(0.2);
    expect(down!.evidence.differenceDb).toBeLessThan(0);
  });

  it("reports per affected channel", () => {
    const clean = speech(8, { seed: 1 });
    const stepped = speech(8, { gains: [[3, 5, 12]], seed: 2 });
    const findings = detectLevelChanges([clean, stepped], SR);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.channel).toBe(1);

    const both = detectLevelChanges([speech(8, { gains: [[3, 5, 12]], seed: 1 }), speech(8, { gains: [[3, 5, 12]], seed: 2 })], SR);
    expect(both.map((f) => f.channel).sort()).toEqual([0, 1]);
  });
});

describe("detectLevelChanges: what is not reported", () => {
  it("ignores a short natural emphasis (<=0.4 s)", () => {
    expect(detectLevelChanges([speech(6, { gains: [[2.5, 2.8, 12]] })], SR)).toEqual([]);
    expect(detectLevelChanges([speech(6, { gains: [[2.5, 2.9, -14]] })], SR)).toEqual([]);
  });

  it("ignores uniformly quiet speech", () => {
    expect(detectLevelChanges([speech(5, { levelDb: -50 })], SR)).toEqual([]);
  });

  it("ignores uniformly loud speech", () => {
    expect(detectLevelChanges([speech(5, { levelDb: -6 })], SR)).toEqual([]);
  });

  it("ignores small sustained steps below the reporting threshold", () => {
    expect(detectLevelChanges([speech(8, { gains: [[2, 4, 4]] })], SR)).toEqual([]);
  });

  it("reports nothing with under ~2 s of active speech in total", () => {
    expect(detectLevelChanges([speech(1.5, { gains: [[0.75, 1.5, 12]] })], SR)).toEqual([]);
  });

  it("reports nothing when the deviant stretches leave no baseline outside them", () => {
    // Half the active speech 20 dB above the other half: no majority level to serve as baseline.
    expect(detectLevelChanges([speech(4, { gains: [[2, 4, 20]] })], SR)).toEqual([]);
  });

  it("returns [] for silence, empty input, and a bad sample rate", () => {
    expect(detectLevelChanges([], SR)).toEqual([]);
    expect(detectLevelChanges([new Float32Array(0)], SR)).toEqual([]);
    expect(detectLevelChanges([new Float32Array(SR * 3)], SR)).toEqual([]);
    expect(detectLevelChanges([speech(6, { gains: [[3, 5, 12]] })], 0)).toEqual([]);
    expect(detectLevelChanges([speech(4, { levelDb: -70 })], SR)).toEqual([]);
  });
});

describe("detectLevelChanges: silent windows", () => {
  it("neither creates findings nor dilutes the baseline around and inside speech", () => {
    // Leading/trailing silence, a pause inside the stepped stretch, pauses in normal speech.
    const findings = detectLevelChanges([
      speech(9, { gains: [[3, 5, 12]], pauses: [[0, 0.8], [1.5, 1.9], [4.2, 4.6], [6.5, 7.1], [8, 9]] }),
    ], SR);
    expect(findings).toHaveLength(1);
    const f = findings[0]!;
    expect(Math.abs(f.interval.startSeconds - 3)).toBeLessThanOrEqual(0.2);
    expect(Math.abs(f.interval.endSeconds - 5)).toBeLessThanOrEqual(0.2);
    expect(Math.abs(f.evidence.differenceDb - 12)).toBeLessThanOrEqual(2);
  });

  it("creates no findings for speech with pauses and no step", () => {
    expect(detectLevelChanges([speech(8, { pauses: [[1, 1.5], [3, 4.2], [5.5, 6]] })], SR)).toEqual([]);
  });
});

describe("detectLevelChanges: contract", () => {
  it("returns well-formed findings", () => {
    const findings = detectLevelChanges([speech(8, { gains: [[3, 5, 12]] })], SR);
    expect(findings.length).toBeGreaterThan(0);
    for (const f of findings) {
      expect(f.category).toBe("level-change");
      expect(Number.isInteger(f.channel)).toBe(true);
      expect(f.channel).toBeGreaterThanOrEqual(0);
      expect(f.interval.startSeconds).toBeGreaterThanOrEqual(0);
      expect(f.interval.endSeconds).toBeGreaterThan(f.interval.startSeconds);
      for (const v of [f.evidence.differenceDb, f.evidence.levelDb, f.evidence.baselineDb]) {
        expect(Number.isFinite(v)).toBe(true);
      }
    }
  });

  it("is deterministic", () => {
    const a = detectLevelChanges([speech(8, { gains: [[3, 5, 12]] })], SR);
    const b = detectLevelChanges([speech(8, { gains: [[3, 5, 12]] })], SR);
    expect(a).toEqual(b);
  });
});
