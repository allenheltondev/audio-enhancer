import { describe, expect, it } from "vitest";
import { validateFinding } from "./finding";
import { generateLabeledFixture } from "./fixtures";
import { detectLevelChanges } from "./levels";

const RATE = 16000;

/** Stretches of [seconds, dB of gain]; null gain is a pause. */
type Stretch = [number, number | null];

// Speech-like: a tone in 180 ms syllables with 60 ms dips, every third one a little softer.
function speech(stretches: Stretch[], pause: (i: number) => number = () => 0): Float32Array {
  const out: number[] = [];
  let spoken = 0;
  for (const [seconds, gain] of stretches) {
    for (let n = 0; n < Math.round(seconds * RATE); n++) {
      if (gain === null) { out.push(pause(out.length)); continue; }
      const t = spoken++ / RATE;
      const syllable = (t % 0.24 < 0.18 ? 1 : 0.15) * (Math.floor(t / 0.24) % 3 === 2 ? 0.7 : 1);
      out.push(0.15 * 10 ** (gain / 20) * syllable * Math.sin(2 * Math.PI * 170 * t));
    }
  }
  return Float32Array.from(out);
}
// Deterministic white noise at the given peak.
const hiss = (peak: number) => (i: number) => {
  const x = Math.sin((i + 1) * 12.9898) * 43758.5453;
  return peak * (2 * (x - Math.floor(x)) - 1);
};
const detect = (...channels: Float32Array[]) => detectLevelChanges(channels, RATE);

function expectChange(found: ReturnType<typeof detectLevelChanges>[number] | undefined, start: number, end: number, db: number) {
  expect(found).toBeDefined();
  expect(Math.abs(found!.interval.startSeconds - start)).toBeLessThanOrEqual(0.35);
  expect(Math.abs(found!.interval.endSeconds - end)).toBeLessThanOrEqual(0.35);
  expect(Math.abs(found!.evidence.differenceDb - db)).toBeLessThanOrEqual(3);
  expect(found!.evidence.levelDb - found!.evidence.baselineDb).toBeCloseTo(found!.evidence.differenceDb, 0);
}

describe("gain steps", () => {
  it.each([10, -10, 20, -20])("reports a sustained %i dB step", (db) => {
    const found = detect(speech([[5, 0], [2, db], [5, 0]]));
    expect(found).toHaveLength(1);
    expectChange(found[0], 5, 7, db);
    expect(validateFinding(found[0]).ok).toBe(true);
  });

  it("reports a stretch of about a second", () => {
    const found = detect(speech([[3, 0], [1.1, -10], [3, 0]]));
    expect(found).toHaveLength(1);
    expectChange(found[0], 3, 4.1, -10);
  });

  it("reports a step that lasts to the end, or starts the recording", () => {
    const tail = detect(speech([[6, 0], [3, -12]]));
    expect(tail).toHaveLength(1);
    expectChange(tail[0], 6, 9, -12);
    const head = detect(speech([[2, 12], [6, 0]]));
    expect(head).toHaveLength(1);
    expectChange(head[0], 0, 2, 12);
  });

  it("reports the later of two equal halves", () => {
    const found = detect(speech([[4, 0], [4, -10]]));
    expect(found).toHaveLength(1);
    expectChange(found[0], 4, 8, -10);
  });

  it("reports one event longer than the baseline reach, not the speech around it", () => {
    const found = detect(speech([[50, 0], [35, -10], [50, 0]]));
    expect(found).toHaveLength(1);
    expectChange(found[0], 50, 85, -10);
  });

  it("reports separate events separately", () => {
    const found = detect(speech([[4, 0], [1.5, 10], [4, 0], [1.5, -10], [4, 0]]));
    expect(found).toHaveLength(2);
    expectChange(found[0], 4, 5.5, 10);
    expectChange(found[1], 9.5, 11, -10);
  });

  it("judges each channel on its own", () => {
    const found = detect(speech([[11, 0]]), speech([[4, -20], [3, -8], [4, -20]]));
    expect(found).toHaveLength(1);
    expect(found[0]!.channel).toBe(1);
    expectChange(found[0], 4, 7, 12);
  });
});

describe("pauses", () => {
  it.each([["digital silence", () => 0], ["room tone", hiss(0.002)]])("ignores %s inside and around speech", (_, pause) => {
    expect(detect(speech([[2, null], [3, 0], [2, null], [3, 0], [2, null]], pause))).toEqual([]);
  });

  it("ignores room tone close under quiet speech", () => {
    expect(detect(speech([[2, null], [3, -22], [2, null], [3, -22], [2, null]], hiss(0.002)))).toEqual([]);
  });

  it("keeps broadband sound as speech when the loud speech is broadband too", () => {
    const samples = Float32Array.from({ length: 10 * RATE }, (_, i) => hiss(i >= 4 * RATE && i < 6 * RATE ? 0.5 : 0.02)(i));
    const found = detect(samples);
    expect(found).toHaveLength(1);
    expectChange(found[0], 4, 6, 28);
  });

  it("measures a step without the pauses diluting it", () => {
    const found = detect(speech([[3, 0], [1, null], [1, -10], [1, null], [1, -10], [1, null], [3, 0]], hiss(0.002)));
    expect(found).toHaveLength(1);
    expectChange(found[0], 4, 7, -10);
  });
});

describe("nothing to report", () => {
  it.each([0.2, 0.4])("leaves a %f s emphasis alone", (seconds) => {
    expect(detect(speech([[4, 0], [seconds, 10], [4, 0]]))).toEqual([]);
    expect(detect(speech([[seconds, 10], [4, 0]]))).toEqual([]);
    expect(detect(speech([[4, 0], [seconds, 10]]))).toEqual([]);
  });

  it.each([-30, 14])("leaves speech that is uniformly at %i dB alone", (db) => {
    expect(detect(speech([[4, db], [1, null], [4, db]]))).toEqual([]);
  });

  it("needs two seconds of speech", () => {
    expect(detect(speech([[0.8, 0], [3, null], [0.9, -15]]))).toEqual([]);
  });

  it("needs speech outside the changed stretch to compare with", () => {
    expect(detect(speech([[0.5, 0], [4, -12]]))).toEqual([]);
  });

  it("handles no channels, empty and silent audio", () => {
    expect(detect()).toEqual([]);
    expect(detect(new Float32Array(0))).toEqual([]);
    expect(detect(new Float32Array(5 * RATE))).toEqual([]);
  });

  it.each([1, 3, 8])("does not take the other defects in shared fixture %i for level changes", (seed) => {
    const { detectorInput } = generateLabeledFixture({ seed });
    const pcm = new DataView(detectorInput.wav.buffer, 44);
    const samples = Float32Array.from({ length: pcm.byteLength / 2 }, (_, i) => pcm.getInt16(i * 2, true) / 32767);
    expect(detectLevelChanges([samples], detectorInput.sampleRate)).toEqual([]);
  });
});
