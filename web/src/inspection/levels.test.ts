import { describe, expect, it } from "vitest";
import { validateFinding } from "./finding";
import { detectLevelChanges } from "./levels";

const RATE = 16000;

/** A stretch of speech-like audio, or of a pause. `gain` is in dB against normal speech. */
type Part = { seconds: number; gain?: number; pause?: "digital" | "room" };

/** Syllables of a two-tone voice, each a little louder or softer than the last, with short dips
 *  between them, over faint room tone. Deterministic. */
function speech(parts: Part[], { rate = RATE, roomDb = -62, jitterDb = 3 } = {}): Float32Array {
  let seed = 7;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const out = new Float32Array(parts.reduce((n, p) => n + Math.round(p.seconds * rate), 0));
  const room = 10 ** (roomDb / 20) * Math.sqrt(3);
  let at = 0;
  let syllable = -1;
  let loudness = 1;
  for (const part of parts) {
    const gain = 10 ** ((part.gain ?? 0) / 20);
    for (let n = Math.round(part.seconds * rate); n > 0; n--, at++) {
      const t = at / rate;
      if (Math.floor(t / 0.25) !== syllable) {
        syllable = Math.floor(t / 0.25);
        loudness = 10 ** (((random() * 2 - 1) * jitterDb) / 20);
      }
      const noise = (random() * 2 - 1) * room;
      if (part.pause) { out[at] = part.pause === "room" ? noise : 0; continue; }
      const envelope = (t % 0.25) < 0.19 ? 1 : 0.12;
      const voice = 0.14 * Math.sin(2 * Math.PI * 170 * t) + 0.05 * Math.sin(2 * Math.PI * 340 * t);
      out[at] = gain * loudness * envelope * voice + noise;
    }
  }
  return out;
}

const detect = (parts: Part[], options?: Parameters<typeof speech>[1]) =>
  detectLevelChanges([speech(parts, options)], options?.rate ?? RATE);

function expectChange(finding: ReturnType<typeof detectLevelChanges>[number] | undefined,
  start: number, end: number, differenceDb: number) {
  expect(finding).toBeDefined();
  expect(Math.abs(finding!.interval.startSeconds - start)).toBeLessThanOrEqual(0.35);
  expect(Math.abs(finding!.interval.endSeconds - end)).toBeLessThanOrEqual(0.35);
  expect(Math.abs(finding!.evidence.differenceDb - differenceDb)).toBeLessThanOrEqual(3);
}

describe("detectLevelChanges: gain steps", () => {
  it.each([-30, -20, -12, -10, 10, 12, 20, 30])("reports a %i dB step in the middle", (gain) => {
    const found = detect([{ seconds: 5 }, { seconds: 3, gain }, { seconds: 5 }]);
    expect(found).toHaveLength(1);
    expectChange(found[0], 5, 8, gain);
  });

  it.each([-12, 12])("reports a %i dB step of one second", (gain) => {
    const found = detect([{ seconds: 4 }, { seconds: 1, gain }, { seconds: 4 }]);
    expect(found).toHaveLength(1);
    expectChange(found[0], 4, 5, gain);
  });

  it.each([-20, -12, 12, 20])("reports a %i dB step in a steady tone", (gain) => {
    const tone = new Float32Array(RATE * 11);
    for (let i = 0; i < tone.length; i++) {
      const t = i / RATE;
      tone[i] = 0.05 * 10 ** (t >= 4 && t < 7 ? gain / 20 : 0) * Math.sin(2 * Math.PI * 220 * t);
    }
    const found = detectLevelChanges([tone], RATE);
    expect(found).toHaveLength(1);
    expectChange(found[0], 4, 7, gain);
  });

  it("reports a step at the start or the end", () => {
    const start = detect([{ seconds: 2, gain: -12 }, { seconds: 8 }]);
    const end = detect([{ seconds: 8 }, { seconds: 2, gain: 12 }]);
    expect([start.length, end.length]).toEqual([1, 1]);
    expectChange(start[0], 0, 2, -12);
    expectChange(end[0], 8, 10, 12);
  });

  it("reports separate events separately", () => {
    const found = detect([{ seconds: 5 }, { seconds: 2, gain: -12 }, { seconds: 5 }, { seconds: 2, gain: 12 }, { seconds: 5 }]);
    expect(found).toHaveLength(2);
    expectChange(found[0], 5, 7, -12);
    expectChange(found[1], 12, 14, 12);
  });

  it("takes the first of two equal halves as the baseline", () => {
    const found = detect([{ seconds: 5 }, { seconds: 5, gain: -12 }]);
    expect(found).toHaveLength(1);
    expectChange(found[0], 5, 10, -12);
  });

  it("reports the whole of a change longer than the baseline's reach", () => {
    const found = detect([{ seconds: 80 }, { seconds: 70, gain: -12 }, { seconds: 80 }], { rate: 8000 });
    expect(found).toHaveLength(1);
    expectChange(found[0], 80, 150, -12);
  });

  it("returns valid findings in the shared schema at other sample rates", () => {
    const found = detect([{ seconds: 4 }, { seconds: 2, gain: -12 }, { seconds: 4 }], { rate: 44100 });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ category: "level-change", channel: 0 });
    expect(validateFinding(found[0]).ok).toBe(true);
    const { levelDb, baselineDb, differenceDb } = found[0]!.evidence;
    expect(differenceDb).toBeCloseTo(levelDb - baselineDb, 0);
  });

  it("judges each channel on its own", () => {
    const steady = speech([{ seconds: 10 }]);
    const stepped = speech([{ seconds: 4 }, { seconds: 2, gain: -12 }, { seconds: 4 }]);
    expect(detectLevelChanges([steady, stepped], RATE).map((f) => f.channel)).toEqual([1]);
    expect(detectLevelChanges([stepped, stepped], RATE).map((f) => f.channel)).toEqual([0, 1]);
  });
});

describe("detectLevelChanges: pauses", () => {
  it.each(["digital", "room"] as const)("does not report %s pauses", (pause) => {
    expect(detect([{ seconds: 1.5, pause }, { seconds: 3 }, { seconds: 4, pause }, { seconds: 3 }, { seconds: 3, pause }])).toEqual([]);
  });

  it("does not take louder room tone for quiet speech", () => {
    expect(detect([{ seconds: 4 }, { seconds: 3, pause: "room" }, { seconds: 4 }], { roomDb: -48 })).toEqual([]);
  });

  it("leaves pauses out of the level, the baseline and the interval", () => {
    const pause = { seconds: 2, pause: "room" } as const;
    const found = detect([{ seconds: 3 }, pause, { seconds: 2 }, pause, { seconds: 1.5, gain: -12 }, pause,
      { seconds: 1.5, gain: -12 }, pause, { seconds: 4 }]);
    expect(found).toHaveLength(1);
    expectChange(found[0], 9, 14, -12);
  });
});

describe("detectLevelChanges: nothing to report", () => {
  it.each([-12, 12])("ignores a short %i dB emphasis", (gain) => {
    expect(detect([{ seconds: 4 }, { seconds: 0.4, gain }, { seconds: 4 }])).toEqual([]);
  });

  it("ignores two short emphases a moment apart", () => {
    expect(detect([{ seconds: 4 }, { seconds: 0.4, gain: 12 }, { seconds: 0.5 }, { seconds: 0.4, gain: 12 }, { seconds: 4 }])).toEqual([]);
  });

  it.each([-28, 0, 12])("ignores speech uniformly at %i dB", (gain) => {
    expect(detect([{ seconds: 5, gain }, { seconds: 2, pause: "room" }, { seconds: 5, gain }])).toEqual([]);
  });

  it("ignores ordinary variation between syllables", () => {
    expect(detect([{ seconds: 30 }], { jitterDb: 6 })).toEqual([]);
  });

  it("needs two seconds of speech", () => {
    expect(detect([{ seconds: 0.8 }, { seconds: 1, gain: -12 }, { seconds: 5, pause: "room" }])).toEqual([]);
  });

  it("needs a baseline outside the change", () => {
    expect(detect([{ seconds: 0.6 }, { seconds: 3, gain: -12 }])).toEqual([]);
  });

  it("handles no channels, empty buffers and silence", () => {
    expect(detectLevelChanges([], RATE)).toEqual([]);
    expect(detectLevelChanges([new Float32Array(0)], RATE)).toEqual([]);
    expect(detectLevelChanges([new Float32Array(RATE * 5)], RATE)).toEqual([]);
  });

  it("rejects a sample rate that is not positive", () => {
    expect(() => detectLevelChanges([new Float32Array(10)], 0)).toThrow(RangeError);
  });
});
