import { describe, expect, it } from "vitest";

import { detectGapsAndNoise } from "./gaps-noise";

// Deterministic fixtures: mulberry32, the same generator fixtures.ts uses (#18).
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SR = 48000;

/** Uniform seeded noise at the given RMS level (dBFS). The bounded peak keeps silence tests deterministic. */
function noise(seconds: number, seed: number, rmsDb: number): Float32Array {
  const rand = rng(seed);
  const amplitude = Math.pow(10, rmsDb / 20) * Math.sqrt(3);
  const out = new Float32Array(Math.round(seconds * SR));
  for (let i = 0; i < out.length; i++) out[i] = (rand() * 2 - 1) * amplitude;
  return out;
}

/** Exact digital silence, or near-digital silence when a seed is given. */
function silence(seconds: number, seed?: number, rmsDb = -80): Float32Array {
  if (seed === undefined) return new Float32Array(Math.round(seconds * SR));
  return noise(seconds, seed, rmsDb);
}

function concat(...parts: Float32Array[]): Float32Array {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

/** Speech-like amplitude-modulated tone (fixture style): 0.55 s loud / 0.25 s quiet cycles. */
function speech(seconds: number, loudAmplitude: number, quietAmplitude: number): Float32Array {
  const out = new Float32Array(Math.round(seconds * SR));
  for (let i = 0; i < out.length; i++) {
    const t = i / SR;
    const amplitude = t % 0.8 < 0.55 ? loudAmplitude : quietAmplitude;
    out[i] = amplitude * Math.sin(2 * Math.PI * 170 * t) + amplitude * 0.5 * Math.sin(2 * Math.PI * 340 * t);
  }
  return out;
}

const ROOM_TONE_DB = -50;

describe("detectGapsAndNoise silence", () => {
  it("flags a digital silence gap of 2.5 s or more, interval within 0.35 s", () => {
    // Room tone with a 3 s digital gap at [4, 7].
    const channel = concat(noise(4, 1, ROOM_TONE_DB), silence(3), noise(5, 2, ROOM_TONE_DB));
    const findings = detectGapsAndNoise([channel], SR);
    expect(findings).toHaveLength(1);
    const finding = findings[0]!;
    expect(finding.category).toBe("silence");
    expect(finding.channel).toBe(0);
    expect(Math.abs(finding.interval.startSeconds - 4)).toBeLessThanOrEqual(0.35);
    expect(Math.abs(finding.interval.endSeconds - 7)).toBeLessThanOrEqual(0.35);
    expect(finding.evidence.durationSeconds).toBeCloseTo(3, 1);
  });

  it("does not flag a ~1 s gap", () => {
    const channel = concat(noise(4, 1, ROOM_TONE_DB), silence(1), noise(4, 2, ROOM_TONE_DB));
    expect(detectGapsAndNoise([channel], SR)).toEqual([]);
  });

  it("flags near-digital silence and reports its floor", () => {
    const channel = concat(noise(4, 1, ROOM_TONE_DB), silence(3, 7, -80), noise(5, 2, ROOM_TONE_DB));
    const findings = detectGapsAndNoise([channel], SR);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.category).toBe("silence");
    expect(findings[0]!.evidence.noiseFloorDb).toBeDefined();
    expect(findings[0]!.evidence.noiseFloorDb!).toBeLessThan(-60);
  });

  it("respects intentional pauses that cover the whole gap", () => {
    const channel = concat(noise(4, 1, ROOM_TONE_DB), silence(3), noise(5, 2, ROOM_TONE_DB));
    const findings = detectGapsAndNoise([channel], SR, { intentionalPauses: [{ start: 4, end: 7 }] });
    expect(findings).toEqual([]);
  });

  it("reports an uncovered remainder of 2.5 s or more for the remainder", () => {
    // 6 s gap at [2, 8]; the pause [3, 5] leaves a 3 s remainder at [5, 8].
    const channel = concat(noise(2, 1, ROOM_TONE_DB), silence(6), noise(4, 2, ROOM_TONE_DB));
    const findings = detectGapsAndNoise([channel], SR, { intentionalPauses: [{ start: 3, end: 5 }] });
    expect(findings).toHaveLength(1);
    const finding = findings[0]!;
    expect(finding.category).toBe("silence");
    expect(Math.abs(finding.interval.startSeconds - 5)).toBeLessThanOrEqual(0.35);
    expect(Math.abs(finding.interval.endSeconds - 8)).toBeLessThanOrEqual(0.35);
    expect(finding.evidence.durationSeconds).toBeCloseTo(3, 1);
  });

  it("does not report remainders shorter than 2.5 s", () => {
    // 3 s gap at [4, 7]; the pause [5, 6] leaves two 1 s remainders.
    const channel = concat(noise(4, 1, ROOM_TONE_DB), silence(3), noise(5, 2, ROOM_TONE_DB));
    const findings = detectGapsAndNoise([channel], SR, { intentionalPauses: [{ start: 5, end: 6 }] });
    expect(findings).toEqual([]);
  });

  it("flags gaps at the channel start and end", () => {
    const atStart = concat(silence(3), noise(5, 1, ROOM_TONE_DB));
    const startFindings = detectGapsAndNoise([atStart], SR);
    expect(startFindings).toHaveLength(1);
    expect(Math.abs(startFindings[0]!.interval.startSeconds - 0)).toBeLessThanOrEqual(0.35);
    expect(Math.abs(startFindings[0]!.interval.endSeconds - 3)).toBeLessThanOrEqual(0.35);

    const atEnd = concat(noise(5, 1, ROOM_TONE_DB), silence(3));
    const endFindings = detectGapsAndNoise([atEnd], SR);
    expect(endFindings).toHaveLength(1);
    expect(Math.abs(endFindings[0]!.interval.startSeconds - 5)).toBeLessThanOrEqual(0.35);
    expect(Math.abs(endFindings[0]!.interval.endSeconds - 8)).toBeLessThanOrEqual(0.35);
  });

  it("reports two separate gaps as two findings", () => {
    const channel = concat(
      noise(2, 1, ROOM_TONE_DB),
      silence(3),
      noise(2, 2, ROOM_TONE_DB),
      silence(3),
      noise(2, 3, ROOM_TONE_DB),
    );
    const findings = detectGapsAndNoise([channel], SR);
    expect(findings).toHaveLength(2);
    expect(findings.map((f) => f.category)).toEqual(["silence", "silence"]);
    expect(Math.abs(findings[0]!.interval.startSeconds - 2)).toBeLessThanOrEqual(0.35);
    expect(Math.abs(findings[1]!.interval.startSeconds - 7)).toBeLessThanOrEqual(0.35);
  });

  it("does not mistake quiet speech for silence", () => {
    const channel = speech(10, 0.02, 0.002);
    expect(detectGapsAndNoise([channel], SR)).toEqual([]);
  });

  it("reports nothing for steady room tone", () => {
    expect(detectGapsAndNoise([noise(10, 3, ROOM_TONE_DB)], SR)).toEqual([]);
  });
});

describe("detectGapsAndNoise noise", () => {
  it("flags a sustained ~15 dB rise of the noise floor with a signed difference", () => {
    // Room tone at -50 dBFS with a 3 s burst at -35 dBFS ([4, 7]), i.e. +15 dB.
    const channel = concat(noise(4, 1, ROOM_TONE_DB), noise(3, 2, -35), noise(5, 3, ROOM_TONE_DB));
    const findings = detectGapsAndNoise([channel], SR);
    expect(findings).toHaveLength(1);
    const finding = findings[0]!;
    expect(finding.category).toBe("noise");
    expect(finding.channel).toBe(0);
    expect(Math.abs(finding.interval.startSeconds - 4)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(finding.interval.endSeconds - 7)).toBeLessThanOrEqual(0.5);
    expect(finding.evidence.differenceDb).toBeDefined();
    expect(finding.evidence.differenceDb!).toBeGreaterThan(0);
    expect(Math.abs(finding.evidence.differenceDb! - 15)).toBeLessThanOrEqual(4);
    expect(Math.abs(finding.evidence.baselineDb! - ROOM_TONE_DB)).toBeLessThanOrEqual(4);
    expect(Math.abs(finding.evidence.noiseFloorDb! - -35)).toBeLessThanOrEqual(4);
    expect(finding.evidence.durationSeconds).toBeCloseTo(3, 0);
  });

  it("reports the measured difference for a larger rise", () => {
    const channel = concat(noise(4, 1, ROOM_TONE_DB), noise(3, 2, -30), noise(5, 3, ROOM_TONE_DB));
    const findings = detectGapsAndNoise([channel], SR);
    expect(findings).toHaveLength(1);
    expect(Math.abs(findings[0]!.evidence.differenceDb! - 20)).toBeLessThanOrEqual(4);
  });

  it("does not flag a rise below the threshold", () => {
    // +8 dB for 3 s: below the ~15 dB the issue asks to flag.
    const channel = concat(noise(4, 1, ROOM_TONE_DB), noise(3, 2, -42), noise(5, 3, ROOM_TONE_DB));
    expect(detectGapsAndNoise([channel], SR)).toEqual([]);
  });

  it("does not flag a burst shorter than 2 s", () => {
    const channel = concat(noise(4, 1, ROOM_TONE_DB), noise(1, 2, -30), noise(6, 3, ROOM_TONE_DB));
    expect(detectGapsAndNoise([channel], SR)).toEqual([]);
  });

  it("does not mistake speech for noise", () => {
    expect(detectGapsAndNoise([speech(10, 0.22, 0.033)], SR)).toEqual([]);
  });

  it("does not mistake a speech segment amid room tone for noise", () => {
    const channel = concat(noise(2, 11, ROOM_TONE_DB), speech(6, 0.22, 0.033), noise(2, 12, ROOM_TONE_DB));
    expect(detectGapsAndNoise([channel], SR)).toEqual([]);
  });

  it("reports two separate bursts as two findings", () => {
    const channel = concat(
      noise(2, 1, ROOM_TONE_DB),
      noise(3, 2, -35),
      noise(2, 3, ROOM_TONE_DB),
      noise(3, 4, -35),
      noise(2, 5, ROOM_TONE_DB),
    );
    const findings = detectGapsAndNoise([channel], SR);
    expect(findings).toHaveLength(2);
    expect(findings.map((f) => f.category)).toEqual(["noise", "noise"]);
    expect(Math.abs(findings[0]!.interval.startSeconds - 2)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(findings[1]!.interval.startSeconds - 7)).toBeLessThanOrEqual(0.5);
  });
});

describe("detectGapsAndNoise independence and missing evidence", () => {
  it("yields silence only for a long gap inside steady room tone", () => {
    const channel = concat(noise(4, 1, ROOM_TONE_DB), silence(3), noise(5, 2, ROOM_TONE_DB));
    const findings = detectGapsAndNoise([channel], SR);
    expect(findings.map((f) => f.category)).toEqual(["silence"]);
  });

  it("yields noise only for an elevated floor with no long gap", () => {
    const channel = concat(noise(4, 1, ROOM_TONE_DB), noise(3, 2, -35), noise(5, 3, ROOM_TONE_DB));
    const findings = detectGapsAndNoise([channel], SR);
    expect(findings.map((f) => f.category)).toEqual(["noise"]);
  });

  it("reports per-channel findings with the right channel index", () => {
    const withGap = concat(noise(4, 1, ROOM_TONE_DB), silence(3), noise(5, 2, ROOM_TONE_DB));
    const withBurst = concat(noise(4, 1, ROOM_TONE_DB), noise(3, 2, -35), noise(5, 3, ROOM_TONE_DB));
    const findings = detectGapsAndNoise([withGap, withBurst], SR);
    expect(findings).toHaveLength(2);
    expect(findings[0]!.channel).toBe(0);
    expect(findings[0]!.category).toBe("silence");
    expect(findings[1]!.channel).toBe(1);
    expect(findings[1]!.category).toBe("noise");
  });

  it("reports nothing when evidence is missing", () => {
    expect(detectGapsAndNoise([], SR)).toEqual([]);
    expect(detectGapsAndNoise([new Float32Array(0)], SR)).toEqual([]);
    // Uniform elevated noise: no surrounding floor to compare against.
    expect(detectGapsAndNoise([noise(10, 5, -35)], SR)).toEqual([]);
    // Invalid sample rate.
    expect(detectGapsAndNoise([noise(1, 1, ROOM_TONE_DB)], 0)).toEqual([]);
  });

  it("is deterministic", () => {
    const channel = concat(noise(4, 1, ROOM_TONE_DB), silence(3), noise(3, 2, -35), noise(2, 3, ROOM_TONE_DB));
    expect(detectGapsAndNoise([channel], SR)).toEqual(detectGapsAndNoise([channel], SR));
  });

  it("reports durationSeconds matching the interval length", () => {
    const channel = concat(noise(4, 1, ROOM_TONE_DB), silence(3), noise(3, 2, -35), noise(2, 3, ROOM_TONE_DB));
    for (const finding of detectGapsAndNoise([channel], SR)) {
      expect(finding.evidence.durationSeconds).toBeCloseTo(
        finding.interval.endSeconds - finding.interval.startSeconds,
        3,
      );
    }
  });
});
