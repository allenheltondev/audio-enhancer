import { describe, expect, it } from "vitest";
import { validateFinding } from "./finding";
import {
  detectGapsAndNoise,
  LEVEL_FLOOR_DB,
  MIN_SILENCE_SECONDS,
  NOISE_RISE_DB,
  SILENCE_PEAK,
} from "./gaps-noise";

const SR = 48000;
// mulberry32, same generator as fixtures.ts so seeded noise is reproducible.
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Builds one channel from [seconds, fill] segments; fill gets the global sample index. */
function channel(
  segments: ReadonlyArray<readonly [number, (i: number) => number]>,
  sampleRate = SR,
): Float32Array {
  const counts = segments.map(([s]) => Math.round(s * sampleRate));
  const out = new Float32Array(counts.reduce((n, c) => n + c, 0));
  let at = 0;
  for (let k = 0; k < segments.length; k++) {
    const fill = segments[k]![1];
    for (let i = 0; i < counts[k]!; i++) {
      out[at] = fill(at);
      at++;
    }
  }
  return out;
}

const zeros = () => 0;
const tone = (amplitude: number, sampleRate = SR, hz = 170) =>
  (i: number) => amplitude * Math.sin((2 * Math.PI * hz * i) / sampleRate);
const noise = (amplitude: number, seed: number) => {
  const rand = rng(seed);
  return () => (rand() * 2 - 1) * amplitude;
};
/** Speech-like amplitude-modulated tone over a floor, mirroring fixtures.ts. */
const speech = (amplitude: number, floor: (i: number) => number, sampleRate = SR) =>
  (i: number) => {
    const t = i / sampleRate;
    const burst = (t % 0.8) < 0.55 ? 1 : 0.15;
    return burst * amplitude * Math.sin((2 * Math.PI * 170 * i) / sampleRate) + floor(i);
  };

const categories = (findings: Array<{ category: string }>) => findings.map((f) => f.category);

describe("silence gaps", () => {
  it("reports a digital silence gap of >= 2.5 s once, with the gap's interval", () => {
    const ch = channel([[2, tone(0.2)], [3, zeros], [2, tone(0.2)]]);
    const findings = detectGapsAndNoise([ch], SR);
    expect(findings).toHaveLength(1);
    const f = findings[0]!;
    expect(f.category).toBe("silence");
    expect(f.channel).toBe(0);
    expect(Math.abs(f.interval.startSeconds - 2)).toBeLessThanOrEqual(0.35);
    expect(Math.abs(f.interval.endSeconds - 5)).toBeLessThanOrEqual(0.35);
    expect(Math.abs(f.evidence.durationSeconds - 3)).toBeLessThanOrEqual(0.35);
    expect(f.evidence.noiseFloorDb).toBe(LEVEL_FLOOR_DB);
    expect(validateFinding(f).ok).toBe(true);
  });

  it("reports a near-digital gap (dither under the silence peak)", () => {
    const ch = channel([[2, tone(0.2)], [3, noise(SILENCE_PEAK / 2, 7)], [2, tone(0.2)]]);
    expect(categories(detectGapsAndNoise([ch], SR))).toEqual(["silence"]);
  });

  it("ignores a gap of about a second", () => {
    const ch = channel([[2, tone(0.2)], [1, zeros], [2, tone(0.2)]]);
    expect(detectGapsAndNoise([ch], SR)).toEqual([]);
  });

  it("pins the 2.5 s threshold at the boundary", () => {
    const at = channel([[2, tone(0.2)], [MIN_SILENCE_SECONDS, zeros], [2, tone(0.2)]]);
    expect(categories(detectGapsAndNoise([at], SR))).toEqual(["silence"]);
    const below = channel([[2, tone(0.2)], [2.4, zeros], [2, tone(0.2)]]);
    expect(detectGapsAndNoise([below], SR)).toEqual([]);
  });

  it("reports a silent run at the end of the channel", () => {
    const ch = channel([[7, tone(0.2)], [3, zeros]]);
    const findings = detectGapsAndNoise([ch], SR);
    expect(categories(findings)).toEqual(["silence"]);
    expect(Math.abs(findings[0]!.interval.startSeconds - 7)).toBeLessThanOrEqual(0.35);
    expect(Math.abs(findings[0]!.interval.endSeconds - 10)).toBeLessThanOrEqual(0.35);
  });

  it("reports two separate gaps as two findings", () => {
    const ch = channel([
      [1, tone(0.2)], [3, zeros], [1, tone(0.2)], [3, zeros], [1, tone(0.2)],
    ]);
    const findings = detectGapsAndNoise([ch], SR);
    expect(findings).toHaveLength(2);
    expect(categories(findings)).toEqual(["silence", "silence"]);
    expect(Math.abs(findings[0]!.interval.startSeconds - 1)).toBeLessThanOrEqual(0.35);
    expect(Math.abs(findings[1]!.interval.startSeconds - 5)).toBeLessThanOrEqual(0.35);
  });

  it("merges overlapping frames into one finding per event", () => {
    const ch = channel([[1, tone(0.2)], [6, zeros], [1, tone(0.2)]]);
    const findings = detectGapsAndNoise([ch], SR);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.category).toBe("silence");
    expect(Math.abs(findings[0]!.interval.startSeconds - 1)).toBeLessThanOrEqual(0.35);
    expect(Math.abs(findings[0]!.interval.endSeconds - 7)).toBeLessThanOrEqual(0.35);
  });

  it("respects intentional pauses", () => {
    const ch = channel([[2, tone(0.2)], [4, zeros], [2, tone(0.2)]]); // gap [2, 6]
    // Fully covered -> nothing.
    expect(detectGapsAndNoise([ch], SR, { intentionalPauses: [{ start: 2, end: 6 }] })).toEqual([]);
    // Overlapping pauses merge to the same cover.
    expect(detectGapsAndNoise([ch], SR, {
      intentionalPauses: [{ start: 2, end: 4 }, { start: 3.5, end: 6 }],
    })).toEqual([]);
    // An uncovered remainder of 3 s is reported for the remainder.
    const rest = detectGapsAndNoise([ch], SR, { intentionalPauses: [{ start: 2, end: 3 }] });
    expect(categories(rest)).toEqual(["silence"]);
    expect(Math.abs(rest[0]!.interval.startSeconds - 3)).toBeLessThanOrEqual(0.35);
    expect(Math.abs(rest[0]!.interval.endSeconds - 6)).toBeLessThanOrEqual(0.35);
    // Remainders below 2.5 s are not reported.
    expect(detectGapsAndNoise([ch], SR, { intentionalPauses: [{ start: 2, end: 4.5 }] })).toEqual([]);
    expect(detectGapsAndNoise([ch], SR, { intentionalPauses: [{ start: 3, end: 5 }] })).toEqual([]);
  });

  it("ignores pauses that do not overlap the gap", () => {
    const ch = channel([[2, tone(0.2)], [3, zeros], [2, tone(0.2)]]); // gap [2, 5] in 7 s
    const findings = detectGapsAndNoise([ch], SR, {
      intentionalPauses: [{ start: 6, end: 7 }, { start: 5, end: 5 }, { start: -1, end: 0.5 }],
    });
    expect(categories(findings)).toEqual(["silence"]);
  });

  it("does not treat quiet speech as silence", () => {
    const ch = channel([[8, speech(0.02, noise(0.003, 11))]]);
    expect(detectGapsAndNoise([ch], SR)).toEqual([]);
  });
});

describe("noise floor", () => {
  it("reports steady room tone as neither silence nor noise", () => {
    const ch = channel([[10, noise(0.003, 5)]]);
    expect(detectGapsAndNoise([ch], SR)).toEqual([]);
  });

  it("yields silence only for a long gap inside steady room tone", () => {
    const ch = channel([[3, noise(0.003, 5)], [3, zeros], [4, noise(0.003, 6)]]);
    const findings = detectGapsAndNoise([ch], SR);
    expect(categories(findings)).toEqual(["silence"]);
    expect(Math.abs(findings[0]!.interval.startSeconds - 3)).toBeLessThanOrEqual(0.35);
    expect(Math.abs(findings[0]!.interval.endSeconds - 6)).toBeLessThanOrEqual(0.35);
  });

  it("yields noise only for an elevated floor with no long gap", () => {
    const rise = Math.pow(10, NOISE_RISE_DB / 20);
    const ch = channel([
      [3, noise(0.003, 5)],
      [3, noise(0.003 * rise, 7)],
      [4, noise(0.003, 6)],
    ]);
    const findings = detectGapsAndNoise([ch], SR);
    expect(categories(findings)).toEqual(["noise"]);
    const f = findings[0]!;
    expect(Math.abs(f.interval.startSeconds - 3)).toBeLessThanOrEqual(0.35);
    expect(Math.abs(f.interval.endSeconds - 6)).toBeLessThanOrEqual(0.35);
    expect(f.evidence.differenceDb).toBeDefined();
    expect(f.evidence.differenceDb! > 0).toBe(true);
    expect(Math.abs(f.evidence.differenceDb! - NOISE_RISE_DB)).toBeLessThanOrEqual(4);
    expect(f.evidence.noiseFloorDb!).toBeGreaterThan(f.evidence.baselineDb!);
    expect(Math.abs(f.evidence.durationSeconds - 3)).toBeLessThanOrEqual(0.35);
    expect(validateFinding(f).ok).toBe(true);
  });

  it("does not report a rise below the bound or shorter than 2 s", () => {
    const rise15 = Math.pow(10, NOISE_RISE_DB / 20);
    const quiet = channel([
      [3, noise(0.003, 5)],
      [3, noise(0.003 * Math.pow(10, 8 / 20), 7)],
      [4, noise(0.003, 6)],
    ]);
    expect(detectGapsAndNoise([quiet], SR)).toEqual([]);
    const short = channel([
      [3, noise(0.003, 5)],
      [1.5, noise(0.003 * rise15, 7)],
      [5.5, noise(0.003, 6)],
    ]);
    expect(detectGapsAndNoise([short], SR)).toEqual([]);
  });

  it("does not mistake speech for noise", () => {
    const ch = channel([[10, speech(0.2, noise(0.003, 5))]]);
    expect(detectGapsAndNoise([ch], SR)).toEqual([]);
  });
});

describe("missing evidence", () => {
  it("reports nothing rather than guessing", () => {
    expect(detectGapsAndNoise([], SR)).toEqual([]);
    expect(detectGapsAndNoise([new Float32Array(0)], SR)).toEqual([]);
    expect(detectGapsAndNoise([new Float32Array(100)], SR)).toEqual([]); // shorter than one frame
    expect(detectGapsAndNoise([channel([[10, zeros]])], SR)).toEqual([]); // no non-silent context
    expect(detectGapsAndNoise([channel([[10, noise(0.02, 3)]])], SR)).toEqual([]); // steady level
    expect(detectGapsAndNoise([channel([[2, tone(0.2)]])], 0)).toEqual([]);
    expect(detectGapsAndNoise([channel([[2, tone(0.2)]])], Number.NaN)).toEqual([]);
  });
});

describe("channels and schema", () => {
  it("measures each channel independently", () => {
    const clean = channel([[10, tone(0.2)]]);
    const gapped = channel([[2, tone(0.2)], [3, zeros], [3, tone(0.2)]]);
    const findings = detectGapsAndNoise([clean, gapped], SR);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.channel).toBe(1);
    expect(findings[0]!.category).toBe("silence");
  });

  it("produces findings that satisfy the #18 finding schema", () => {
    const rise = Math.pow(10, NOISE_RISE_DB / 20);
    const ch = channel([
      [2, noise(0.003, 5)],
      [3, zeros],
      [1, noise(0.003, 6)],
      [3, noise(0.003 * rise, 7)],
      [2, noise(0.003, 8)],
    ]);
    const findings = detectGapsAndNoise([ch], SR);
    expect(findings).toHaveLength(2);
    expect(categories(findings).sort()).toEqual(["noise", "silence"]);
    for (const f of findings) expect(validateFinding(f).ok).toBe(true);
  });

  it("works at other sample rates", () => {
    const ch = channel(
      [[2, tone(0.2, 44100)], [3, zeros], [2, tone(0.2, 44100)]],
      44100,
    );
    const findings = detectGapsAndNoise([ch], 44100);
    expect(categories(findings)).toEqual(["silence"]);
    expect(Math.abs(findings[0]!.interval.startSeconds - 2)).toBeLessThanOrEqual(0.35);
    expect(Math.abs(findings[0]!.interval.endSeconds - 5)).toBeLessThanOrEqual(0.35);
  });
});
