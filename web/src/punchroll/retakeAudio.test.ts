import { describe, expect, it } from "vitest";
import { captionsOf, estimateWords, RETAKE_RATE, replacePassage, slice, spokenRange, wavOf } from "./retakeAudio";

/** Audio made of [level, seconds] stretches. */
const audio = (...parts: [number, number][]) => Int16Array.from(parts.flatMap(([level, seconds]) => Array<number>(seconds * RETAKE_RATE).fill(level)));
const FADE = 240; // 5 ms at 48 kHz

describe("replacePassage", () => {
  const original = audio([1000, 1], [2000, 1], [3000, 1]);

  it("puts the take between what was before and after the passage, sample for sample", () => {
    const output = replacePassage(original, { start: 1, end: 2 }, audio([-500, 0.25]));
    expect(output.length).toBe(2.25 * RETAKE_RATE);
    // Away from the joins (at 1 s and 1.25 s) every sample is untouched.
    const at = (seconds: number, offset = 0) => output[seconds * RETAKE_RATE + offset];
    expect([at(0), at(1, -FADE - 1), at(1, FADE), at(1.25, -FADE - 1), at(1.25, FADE), at(2.25, -1)]).toEqual([1000, 1000, -500, -500, 3000, 3000]);
    // At them, both sides reach silence without going past the level they came from.
    expect([at(1, -1), at(1), at(1.25, -1), at(1.25)]).toEqual([0, 0, 0, 0]);
    expect([at(1, -FADE / 2 - 1), at(1, FADE / 2), at(1.25, FADE / 2)]).toEqual([500, -250, 1500]);
    expect(original).toEqual(audio([1000, 1], [2000, 1], [3000, 1]));
  });

  it("fades only at joins: the file still starts and ends as the recording did", () => {
    const start = replacePassage(original, { start: 0, end: 1 }, audio([-500, 0.5]));
    expect([start.length, start[0], start.at(-1)]).toEqual([2.5 * RETAKE_RATE, -500, 3000]);
    const end = replacePassage(original, { start: 2, end: 3 }, audio([-500, 0.5]));
    expect([end.length, end[0], end.at(-1)]).toEqual([2.5 * RETAKE_RATE, 1000, -500]);
    expect(replacePassage(original, { start: 0, end: 3 }, audio([-500, 0.5]))).toEqual(audio([-500, 0.5]));
  });

  it("keeps the length exact when a part is too short for a whole fade", () => {
    const output = replacePassage(original, { start: 1, end: 2 }, new Int16Array(3).fill(-500));
    expect(output.length).toBe(2 * RETAKE_RATE + 3);
    expect(output[RETAKE_RATE + 1]).toBe(-500);
  });
});

describe("slice", () => {
  it("is the frames between two times", () => {
    expect(slice(audio([1, 0.5], [2, 0.5], [3, 0.5]), { start: 0.5, end: 1 })).toEqual(audio([2, 0.5]));
  });
});

describe("files", () => {
  it("are a mono 16-bit WAV and an .srt, or no .srt without words", async () => {
    const wav = wavOf(slice(audio([1, 0.5], [2, 0.5]), { start: 0.5, end: 1 }), "take.wav");
    expect([wav.name, wav.type, wav.size]).toEqual(["take.wav", "audio/wav", 44 + 2 * 0.5 * RETAKE_RATE]);
    expect(new Int16Array((await wav.arrayBuffer()).slice(44))).toEqual(audio([2, 0.5]));
    const srt = captionsOf([{ text: "Hello", start: 1, end: 1.5 }, { text: "there.", start: 1.5, end: 2.25 }], "take.srt")!;
    expect([srt.name, await srt.text()]).toEqual(["take.srt", "1\n00:00:01,000 --> 00:00:02,250\nHello there.\n"]);
    expect(captionsOf([], "take.srt")).toBeUndefined();
  });
});

describe("a take's caption words", () => {
  it("are timed over the speech, not the silence and noise around it", () => {
    const take = audio([3, 0.5], [9000, 1.6], [0, 0.2], [-8000, 0.6], [3, 0.7]);
    expect(spokenRange(take)).toEqual({ start: 0.5, end: 2.9 });
    // 2.4 s of speech for 12 letters, so 0.2 s a letter.
    const words = estimateWords("  Read it\nagain.  ", take, "spk_0");
    expect(words).toEqual([
      { text: "Read", start: 0.5, end: expect.closeTo(1.3, 9), speaker: "spk_0" },
      { text: "it", start: expect.closeTo(1.3, 9), end: expect.closeTo(1.7, 9), speaker: "spk_0" },
      { text: "again.", start: expect.closeTo(1.7, 9), end: expect.closeTo(2.9, 9), speaker: "spk_0" },
    ]);
  });

  it("cover all of a silent take, and are none without text", () => {
    expect(spokenRange(audio([0, 1]))).toEqual({ start: 0, end: 1 });
    expect(spokenRange(new Int16Array(100).fill(5))).toEqual({ start: 0, end: 100 / RETAKE_RATE });
    expect(spokenRange(new Int16Array(0))).toEqual({ start: 0, end: 0 });
    expect(estimateWords(" ", audio([9000, 1]))).toEqual([]);
  });
});
