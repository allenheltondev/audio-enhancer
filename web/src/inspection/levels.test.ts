import { describe, expect, it } from "vitest";
import { validateFinding } from "./finding";
import { generateLabeledFixture } from "./fixtures";
import { detectLevelChanges } from "./levels";

const RATE = 16000;

/** [seconds, gain in dB] for speech; [seconds, null] for a pause. */
type Part = [number, number | null];

function noise(seed: number) {
  let a = seed;
  return () => {
    a = (Math.imul(a, 1664525) + 1013904223) >>> 0;
    return a / 2147483648 - 1;
  };
}

/**
 * Speech-like audio: pitched syllables of uneven strength with short dips between them,
 * over faint room tone that is there in the pauses too.
 */
function speech(parts: Part[], options: { rate?: number; baseDb?: number; roomDb?: number; dip?: number; whisper?: boolean } = {}) {
  const { rate = RATE, baseDb = 0, roomDb = -62, dip = 0.12, whisper = false } = options;
  const random = noise(7);
  // Uniform noise in [-a, a] has an RMS of a / sqrt(3).
  const room = Math.sqrt(3) * 10 ** (roomDb / 20);
  const samples: number[] = [];
  for (const [seconds, gain] of parts) {
    for (let n = 0; n < Math.round(seconds * rate); n++) {
      const t = samples.length / rate;
      let value = room * random();
      if (gain !== null) {
        const strength = [1, 0.8, 1.15, 0.9, 1.05][Math.floor(t / 0.22) % 5]!;
        const syllable = t % 0.22 < 0.16 ? strength : dip;
        const voice = whisper ? 0.25 * random() : 0.2 * Math.sin(2 * Math.PI * 150 * t) + 0.08 * Math.sin(2 * Math.PI * 450 * t);
        value += syllable * 10 ** ((gain + baseDb) / 20) * voice;
      }
      samples.push(value);
    }
  }
  return Float32Array.from(samples);
}

const detect = (parts: Part[], options?: Parameters<typeof speech>[1]) =>
  detectLevelChanges([speech(parts, options)], options?.rate ?? RATE);

function expectChange(found: ReturnType<typeof detect>[number] | undefined, start: number, end: number, db: number) {
  expect(found).toBeDefined();
  expect(Math.abs(found!.interval.startSeconds - start)).toBeLessThanOrEqual(0.35);
  expect(Math.abs(found!.interval.endSeconds - end)).toBeLessThanOrEqual(0.35);
  expect(Math.abs(found!.evidence.differenceDb - db)).toBeLessThanOrEqual(3);
}

describe("detectLevelChanges", () => {
  describe("gain steps", () => {
    for (const db of [-20, -15, -10, 10, 15, 20]) {
      for (const seconds of [1, 2.5]) {
        it(`reports ${db} dB held for ${seconds} s`, () => {
          const found = detect([[4, 0], [seconds, db], [4, 0]], { baseDb: -6 });
          expect(found).toHaveLength(1);
          expectChange(found[0], 4, 4 + seconds, db);
          expect(found[0]!.evidence.differenceDb).toBeCloseTo(found[0]!.evidence.levelDb - found[0]!.evidence.baselineDb);
        });
      }
    }

    it("reports a change at the start and at the end of a recording", () => {
      const start = detect([[2, -12], [6, 0]]);
      expect(start).toHaveLength(1);
      expectChange(start[0], 0, 2, -12);
      const end = detect([[6, 0], [2, -12]]);
      expect(end).toHaveLength(1);
      expectChange(end[0], 6, 8, -12);
    });

    it("reports separate changes separately", () => {
      const found = detect([[5, 0], [2, -14], [5, 0], [2, 12], [5, 0]], { baseDb: -8 });
      expect(found).toHaveLength(2);
      expectChange(found[0], 5, 7, -14);
      expectChange(found[1], 12, 14, 12);
    });

    it("works at other sample rates", () => {
      for (const rate of [8000, 44100, 48000]) {
        const found = detect([[4, 0], [2, -14], [4, 0]], { rate });
        expect(found).toHaveLength(1);
        expectChange(found[0], 4, 6, -14);
      }
    });

    it("finds a change in steady tone, with no dips or pauses", () => {
      const found = detect([[4, 0], [2, -20], [4, 0]], { dip: 1 });
      expect(found).toHaveLength(1);
      expectChange(found[0], 4, 6, -20);
    });
  });

  describe("silence", () => {
    it("reports nothing for pauses in and around steady speech", () => {
      expect(detect([[2, null], [3, 0], [1.5, null], [3, 0], [0.4, null], [2, 0], [3, null]])).toEqual([]);
    });

    it("leaves pauses in a noisy room out of quiet speech", () => {
      expect(detect([[3, 0], [2, null], [3, 0], [2, null], [3, 0]], { baseDb: -18, roomDb: -52 })).toEqual([]);
    });

    it("keeps pauses out of both the level and the baseline", () => {
      const found = detect([[3, 0], [3, null], [1, -12], [2, null], [1, -12], [3, null], [3, 0]]);
      expect(found).toHaveLength(1);
      expectChange(found[0], 6, 10, -12);
    });

    it("does not stretch an interval back across a pause to take in a syllable dip", () => {
      // The first part ends in a dip, just short of the pause.
      const found = detect([[2.85, 0], [1, null], [1.5, -12], [1, null], [3, 0]]);
      expect(found).toHaveLength(1);
      expectChange(found[0], 3.85, 5.35, -12);
    });

    it("returns [] for silence, room tone, empty channels and no channels", () => {
      expect(detectLevelChanges([new Float32Array(RATE * 5)], RATE)).toEqual([]);
      expect(detect([[8, null]], { roomDb: -50 })).toEqual([]);
      expect(detectLevelChanges([new Float32Array(0)], RATE)).toEqual([]);
      expect(detectLevelChanges([], RATE)).toEqual([]);
    });
  });

  describe("speech without pitch, such as a whisper", () => {
    it("finds a change", () => {
      const found = detect([[4, 0], [2, -18], [4, 0]], { whisper: true });
      expect(found).toHaveLength(1);
      expectChange(found[0], 4, 6, -18);
    });

    it("still leaves out the pauses", () => {
      expect(detect([[3, 0], [2, null], [3, 0], [2, null], [3, 0]], { whisper: true, roomDb: -48 })).toEqual([]);
    });
  });

  it("does not take a quiet stretch's soft consonants for room tone", () => {
    // Digital silence in the pauses, and one brief hiss inside the quiet speech.
    const samples = speech([[4, 0], [2, -20], [4, 0]], { roomDb: -200 });
    const random = noise(3);
    for (let i = 4.8 * RATE; i < 5.04 * RATE; i++) samples[i] = 0.004 * random();
    const found = detectLevelChanges([samples], RATE);
    expect(found).toHaveLength(1);
    expectChange(found[0], 4, 6, -20);
  });

  it("ignores a short emphasis", () => {
    for (const seconds of [0.1, 0.25, 0.4]) {
      for (const db of [-15, 10, 18]) {
        expect(detect([[4, 0], [seconds, db], [4, 0]], { baseDb: -8 })).toEqual([]);
      }
    }
  });

  it("reports nothing for uniformly quiet or loud speech", () => {
    for (const baseDb of [-30, 10]) {
      expect(detect([[4, 0], [1, null], [4, 0]], { baseDb })).toEqual([]);
    }
  });

  describe("insufficient context", () => {
    it("reports nothing with under 2 s of active speech, however long the file", () => {
      expect(detect([[3, null], [0.9, 0], [3, null], [0.9, -20], [3, null]])).toEqual([]);
    });

    it("reports nothing when there is no speech outside the change to compare with", () => {
      expect(detect([[3, null], [1.5, -20], [3, null]])).toEqual([]);
      expect(detect([[0.6, 0], [1.6, -20]])).toEqual([]);
    });
  });

  it("reports each affected channel", () => {
    const steady = speech([[10, 0]]);
    const stepped = speech([[4, 0], [2, -12], [4, 0]]);
    const found = detectLevelChanges([steady, stepped, stepped], RATE);
    expect(found.map((f) => f.channel)).toEqual([1, 2]);
  });

  it("copes with samples that are not numbers", () => {
    const samples = speech([[4, 0], [2, -14], [4, 0]]);
    samples[100] = Infinity;
    samples[RATE] = NaN;
    const found = detectLevelChanges([samples], RATE);
    expect(found).toHaveLength(1);
    expectChange(found[0], 4, 6, -14);
  });

  it("returns findings in the shared schema", () => {
    const found = detect([[4, 0], [2, -14], [4, 0]]);
    expect(found).toHaveLength(1);
    expect(found[0]!.category).toBe("level-change");
    expect(validateFinding(found[0]).ok).toBe(true);
  });

  it("reads the labeled fixture's audio without findings on its clean interval", () => {
    const { detectorInput, groundTruth } = generateLabeledFixture({ seed: 3, sampleRate: RATE });
    const view = new DataView(detectorInput.wav.buffer);
    const samples = Float32Array.from({ length: (detectorInput.wav.length - 44) / 2 }, (_, i) => view.getInt16(44 + i * 2, true) / 32767);
    const clean = groundTruth.cleanIntervals[0]!;
    for (const found of detectLevelChanges([samples], detectorInput.sampleRate)) {
      expect(found.interval.startSeconds >= clean.endSeconds || found.interval.endSeconds <= clean.startSeconds).toBe(true);
    }
  });
});
