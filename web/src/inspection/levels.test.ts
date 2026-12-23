import { describe, expect, it } from "vitest";
import { detectLevelChanges } from "./levels";

// Speech-like test signal: harmonics with syllabic amplitude modulation plus a
// little noise, normalized so the non-silent parts sit at baseDb, then shaped by
// regions (gain steps, digital silence, or low-level noise "room tone").
function rng(seed: number) { // mulberry32, same as fixtures.ts
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

interface Region { start: number; end: number; gainDb?: number; silence?: boolean; noiseDb?: number }

function synthesize(options: {
  durationSeconds: number; baseDb: number; regions?: Region[];
  sampleRate?: number; seed?: number;
}): Float32Array {
  const sampleRate = options.sampleRate ?? 16000;
  const rand = rng(options.seed ?? 7);
  const total = Math.round(options.durationSeconds * sampleRate);
  const regions = options.regions ?? [];
  const samples = new Float32Array(total);
  for (let i = 0; i < total; i++) {
    const t = i / sampleRate;
    const am = 0.75 + 0.25 * Math.sin(2 * Math.PI * 3.1 * t + 0.7); // syllabic swing, about +/-6 dB
    const carrier =
      Math.sin(2 * Math.PI * 180 * t) +
      0.5 * Math.sin(2 * Math.PI * 360 * t + 1.1) +
      0.25 * Math.sin(2 * Math.PI * 720 * t + 2.3);
    samples[i] = carrier * am * 0.3 + (rand() * 2 - 1) * 0.02;
  }
  // Gain envelope per sample: 0 for silent regions, 10^(gainDb/20) for stepped ones.
  const gain = new Float32Array(total).fill(1);
  for (const r of regions) {
    const from = Math.max(0, Math.round(r.start * sampleRate));
    const to = Math.min(total, Math.round(r.end * sampleRate));
    for (let i = from; i < to; i++) {
      gain[i] = r.silence ? 0 : Math.pow(10, (r.gainDb ?? 0) / 20);
    }
  }
  // Normalize so the unstepped speech sits at baseDb: only unity-gain
  // samples count, so gained and silent regions do not shift the baseline.
  let sum = 0, count = 0;
  for (let i = 0; i < total; i++) {
    if (gain[i] !== 1) continue;
    const s = samples[i]!;
    sum += s * s; count++;
  }
  if (count === 0) // no untouched region: fall back to all non-silent samples
    for (let i = 0; i < total; i++) {
      if (gain[i] === 0) continue;
      const s = samples[i]! * gain[i]!;
      sum += s * s; count++;
    }
  const rms = Math.sqrt(sum / Math.max(1, count));
  const scale = rms > 0 ? Math.pow(10, options.baseDb / 20) / rms : 0;
  for (let i = 0; i < total; i++) samples[i] = samples[i]! * gain[i]! * scale;
  // Room-tone regions replace the signal with low-level noise.
  for (const r of regions) {
    if (r.noiseDb === undefined) continue;
    const from = Math.max(0, Math.round(r.start * sampleRate));
    const to = Math.min(total, Math.round(r.end * sampleRate));
    const amplitude = Math.pow(10, r.noiseDb / 20);
    for (let i = from; i < to; i++) samples[i] = (rand() * 2 - 1) * amplitude;
  }
  return samples;
}

const SR = 16000;

describe("detectLevelChanges", () => {
  it("reports a sustained +12 dB step with signed difference and matching interval", () => {
    const samples = synthesize({
      durationSeconds: 10, baseDb: -24, seed: 11,
      regions: [
        { start: 2.0, end: 2.4, silence: true },
        { start: 4.0, end: 6.0, gainDb: 12 },
        { start: 6.5, end: 7.0, silence: true },
      ],
    });
    const findings = detectLevelChanges([samples], SR);
    expect(findings).toHaveLength(1);
    const f = findings[0]!;
    expect(f.category).toBe("level-change");
    expect(f.channel).toBe(0);
    expect(f.interval.startSeconds).toBeCloseTo(4.0, 1);
    expect(Math.abs(f.interval.startSeconds - 4.0)).toBeLessThanOrEqual(0.35);
    expect(Math.abs(f.interval.endSeconds - 6.0)).toBeLessThanOrEqual(0.35);
    expect(f.evidence.differenceDb).toBeGreaterThan(0);
    expect(Math.abs(f.evidence.differenceDb - 12)).toBeLessThanOrEqual(3);
    expect(f.evidence.levelDb - f.evidence.baselineDb).toBeCloseTo(f.evidence.differenceDb, 1);
    expect(Math.abs(f.evidence.baselineDb - -24)).toBeLessThanOrEqual(2.5);
  });

  it("reports a sustained -12 dB step as a negative difference", () => {
    const samples = synthesize({
      durationSeconds: 10, baseDb: -24, seed: 12,
      regions: [{ start: 4.0, end: 6.0, gainDb: -12 }],
    });
    const findings = detectLevelChanges([samples], SR);
    expect(findings).toHaveLength(1);
    const f = findings[0]!;
    expect(f.evidence.differenceDb).toBeLessThan(0);
    expect(Math.abs(f.evidence.differenceDb - -12)).toBeLessThanOrEqual(3);
    expect(Math.abs(f.interval.startSeconds - 4.0)).toBeLessThanOrEqual(0.35);
    expect(Math.abs(f.interval.endSeconds - 6.0)).toBeLessThanOrEqual(0.35);
  });

  it("reports steps at the +/-10 dB grading bound", () => {
    for (const step of [10, -10]) {
      const samples = synthesize({
        durationSeconds: 10, baseDb: -24, seed: 13,
        regions: [{ start: 3.0, end: 5.5, gainDb: step }],
      });
      const findings = detectLevelChanges([samples], SR);
      expect(findings).toHaveLength(1);
      expect(Math.abs(findings[0]!.evidence.differenceDb - step)).toBeLessThanOrEqual(3);
    }
  });

  it("ignores a short emphasis (0.3 s at +12 dB)", () => {
    const samples = synthesize({
      durationSeconds: 10, baseDb: -24, seed: 14,
      regions: [{ start: 4.0, end: 4.3, gainDb: 12 }],
    });
    expect(detectLevelChanges([samples], SR)).toEqual([]);
  });

  it("ignores uniformly quiet speech", () => {
    const samples = synthesize({
      durationSeconds: 10, baseDb: -45, seed: 15,
      regions: [{ start: 3.0, end: 3.5, silence: true }],
    });
    expect(detectLevelChanges([samples], SR)).toEqual([]);
  });

  it("ignores uniformly loud speech", () => {
    const samples = synthesize({ durationSeconds: 10, baseDb: -6, seed: 16 });
    expect(detectLevelChanges([samples], SR)).toEqual([]);
  });

  it("reports nothing with under 2 s of active speech in total", () => {
    const samples = synthesize({
      durationSeconds: 1.5, baseDb: -24, seed: 17,
      regions: [{ start: 0.5, end: 1.3, gainDb: 12 }],
    });
    expect(detectLevelChanges([samples], SR)).toEqual([]);
  });

  it("reports nothing when there is no baseline outside the candidate", () => {
    // One sustained level for the whole buffer: no outside context to compare.
    const samples = synthesize({ durationSeconds: 3, baseDb: -24, seed: 18 });
    expect(detectLevelChanges([samples], SR)).toEqual([]);
  });

  it("returns [] for silence, empty channels and empty input", () => {
    expect(detectLevelChanges([new Float32Array(SR * 4)], SR)).toEqual([]);
    expect(detectLevelChanges([new Float32Array(0)], SR)).toEqual([]);
    expect(detectLevelChanges([], SR)).toEqual([]);
    expect(detectLevelChanges([new Float32Array(SR)], 0)).toEqual([]);
  });

  it("excludes silent windows inside the stepped segment without splitting or diluting", () => {
    const samples = synthesize({
      durationSeconds: 10, baseDb: -24, seed: 19,
      regions: [
        { start: 1.5, end: 2.0, silence: true },
        { start: 4.0, end: 6.5, gainDb: 12 },
        { start: 5.0, end: 5.4, silence: true }, // pause inside the step
      ],
    });
    const findings = detectLevelChanges([samples], SR);
    expect(findings).toHaveLength(1);
    const f = findings[0]!;
    expect(Math.abs(f.interval.startSeconds - 4.0)).toBeLessThanOrEqual(0.35);
    expect(Math.abs(f.interval.endSeconds - 6.5)).toBeLessThanOrEqual(0.35);
    expect(Math.abs(f.evidence.differenceDb - 12)).toBeLessThanOrEqual(3);
  });

  it("creates no findings from pauses between speech at one level", () => {
    const samples = synthesize({
      durationSeconds: 10, baseDb: -24, seed: 20,
      regions: [
        { start: 2.0, end: 2.6, silence: true },
        { start: 5.0, end: 5.3, silence: true },
        { start: 8.0, end: 9.0, silence: true },
      ],
    });
    expect(detectLevelChanges([samples], SR)).toEqual([]);
  });

  it("excludes low-level room-tone pauses from the baseline", () => {
    const samples = synthesize({
      durationSeconds: 10, baseDb: -24, seed: 21,
      regions: [
        { start: 2.0, end: 2.5, noiseDb: -60 },
        { start: 4.0, end: 6.0, gainDb: 12 },
        { start: 7.0, end: 7.6, noiseDb: -60 },
      ],
    });
    const findings = detectLevelChanges([samples], SR);
    expect(findings).toHaveLength(1);
    expect(Math.abs(findings[0]!.evidence.differenceDb - 12)).toBeLessThanOrEqual(3);
  });

  it("reports one finding per affected channel", () => {
    const up = synthesize({
      durationSeconds: 10, baseDb: -24, seed: 22,
      regions: [{ start: 4.0, end: 6.0, gainDb: 12 }],
    });
    const down = synthesize({
      durationSeconds: 10, baseDb: -24, seed: 23,
      regions: [{ start: 2.0, end: 3.5, gainDb: -12 }],
    });
    const uniform = synthesize({ durationSeconds: 10, baseDb: -24, seed: 24 });
    const findings = detectLevelChanges([up, down, uniform], SR);
    expect(findings).toHaveLength(2);
    expect(findings.map((f) => f.channel).sort()).toEqual([0, 1]);
    expect(findings.find((f) => f.channel === 0)!.evidence.differenceDb).toBeGreaterThan(0);
    expect(findings.find((f) => f.channel === 1)!.evidence.differenceDb).toBeLessThan(0);
  });

  it("reports a step at the buffer start against a one-sided baseline", () => {
    const samples = synthesize({
      durationSeconds: 8, baseDb: -24, seed: 25,
      regions: [{ start: 0, end: 2.0, gainDb: -12 }],
    });
    const findings = detectLevelChanges([samples], SR);
    expect(findings).toHaveLength(1);
    const f = findings[0]!;
    expect(Math.abs(f.interval.startSeconds - 0)).toBeLessThanOrEqual(0.35);
    expect(Math.abs(f.interval.endSeconds - 2.0)).toBeLessThanOrEqual(0.35);
    expect(Math.abs(f.evidence.differenceDb - -12)).toBeLessThanOrEqual(3);
  });

  it("reports two well-separated steps as two findings", () => {
    const samples = synthesize({
      durationSeconds: 12, baseDb: -24, seed: 26,
      regions: [
        { start: 2.0, end: 3.5, gainDb: 12 },
        { start: 7.0, end: 8.5, gainDb: -12 },
      ],
    });
    const findings = detectLevelChanges([samples], SR);
    expect(findings).toHaveLength(2);
    const first = findings[0]!;
    expect(Math.abs(first.interval.startSeconds - 2.0)).toBeLessThanOrEqual(0.35);
    expect(first.evidence.differenceDb).toBeGreaterThan(0);
    const second = findings[1]!;
    expect(Math.abs(second.interval.startSeconds - 7.0)).toBeLessThanOrEqual(0.35);
    expect(second.evidence.differenceDb).toBeLessThan(0);
  });
});
