// Tests for detectGapsAndNoise (#24). Signals are built from the same primitives as
// fixtures.ts (mulberry32 noise, modulated 170/340 Hz speech-like tone) so the
// detector is exercised against the repo's own signal conventions.
import { describe, expect, it } from "vitest";
import { detectGapsAndNoise } from "./gaps-noise";
import type { GapNoiseFinding } from "./gaps-noise";

const SR = 48000;

function rng(seed: number) { // mulberry32, same generator as fixtures.ts
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

const zeros = (seconds: number) => new Float32Array(Math.round(seconds * SR));

function noise(seconds: number, amp: number, rand: () => number) {
  const out = new Float32Array(Math.round(seconds * SR));
  for (let i = 0; i < out.length; i++) out[i] = (rand() * 2 - 1) * amp;
  return out;
}

function tone(seconds: number, freq: number, amp: number, t0 = 0) {
  const out = new Float32Array(Math.round(seconds * SR));
  for (let i = 0; i < out.length; i++) out[i] = amp * Math.sin(2 * Math.PI * freq * (t0 + i / SR));
  return out;
}

// Speech-like signal matching fixtures.ts: modulated tone over faint room tone.
function speech(seconds: number, amp: number, rand: () => number, t0 = 0) {
  const out = new Float32Array(Math.round(seconds * SR));
  for (let i = 0; i < out.length; i++) {
    const t = t0 + i / SR;
    const burst = (t % 0.8) < 0.55 ? 1 : 0.15;
    out[i] = burst * amp * Math.sin(2 * Math.PI * 170 * t)
      + burst * amp * 0.27 * Math.sin(2 * Math.PI * 340 * t)
      + (rand() * 2 - 1) * 0.002;
  }
  return out;
}

function concat(...parts: Float32Array[]) {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) { out.set(p, offset); offset += p.length; }
  return out;
}

const ROOM = 0.004; // steady room tone, about -53 dBFS RMS
const rise = (db: number) => ROOM * Math.pow(10, db / 20);

const categories = (findings: GapNoiseFinding[]) => findings.map((f) => f.category);
const near = (value: number, expected: number, tol = 0.35) => Math.abs(value - expected) <= tol;

describe("detectGapsAndNoise silence", () => {
  it("flags a digital silence gap of 3 s between speech", () => {
    const rand = rng(11);
    const channel = concat(speech(2, 0.22, rand, 0), zeros(3), speech(3, 0.22, rand, 5));
    const findings = detectGapsAndNoise([channel], SR);
    expect(findings).toHaveLength(1);
    const finding = findings[0]!;
    expect(finding.category).toBe("silence");
    expect(finding.channel).toBe(0);
    expect(near(finding.interval.startSeconds, 2)).toBe(true);
    expect(near(finding.interval.endSeconds, 5)).toBe(true);
    expect(finding.evidence.durationSeconds).toBeGreaterThanOrEqual(2.5);
  });

  it("does not flag a ~1 s gap", () => {
    const rand = rng(12);
    const channel = concat(speech(2, 0.22, rand, 0), zeros(1), speech(5, 0.22, rand, 3));
    expect(detectGapsAndNoise([channel], SR)).toEqual([]);
  });

  it("flags near-digital silence (very low level noise) as a gap", () => {
    const rand = rng(13);
    const channel = concat(speech(2, 0.22, rand, 0), noise(3, 1e-4, rand), speech(3, 0.22, rand, 5));
    const findings = detectGapsAndNoise([channel], SR);
    expect(categories(findings)).toEqual(["silence"]);
    expect(near(findings[0]!.interval.startSeconds, 2)).toBe(true);
    expect(near(findings[0]!.interval.endSeconds, 5)).toBe(true);
  });

  it("reports one merged finding for a 5 s gap (no double-counting)", () => {
    const rand = rng(14);
    const channel = concat(speech(1, 0.22, rand, 0), zeros(5), speech(2, 0.22, rand, 6));
    const findings = detectGapsAndNoise([channel], SR);
    expect(categories(findings)).toEqual(["silence"]);
    expect(near(findings[0]!.interval.startSeconds, 1)).toBe(true);
    expect(near(findings[0]!.interval.endSeconds, 6)).toBe(true);
  });

  it("does not treat quiet speech as silence", () => {
    const rand = rng(15);
    expect(detectGapsAndNoise([speech(6, 0.02, rand, 0)], SR)).toEqual([]);
  });

  it("does not treat steady room tone as silence or noise", () => {
    for (const amp of [0.004, 0.002]) {
      expect(detectGapsAndNoise([noise(8, amp, rng(16))], SR)).toEqual([]);
    }
  });
});

describe("detectGapsAndNoise intentional pauses", () => {
  it("ignores silence fully covered by an intentional pause", () => {
    const rand = rng(21);
    const channel = concat(speech(1, 0.22, rand, 0), zeros(6), speech(1, 0.22, rand, 7));
    const findings = detectGapsAndNoise([channel], SR, { intentionalPauses: [{ start: 1, end: 7 }] });
    expect(findings).toEqual([]);
  });

  it("reports an uncovered remainder of at least 2.5 s", () => {
    const rand = rng(22);
    const channel = concat(speech(1, 0.22, rand, 0), zeros(6), speech(1, 0.22, rand, 7));
    const findings = detectGapsAndNoise([channel], SR, { intentionalPauses: [{ start: 1, end: 3 }] });
    expect(categories(findings)).toEqual(["silence"]);
    expect(near(findings[0]!.interval.startSeconds, 3)).toBe(true);
    expect(near(findings[0]!.interval.endSeconds, 7)).toBe(true);
  });

  it("drops an uncovered remainder shorter than 2.5 s", () => {
    const rand = rng(23);
    const channel = concat(speech(1, 0.22, rand, 0), zeros(5), speech(2, 0.22, rand, 6));
    const findings = detectGapsAndNoise([channel], SR, { intentionalPauses: [{ start: 1, end: 3.7 }] });
    expect(findings).toEqual([]);
  });

  it("splits a gap around a short intentional pause", () => {
    const rand = rng(24);
    const channel = concat(speech(1, 0.22, rand, 0), zeros(6), speech(1, 0.22, rand, 7));
    const findings = detectGapsAndNoise([channel], SR, { intentionalPauses: [{ start: 3.5, end: 3.7 }] });
    expect(categories(findings)).toEqual(["silence", "silence"]);
    expect(near(findings[0]!.interval.startSeconds, 1)).toBe(true);
    expect(near(findings[0]!.interval.endSeconds, 3.5)).toBe(true);
    expect(near(findings[1]!.interval.startSeconds, 3.7)).toBe(true);
    expect(near(findings[1]!.interval.endSeconds, 7)).toBe(true);
  });

  it("ignores malformed pauses", () => {
    const rand = rng(25);
    const channel = concat(speech(1, 0.22, rand, 0), zeros(6), speech(1, 0.22, rand, 7));
    const findings = detectGapsAndNoise([channel], SR, {
      intentionalPauses: [{ start: 3, end: 3 }, { start: Number.NaN, end: 2 }, { start: 5, end: 2 }],
    });
    expect(categories(findings)).toEqual(["silence"]);
    expect(near(findings[0]!.interval.startSeconds, 1)).toBe(true);
    expect(near(findings[0]!.interval.endSeconds, 7)).toBe(true);
  });
});

describe("detectGapsAndNoise noise floor", () => {
  it("flags a sustained +15 dB noise floor rise of 3 s", () => {
    const rand = rng(31);
    const channel = concat(noise(2, ROOM, rand), noise(3, rise(15), rand), noise(3, ROOM, rand));
    const findings = detectGapsAndNoise([channel], SR);
    expect(findings).toHaveLength(1);
    const finding = findings[0]!;
    expect(finding.category).toBe("noise");
    expect(finding.channel).toBe(0);
    expect(near(finding.interval.startSeconds, 2)).toBe(true);
    expect(near(finding.interval.endSeconds, 5)).toBe(true);
    expect(finding.evidence.differenceDb).toBeDefined();
    expect(finding.evidence.differenceDb!).toBeGreaterThan(0);
    expect(Math.abs(finding.evidence.differenceDb! - 15)).toBeLessThanOrEqual(4);
    expect(finding.evidence.noiseFloorDb).toBeDefined();
    expect(finding.evidence.baselineDb).toBeDefined();
    expect(finding.evidence.durationSeconds).toBeGreaterThanOrEqual(1.8);
  });

  it("does not flag a ~1 s burst", () => {
    const rand = rng(32);
    const channel = concat(noise(2, ROOM, rand), noise(1, rise(15), rand), noise(5, ROOM, rand));
    expect(detectGapsAndNoise([channel], SR)).toEqual([]);
  });

  it("does not flag a modest +6 dB rise", () => {
    const rand = rng(33);
    const channel = concat(noise(2, ROOM, rand), noise(3, rise(6), rand), noise(3, ROOM, rand));
    expect(detectGapsAndNoise([channel], SR)).toEqual([]);
  });

  it("reports separate bursts as separate findings", () => {
    const rand = rng(34);
    const channel = concat(
      noise(1, ROOM, rand), noise(2, rise(15), rand), noise(2, ROOM, rand),
      noise(2, rise(15), rand), noise(1, ROOM, rand),
    );
    const findings = detectGapsAndNoise([channel], SR);
    expect(categories(findings)).toEqual(["noise", "noise"]);
    expect(near(findings[0]!.interval.startSeconds, 1)).toBe(true);
    expect(near(findings[0]!.interval.endSeconds, 3)).toBe(true);
    expect(near(findings[1]!.interval.startSeconds, 5)).toBe(true);
    expect(near(findings[1]!.interval.endSeconds, 7)).toBe(true);
  });

  it("does not mistake modulated speech for a noise floor rise", () => {
    const rand = rng(35);
    const channel = concat(noise(2, ROOM, rand), speech(6, 0.22, rand, 2));
    expect(detectGapsAndNoise([channel], SR)).toEqual([]);
  });

  it("does not mistake a steady tonal signal for a noise floor rise", () => {
    const rand = rng(36);
    const channel = concat(noise(2, ROOM, rand), tone(4, 170, 0.05, 2), noise(2, ROOM, rand));
    expect(detectGapsAndNoise([channel], SR)).toEqual([]);
  });
});

describe("detectGapsAndNoise missing evidence", () => {
  it("reports nothing for empty or tiny input", () => {
    expect(detectGapsAndNoise([], SR)).toEqual([]);
    expect(detectGapsAndNoise([new Float32Array(0)], SR)).toEqual([]);
    expect(detectGapsAndNoise([new Float32Array(100)], SR)).toEqual([]);
    expect(detectGapsAndNoise([noise(1, 0.01, rng(41))], 0)).toEqual([]);
  });

  it("reports nothing for a uniformly elevated floor with no context to compare", () => {
    expect(detectGapsAndNoise([noise(8, 0.02, rng(42))], SR)).toEqual([]);
  });

  it("reports no noise finding when a burst has no surrounding floor", () => {
    const rand = rng(43);
    const channel = concat(noise(3, rise(15), rand), zeros(5));
    const findings = detectGapsAndNoise([channel], SR);
    expect(findings.filter((f) => f.category === "noise")).toEqual([]);
    expect(categories(findings)).toEqual(["silence"]);
  });
});

describe("detectGapsAndNoise channels and independence", () => {
  it("measures silence and noise independently", () => {
    // A long silent gap inside otherwise steady room tone yields silence only.
    const randA = rng(51);
    const withGap = concat(noise(2, ROOM, randA), zeros(3), noise(3, ROOM, randA));
    expect(categories(detectGapsAndNoise([withGap], SR))).toEqual(["silence"]);

    // An elevated floor with no long gap yields noise only.
    const randB = rng(52);
    const withBurst = concat(noise(2, ROOM, randB), noise(3, rise(15), randB), noise(3, ROOM, randB));
    expect(categories(detectGapsAndNoise([withBurst], SR))).toEqual(["noise"]);
  });

  it("reports findings per channel with correct channel indices", () => {
    const randA = rng(53);
    const chA = concat(speech(2, 0.22, randA, 0), zeros(3), speech(3, 0.22, randA, 5));
    const randB = rng(54);
    const chB = concat(noise(2, ROOM, randB), noise(3, rise(15), randB), noise(3, ROOM, randB));
    const findings = detectGapsAndNoise([chA, chB], SR);
    expect(findings).toHaveLength(2);
    expect(findings[0]!.channel).toBe(0);
    expect(findings[0]!.category).toBe("silence");
    expect(findings[1]!.channel).toBe(1);
    expect(findings[1]!.category).toBe("noise");
    expect(detectGapsAndNoise([chA], SR)).toHaveLength(1);
    expect(detectGapsAndNoise([chB], SR)).toHaveLength(1);
  });
});
