// Issue #28: deliberate repetition, case/punctuation-insensitive matching, deleted words,
// far-apart repetition, fast/slow segments vs the transcript's own baseline, long pauses,
// missing and non-finite timestamps, short and empty transcripts, and the mock sample.
import { describe, expect, it } from "vitest";
import sampleTranscript from "../mock/sample-transcript.json";
import { detectPaceAndRepeats } from "./pace";
import type { InspectionResult, InspectionWord } from "./pace";

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/** Unique word texts so only deliberate repetition can match. */
function tokens(n: number, prefix = "tok"): string[] {
  return Array.from({ length: n }, (_, i) => `${prefix}${i}`);
}

/** Words spoken at a steady pace: each word fills 75% of its slot, the rest is gap. */
function speak(texts: readonly string[], wpm: number, t0 = 0): InspectionWord[] {
  const per = 60 / wpm;
  const dur = per * 0.75;
  return texts.map((text, i) => ({
    text,
    start: round3(t0 + i * per),
    end: round3(t0 + i * per + dur),
    deleted: false,
  }));
}

/** Concatenates parts, shifting each so it starts `gap` seconds after the previous ends. */
function chain(gap: number, ...parts: readonly InspectionWord[][]): InspectionWord[] {
  const out: InspectionWord[] = [];
  let nextStart = 0;
  for (const part of parts) {
    const shift = nextStart - part[0]!.start!;
    const shifted = part.map((w) => ({
      ...w,
      start: round3(w.start! + shift),
      end: round3(w.end! + shift),
    }));
    out.push(...shifted);
    nextStart = round3(shifted[shifted.length - 1]!.end! + gap);
  }
  return out;
}

const PHRASE = ["the", "trick", "is", "not"];

/** Overwrites the texts at `at` with the phrase (or a variant of it). */
function withPhrase(words: InspectionWord[], at: number, texts: readonly string[] = PHRASE): void {
  texts.forEach((text, k) => {
    words[at + k]!.text = text;
  });
}

function repeatsOf(result: InspectionResult) {
  return result.findings.filter((f) => f.category === "repeated-phrase");
}

function paceOf(result: InspectionResult) {
  return result.findings.filter((f) => f.category === "pace");
}

describe("repeated phrases", () => {
  it("flags a deliberate repetition once, with both spans", () => {
    const words = speak(tokens(40), 150);
    withPhrase(words, 10);
    withPhrase(words, 25);
    const result = detectPaceAndRepeats(words);
    expect(result.status).toBe("ok");
    expect(result.unavailable).toEqual([]);
    expect(result.findings).toHaveLength(1);
    const finding = result.findings[0]!;
    expect(finding.category).toBe("repeated-phrase");
    expect(finding.evidence.phrase).toBe("the trick is not");
    expect(finding.interval.startSeconds).toBeCloseTo(4.0, 6);
    expect(finding.interval.endSeconds).toBeCloseTo(11.5, 6);
    expect(finding.spans).toHaveLength(2);
    expect(finding.spans[0]!.text).toBe("the trick is not");
    expect(finding.spans[0]!.startSeconds).toBeCloseTo(4.0, 6);
    expect(finding.spans[0]!.endSeconds).toBeCloseTo(5.5, 6);
    expect(finding.spans[1]!.text).toBe("the trick is not");
    expect(finding.spans[1]!.startSeconds).toBeCloseTo(10.0, 6);
    expect(finding.spans[1]!.endSeconds).toBeCloseTo(11.5, 6);
  });

  it("matches case- and punctuation-insensitively", () => {
    const words = speak(tokens(40), 150);
    withPhrase(words, 10);
    withPhrase(words, 25, ["The", "Trick", "Is", "Not,"]);
    const repeats = repeatsOf(detectPaceAndRepeats(words));
    expect(repeats).toHaveLength(1);
    expect(repeats[0]!.evidence.phrase).toBe("the trick is not");
    expect(repeats[0]!.spans[0]!.text).toBe("the trick is not");
    expect(repeats[0]!.spans[1]!.text).toBe("The Trick Is Not,");
  });

  it("does not flag one-word repetition", () => {
    const words = speak(tokens(40), 150);
    words[10]!.text = "hello";
    words[25]!.text = "hello";
    const result = detectPaceAndRepeats(words);
    expect(result.status).toBe("ok");
    expect(result.findings).toEqual([]);
  });

  it("does not flag two-word repetition", () => {
    const words = speak(tokens(40), 150);
    words[10]!.text = "hello";
    words[11]!.text = "world";
    words[25]!.text = "hello";
    words[26]!.text = "world";
    const result = detectPaceAndRepeats(words);
    expect(result.status).toBe("ok");
    expect(result.findings).toEqual([]);
  });

  it("does not flag when the second occurrence is deleted", () => {
    const words = speak(tokens(40), 150);
    withPhrase(words, 10);
    withPhrase(words, 25);
    for (let i = 25; i <= 28; i += 1) words[i]!.deleted = true;
    const result = detectPaceAndRepeats(words);
    expect(repeatsOf(result)).toHaveLength(0);
  });

  it("does not flag a phrase that spans a deleted word", () => {
    const words = speak(tokens(40), 150);
    withPhrase(words, 10);
    withPhrase(words, 25);
    words[12]!.deleted = true; // the "is" of the first occurrence
    const result = detectPaceAndRepeats(words);
    expect(repeatsOf(result)).toHaveLength(0);
  });

  it("still flags when deleted words sit between the two occurrences", () => {
    const words = speak(tokens(40), 150);
    withPhrase(words, 10);
    withPhrase(words, 25);
    for (let i = 20; i <= 22; i += 1) words[i]!.deleted = true;
    const repeats = repeatsOf(detectPaceAndRepeats(words));
    expect(repeats).toHaveLength(1);
    expect(repeats[0]!.evidence.phrase).toBe("the trick is not");
    expect(repeats[0]!.spans[0]!.text).toBe("the trick is not");
    expect(repeats[0]!.spans[1]!.text).toBe("the trick is not");
  });

  it("does not flag repetition whose second span starts more than 30s after the first ends", () => {
    const first = speak(tokens(20, "a"), 150);
    withPhrase(first, 5);
    const second = speak(tokens(20, "w"), 150);
    withPhrase(second, 5);
    const result = detectPaceAndRepeats(chain(40, first, second));
    expect(result.status).toBe("ok");
    expect(result.findings).toEqual([]);
  });
});

describe("pace", () => {
  it("flags a sustained fast segment against the transcript's own baseline", () => {
    const words = chain(
      0.1,
      speak(tokens(60, "a"), 150),
      speak(tokens(30, "b"), 300),
      speak(tokens(60, "c"), 150),
    );
    const result = detectPaceAndRepeats(words);
    expect(result.status).toBe("ok");
    expect(repeatsOf(result)).toHaveLength(0);
    const pace = paceOf(result);
    expect(pace).toHaveLength(1);
    expect(pace[0]!.evidence.direction).toBe("fast");
    expect(pace[0]!.interval.startSeconds).toBeCloseTo(24.0, 6);
    expect(pace[0]!.interval.endSeconds).toBeCloseTo(29.95, 6);
    expect(pace[0]!.evidence.wordsPerMinute!).toBeGreaterThan(
      pace[0]!.evidence.baselineWordsPerMinute! * 1.5,
    );
  });

  it("flags a sustained slow segment against the transcript's own baseline", () => {
    const words = chain(
      0.1,
      speak(tokens(60, "a"), 150),
      speak(tokens(30, "b"), 50),
      speak(tokens(60, "c"), 150),
    );
    const result = detectPaceAndRepeats(words);
    expect(result.status).toBe("ok");
    const pace = paceOf(result);
    expect(pace).toHaveLength(1);
    expect(pace[0]!.evidence.direction).toBe("slow");
    expect(pace[0]!.interval.startSeconds).toBeCloseTo(22.0, 6);
    expect(pace[0]!.interval.endSeconds).toBeCloseTo(61.7, 6);
    expect(pace[0]!.evidence.wordsPerMinute!).toBeLessThan(
      pace[0]!.evidence.baselineWordsPerMinute! * 0.65,
    );
  });

  it("does not read a long pause as slow speech", () => {
    const words = chain(20, speak(tokens(30, "a"), 150), speak(tokens(30, "b"), 150));
    const result = detectPaceAndRepeats(words);
    expect(result.status).toBe("ok");
    expect(result.findings).toEqual([]);
  });
});

describe("unavailable checks", () => {
  it("marks missing timestamps as partial and still runs on the remaining words", () => {
    const words = speak(tokens(40), 150);
    withPhrase(words, 10);
    withPhrase(words, 25);
    for (let i = 5; i <= 8; i += 1) {
      words[i]!.start = null;
      words[i]!.end = null;
    }
    const result = detectPaceAndRepeats(words);
    expect(result.status).toBe("partial");
    expect(result.unavailable.map((u) => u.check)).toContain("timestamps");
    const repeats = repeatsOf(result);
    expect(repeats).toHaveLength(1);
    expect(repeats[0]!.evidence.phrase).toBe("the trick is not");
  });

  it("marks non-finite timestamps as partial", () => {
    const words = speak(tokens(40), 150);
    withPhrase(words, 10);
    withPhrase(words, 25);
    words[5]!.start = Number.NaN;
    words[6]!.end = Number.POSITIVE_INFINITY;
    const result = detectPaceAndRepeats(words);
    expect(result.status).toBe("partial");
    expect(result.unavailable.map((u) => u.check)).toContain("timestamps");
    expect(repeatsOf(result)).toHaveLength(1);
  });

  it("is unavailable when no word has usable timestamps", () => {
    const words = speak(tokens(10), 150).map((w) => ({ ...w, start: null, end: null }));
    const result = detectPaceAndRepeats(words);
    expect(result.status).toBe("unavailable");
    expect(result.findings).toEqual([]);
    expect(result.unavailable.map((u) => u.check)).toEqual(
      expect.arrayContaining(["timestamps", "pace", "repeated-phrase"]),
    );
  });

  it("is unavailable for a transcript too short for either check", () => {
    const result = detectPaceAndRepeats(speak(tokens(5), 150));
    expect(result.status).toBe("unavailable");
    expect(result.findings).toEqual([]);
    expect(result.unavailable.map((u) => u.check)).toEqual(
      expect.arrayContaining(["pace", "repeated-phrase"]),
    );
  });

  it("is partial when only the pace check lacks material", () => {
    const result = detectPaceAndRepeats(speak(tokens(10), 150));
    expect(result.status).toBe("partial");
    expect(result.findings).toEqual([]);
    expect(result.unavailable.map((u) => u.check)).toEqual(["pace"]);
  });

  it("is unavailable for empty input, and says so", () => {
    const result = detectPaceAndRepeats([]);
    expect(result.status).toBe("unavailable");
    expect(result.findings).toEqual([]);
    expect(result.unavailable.length).toBeGreaterThan(0);
    for (const check of result.unavailable) {
      expect(check.reason).toContain("empty");
    }
  });
});

describe("the mock sample transcript", () => {
  it("finds the false start as a repeated phrase", () => {
    const result = detectPaceAndRepeats(sampleTranscript.words as InspectionWord[]);
    expect(result.status).toBe("ok");
    const repeats = repeatsOf(result);
    expect(repeats).toHaveLength(1);
    const finding = repeats[0]!;
    expect(finding.evidence.phrase).toBe("the trick is not");
    expect(finding.spans[0]!.text).toBe("The trick is not,");
    expect(finding.spans[0]!.startSeconds).toBeCloseTo(13.081, 6);
    expect(finding.spans[0]!.endSeconds).toBeCloseTo(14.638, 6);
    expect(finding.spans[1]!.text).toBe("the trick is not");
    expect(finding.spans[1]!.startSeconds).toBeCloseTo(14.708, 6);
    expect(finding.spans[1]!.endSeconds).toBeCloseTo(16.264, 6);
  });
});
