// Detection of sustained pace changes and nearby repeated phrases: deliberate repetition
// (with case and punctuation differences), 1-2 word and far-apart repetition, deleted
// words, fast and slow passages, long pauses, missing and non-finite timestamps, and
// short or empty transcripts.
import { describe, expect, it } from "vitest";
import { detectPaceAndRepeats, type InspectionWord } from "./pace";

const w = (text: string, start: number | null, end: number | null, deleted = false): InspectionWord => ({
  text,
  start,
  end,
  deleted,
});

/** Distinct filler words, so a test never repeats a phrase by accident. */
const filler = (prefix: string, n: number): string[] => Array.from({ length: n }, (_, i) => `${prefix}${i}`);

/**
 * Words read section by section: each word takes a 60/wpm slot, 80% of it speech and the
 * rest a gap between words; a section may start after an extra pause.
 */
const speak = (sections: { texts: string[]; wpm: number; pauseBefore?: number }[]): InspectionWord[] => {
  const words: InspectionWord[] = [];
  let t = 0;
  for (const s of sections) {
    t += s.pauseBefore ?? 0;
    const slot = 60 / s.wpm;
    for (const text of s.texts) {
      words.push({ text, start: t, end: t + slot * 0.8 });
      t += slot;
    }
  }
  return words;
};

// The narration used by the repetition tests: 10 filler words, the phrase, 5 filler
// words, the phrase again, 10 filler words, all at a uniform 120 wpm.
const narration = (phrase: string[], second: string[] = phrase): InspectionWord[] =>
  speak([{ texts: [...filler("p", 10), ...phrase, ...filler("q", 5), ...second, ...filler("r", 10)], wpm: 120 }]);

const PHRASE = ["the", "trick", "is", "not"];

describe("unavailable input", () => {
  it("is unavailable for empty input, naming both checks", () => {
    const result = detectPaceAndRepeats([]);
    expect(result.status).toBe("unavailable");
    expect(result.findings).toEqual([]);
    expect(result.unavailable.map((u) => u.check).sort()).toEqual(["pace", "repeated-phrase"]);
  });

  it("is unavailable when no word has a usable timestamp, missing or non-finite alike", () => {
    const result = detectPaceAndRepeats([w("a", null, null), w("b", NaN, 1), w("c", 0, Infinity), w("d", 5, 4)]);
    expect(result.status).toBe("unavailable");
    expect(result.findings).toEqual([]);
    expect(result.unavailable).toHaveLength(2);
    for (const u of result.unavailable) expect(u.reason).toContain("timestamps");
  });

  it("is unavailable when every word is deleted", () => {
    const result = detectPaceAndRepeats([w("a", 0, 0.4, true), w("b", 0.5, 0.9, true)]);
    expect(result.status).toBe("unavailable");
    expect(result.unavailable[0]!.reason).toContain("deleted");
  });

  it("marks both checks unavailable for a transcript too short to hold any finding", () => {
    const result = detectPaceAndRepeats(speak([{ texts: ["a", "b", "c", "d"], wpm: 120 }]));
    expect(result.status).toBe("unavailable");
    expect(result.findings).toEqual([]);
    expect(result.unavailable.map((u) => u.check).sort()).toEqual(["pace", "repeated-phrase"]);
  });

  it("marks only pace unavailable for a transcript too short for a baseline but long enough to repeat", () => {
    const result = detectPaceAndRepeats(speak([{ texts: ["a", "b", "c", "d", "e", "a", "b", "c", "f", "g"], wpm: 120 }]));
    expect(result.status).toBe("partial");
    expect(result.unavailable).toHaveLength(1);
    expect(result.unavailable[0]!.check).toBe("pace");
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]!.category).toBe("repeated-phrase");
    expect(result.findings[0]!.evidence.phrase).toBe("a b c");
    expect(result.findings[0]!.spans).toHaveLength(2);
  });
});

describe("repeated phrases", () => {
  it("flags a deliberate repetition once, with both spans", () => {
    const words = narration(PHRASE);
    const result = detectPaceAndRepeats(words);
    expect(result.status).toBe("ok");
    expect(result.unavailable).toEqual([]);
    expect(result.findings).toHaveLength(1);
    const finding = result.findings[0]!;
    expect(finding.category).toBe("repeated-phrase");
    expect(finding.evidence.phrase).toBe("the trick is not");
    expect(finding.spans).toHaveLength(2);
    expect(finding.spans[0]!.text).toBe("the trick is not");
    expect(finding.spans[1]!.text).toBe("the trick is not");
    expect(finding.spans[0]!.startSeconds).toBeCloseTo(5.0);
    expect(finding.spans[0]!.endSeconds).toBeCloseTo(6.9);
    expect(finding.spans[1]!.startSeconds).toBeCloseTo(9.5);
    expect(finding.spans[1]!.endSeconds).toBeCloseTo(11.4);
    expect(finding.interval).toEqual({ startSeconds: finding.spans[0]!.startSeconds, endSeconds: finding.spans[1]!.endSeconds });
  });

  it("ignores case and punctuation when matching, and keeps the original text in the spans", () => {
    const result = detectPaceAndRepeats(narration(PHRASE, ["The", "Trick,", "is", "not!"]));
    expect(result.findings).toHaveLength(1);
    const finding = result.findings[0]!;
    expect(finding.category).toBe("repeated-phrase");
    expect(finding.evidence.phrase).toBe("the trick is not");
    expect(finding.spans[1]!.text).toBe("The Trick, is not!");
  });

  it("does not flag 1-2 word repetition", () => {
    const words = speak([
      {
        texts: [...filler("a", 8), "very", "very", ...filler("b", 6), "so", "much", ...filler("c", 4), "so", "much", ...filler("d", 8)],
        wpm: 120,
      },
    ]);
    const result = detectPaceAndRepeats(words);
    expect(result.status).toBe("ok");
    expect(result.findings).toEqual([]);
  });

  it("does not flag a repetition whose second occurrence is deleted", () => {
    const words = narration(PHRASE).map((word, i) => (i >= 19 && i <= 22 ? { ...word, deleted: true } : word));
    const result = detectPaceAndRepeats(words);
    expect(result.status).toBe("ok");
    expect(result.findings).toEqual([]);
  });

  it("does not flag a repetition with a deleted word inside one span", () => {
    const words = narration(PHRASE, ["the", "trick", "is", "really", "not"]).map((word, i) =>
      i === 22 ? { ...word, deleted: true } : word,
    );
    const result = detectPaceAndRepeats(words);
    expect(result.status).toBe("ok");
    expect(result.findings).toEqual([]);
  });

  it("does not flag a far-apart repetition", () => {
    const words = speak([{ texts: [...PHRASE, ...filler("f", 70), ...PHRASE], wpm: 120 }]);
    const result = detectPaceAndRepeats(words);
    expect(result.status).toBe("ok");
    expect(result.findings).toEqual([]);
  });

  it("flags a phrase repeated three times once", () => {
    const words = speak([
      {
        texts: [
          ...filler("a", 6), ...PHRASE, ...filler("b", 3), ...PHRASE, ...filler("c", 3), ...PHRASE, ...filler("d", 6),
        ],
        wpm: 120,
      },
    ]);
    const result = detectPaceAndRepeats(words);
    expect(result.status).toBe("ok");
    expect(result.findings).toHaveLength(1);
    const finding = result.findings[0]!;
    expect(finding.category).toBe("repeated-phrase");
    expect(finding.spans.map((s) => s.text)).toEqual(["the trick is not", "the trick is not"]);
    expect(finding.spans[0]!.startSeconds).toBeCloseTo(3.0);
    expect(finding.spans[1]!.startSeconds).toBeCloseTo(6.5);
  });
});

describe("pace", () => {
  it("finds nothing in a uniform transcript", () => {
    const result = detectPaceAndRepeats(speak([{ texts: filler("u", 40), wpm: 120 }]));
    expect(result.status).toBe("ok");
    expect(result.findings).toEqual([]);
    expect(result.unavailable).toEqual([]);
  });

  it("flags a sustained fast passage as fast, against the transcript's own baseline", () => {
    const words = speak([
      { texts: filler("a", 30), wpm: 120 },
      { texts: filler("b", 12), wpm: 360 },
      { texts: filler("c", 30), wpm: 120 },
    ]);
    const result = detectPaceAndRepeats(words);
    expect(result.status).toBe("ok");
    const pace = result.findings.filter((f) => f.category === "pace");
    expect(pace).toHaveLength(1);
    const finding = pace[0]!;
    expect(finding.evidence.direction).toBe("fast");
    expect(finding.evidence.baselineWordsPerMinute).toBeCloseTo(122.4, 0);
    expect(finding.evidence.wordsPerMinute!).toBeGreaterThan(finding.evidence.baselineWordsPerMinute!);
    // The fast passage is read between 15.0 s and 17.0 s.
    expect(finding.interval.startSeconds).toBeLessThan(17);
    expect(finding.interval.endSeconds).toBeGreaterThan(15);
    expect(finding.spans[0]!.text.length).toBeGreaterThan(0);
  });

  it("flags a sustained slow passage as slow", () => {
    const words = speak([
      { texts: filler("a", 30), wpm: 120 },
      { texts: filler("b", 12), wpm: 48 },
      { texts: filler("c", 30), wpm: 120 },
    ]);
    const result = detectPaceAndRepeats(words);
    expect(result.status).toBe("ok");
    const pace = result.findings.filter((f) => f.category === "pace");
    expect(pace).toHaveLength(1);
    const finding = pace[0]!;
    expect(finding.evidence.direction).toBe("slow");
    expect(finding.evidence.wordsPerMinute!).toBeLessThan(finding.evidence.baselineWordsPerMinute!);
    // The slow passage is read between 15.0 s and 30.0 s.
    expect(finding.interval.startSeconds).toBeLessThan(30);
    expect(finding.interval.endSeconds).toBeGreaterThan(15);
  });

  it("does not read long pauses alone as slow speech", () => {
    const words = speak([
      { texts: filler("a", 20), wpm: 120 },
      { texts: filler("b", 20), wpm: 120, pauseBefore: 5 },
      { texts: filler("c", 20), wpm: 120, pauseBefore: 8 },
    ]);
    const result = detectPaceAndRepeats(words);
    expect(result.status).toBe("ok");
    expect(result.findings).toEqual([]);
  });
});

describe("missing timestamps", () => {
  it("marks the result partial, says which words were left out, and still finds what it can", () => {
    const words = narration(PHRASE).map((word, i) =>
      i === 1 ? { ...word, start: null } : i === 2 ? { ...word, start: NaN } : i === 3 ? { ...word, start: Infinity } : word,
    );
    const result = detectPaceAndRepeats(words);
    expect(result.status).toBe("partial");
    expect(result.unavailable).toHaveLength(2);
    expect(result.unavailable.map((u) => u.check).sort()).toEqual(["pace", "repeated-phrase"]);
    for (const u of result.unavailable) expect(u.reason).toContain("left out");
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]!.category).toBe("repeated-phrase");
    expect(result.findings[0]!.evidence.phrase).toBe("the trick is not");
  });
});
