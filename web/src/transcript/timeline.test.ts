import { describe, expect, it } from "vitest";
import type { Word } from "../api/types";
import { findWordIndex, formatTime, groupParagraphs, speakerLabels } from "./timeline";

const w = (text: string, start: number, end: number, speaker?: string): Word => ({ text, start, end, speaker });
const words = [w("Hello,", 0.5, 0.9, "a"), w("there.", 1.0, 1.4, "a"), w("Hi!", 1.6, 1.9, "b"), w("Later", 4.0, 4.5, "b"), w("on.", 4.6, 5.0, "b")];

describe("findWordIndex", () => {
  it("is -1 before the first word and for no words", () => {
    expect(findWordIndex(words, 0)).toBe(-1);
    expect(findWordIndex(words, 0.49)).toBe(-1);
    expect(findWordIndex([], 3)).toBe(-1);
  });
  it("finds the word containing the time, inclusive of its start", () => {
    expect(findWordIndex(words, 0.5)).toBe(0);
    expect(findWordIndex(words, 1.2)).toBe(1);
    expect(findWordIndex(words, 1.6)).toBe(2);
    expect(findWordIndex(words, 4.75)).toBe(4);
  });
  it("keeps the previous word through gaps and after the end", () => {
    expect(findWordIndex(words, 0.95)).toBe(0);
    expect(findWordIndex(words, 3.0)).toBe(2);
    expect(findWordIndex(words, 99)).toBe(4);
  });
  it("agrees with a linear scan on a long transcript", () => {
    const many = Array.from({ length: 1000 }, (_, i) => w(`w${i}`, i * 0.3 + (i % 7) * 0.01, i * 0.3 + 0.2));
    for (let t = -1; t < 310; t += 0.137) {
      let expected = -1;
      many.forEach((word, i) => { if (word.start <= t) expected = i; });
      expect(findWordIndex(many, t)).toBe(expected);
    }
  });
});

describe("groupParagraphs", () => {
  it("splits on speaker changes and long pauses", () => {
    expect(groupParagraphs(words)).toEqual([
      { first: 0, end: 2, speaker: "a", start: 0.5 },
      { first: 2, end: 3, speaker: "b", start: 1.6 },
      { first: 3, end: 5, speaker: "b", start: 4.0 },
    ]);
  });
  it("respects the pause threshold", () => {
    expect(groupParagraphs(words, { pauseSeconds: 5 }).map((p) => [p.first, p.end])).toEqual([[0, 2], [2, 5]]);
  });
  it("handles no words and words without speakers", () => {
    expect(groupParagraphs([])).toEqual([]);
    expect(groupParagraphs([w("a", 0, 1), w("b", 1.1, 2)])).toEqual([{ first: 0, end: 2, speaker: undefined, start: 0 }]);
  });
});

describe("speakerLabels", () => {
  it("numbers speakers in order of appearance", () => {
    expect([...speakerLabels([w("x", 0, 1, "spk_3"), w("y", 1, 2, "spk_0"), w("z", 2, 3, "spk_3")])])
      .toEqual([["spk_3", "Speaker 1"], ["spk_0", "Speaker 2"]]);
  });
});

describe("formatTime", () => {
  it("formats minutes and hours", () => {
    expect(formatTime(0)).toBe("0:00");
    expect(formatTime(75.4)).toBe("1:15");
    expect(formatTime(3725)).toBe("1:02:05");
    expect(formatTime(Number.NaN)).toBe("0:00");
  });
});
