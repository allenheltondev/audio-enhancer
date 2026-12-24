import { describe, expect, it } from "vitest";
import { detectPaceAndRepeats, type InspectedWord } from "./pace";

/** Words one after another from `from`: each `length` seconds long with `gap` seconds after it. */
function say(texts: readonly string[], from = 0, length = 0.3, gap = 0.1): InspectedWord[] {
  return texts.map((text, i) => {
    const start = from + i * (length + gap);
    return { text, start, end: start + length };
  });
}
/** `count` words that never repeat. */
const unique = (count: number, prefix = "w") => Array.from({ length: count }, (_, i) => `${prefix}${i}`);
const endOf = (words: readonly InspectedWord[]) => words[words.length - 1]!.end!;

/** Stretches of new words back to back, each at its own [count, length, gap]. */
function stretches(...parts: [number, number, number][]): InspectedWord[] {
  const words: InspectedWord[] = [];
  parts.forEach(([count, length, gap], part) => {
    const from = words.length ? endOf(words) + 0.1 : 0;
    words.push(...say(unique(count, `p${part}w`), from, length, gap));
  });
  return words;
}

const of = (words: readonly InspectedWord[], category: "pace" | "repeated-phrase") =>
  detectPaceAndRepeats(words).findings.filter((f) => f.category === category);
const repeats = (words: readonly InspectedWord[]) => of(words, "repeated-phrase");
const paces = (words: readonly InspectedWord[]) => of(words, "pace");

describe("repeated phrases", () => {
  it("flags a phrase said again, once, with both spans", () => {
    const words = say("So the first thing is this. The first thing is, well".split(" "));
    const [finding, ...rest] = repeats(words);
    expect(rest).toEqual([]);
    expect(finding!.evidence.phrase).toBe("the first thing is");
    expect(finding!.spans).toEqual([
      { startSeconds: words[1]!.start, endSeconds: words[4]!.end, text: "the first thing is" },
      { startSeconds: words[6]!.start, endSeconds: words[9]!.end, text: "The first thing is," },
    ]);
    expect(finding!.interval).toEqual({ startSeconds: words[1]!.start, endSeconds: words[9]!.end });
  });

  it("ignores case, punctuation and tokens that are only punctuation", () => {
    const words = say(["Don't", "stop", "now.", "—", "DONT", "...", "stop,", "NOW!"]);
    words[5] = { text: "...", start: null, end: null };
    expect(repeats(words).map((f) => f.evidence.phrase)).toEqual(["dont stop now"]);
    expect(detectPaceAndRepeats(words).unavailable.map((u) => u.check)).toEqual(["pace"]);
  });

  it("puts a third take in the same finding", () => {
    const words = say("we can begin we can begin we can begin".split(" "));
    const found = repeats(words);
    expect(found).toHaveLength(1);
    expect(found[0]!.spans.map((s) => s.startSeconds)).toEqual([words[0]!.start, words[3]!.start, words[6]!.start]);
  });

  it("does not flag one or two words repeated", () => {
    expect(repeats(say("the the cat sat on on the mat today".split(" ")))).toEqual([]);
    expect(repeats(say("you know I think you know it works".split(" ")))).toEqual([]);
    expect(repeats(say("no no no no no no no no".split(" ")))).toEqual([]);
    expect(repeats(say("I am I am I am I am".split(" ")))).toEqual([]);
    expect(repeats(say("so I am I am I am I am here".split(" ")))).toEqual([]);
  });

  it("flags a three word phrase that reuses a word", () => {
    const words = say("step by step we go then step by step".split(" "));
    expect(repeats(words).map((f) => f.evidence.phrase)).toEqual(["step by step"]);
  });

  it("flags up to 30 seconds after the first take ends, not later", () => {
    const first = say(["open", "the", "door"]);
    const again = (wait: number) => [...first, ...say(["open", "the", "door"], endOf(first) + wait)];
    expect(repeats(again(29.9))).toHaveLength(1);
    expect(repeats(again(30.1))).toEqual([]);
  });

  it("measures from the end of a long first take", () => {
    const passage = unique(100);
    const first = say(passage);
    expect(repeats([...first, ...say(passage, endOf(first) + 1)])).toMatchObject([{ spans: [{ startSeconds: 0 }, {}] }]);
  });

  it("leaves out deleted words", () => {
    const words = say("take it from the top take it from the top".split(" "));
    const deletedFirst = words.map((w, i) => ({ ...w, deleted: i < 6 }));
    expect(repeats(deletedFirst)).toEqual([]);
    // A deleted stumble inside a take does not hide the repetition.
    const stumbled = say("take it from take it uh from".split(" "));
    stumbled[5] = { ...stumbled[5]!, deleted: true };
    expect(repeats(stumbled).map((f) => f.evidence.phrase)).toEqual(["take it from"]);
  });
});

describe("pace", () => {
  it("is clean for a steady transcript", () => {
    expect(detectPaceAndRepeats(say(unique(100)))).toEqual({ status: "ok", findings: [], unavailable: [] });
  });

  it.each([
    ["fast", 0.15, 0.05, 300],
    ["slow", 0.6, 0.2, 75],
  ] as const)("flags a sustained %s stretch against the transcript's own pace", (direction, length, gap, wpm) => {
    const words = stretches([60, 0.3, 0.1], [30, length, gap], [60, 0.3, 0.1]);
    const [finding, ...rest] = paces(words);
    expect(rest).toEqual([]);
    expect(finding!.evidence.direction).toBe(direction);
    expect(finding!.evidence.baselineWordsPerMinute).toBe(150);
    expect(Math.abs(finding!.evidence.wordsPerMinute! - wpm) / wpm).toBeLessThan(0.1);
    // Within a word or two of where the pace changes.
    expect(Math.abs(finding!.interval.startSeconds - words[60]!.start!)).toBeLessThan(1);
    expect(Math.abs(finding!.interval.endSeconds - words[89]!.end!)).toBeLessThan(1);
  });

  it("has no absolute pace: a slow speaker who stays slow is not flagged", () => {
    expect(paces(say(unique(80), 0, 0.7, 0.3))).toEqual([]);
  });

  it("does not flag a short burst", () => {
    expect(paces(stretches([60, 0.3, 0.1], [6, 0.1, 0.03], [60, 0.3, 0.1]))).toEqual([]);
  });

  it("does not read long pauses as slow speech", () => {
    const words: InspectedWord[] = [];
    for (let i = 0; i < 40; i++) words.push(...say(unique(3, `s${i}-`), i * 8));
    expect(paces(words)).toEqual([]);
  });

  it("does not read one overlong word as slow speech", () => {
    const words = stretches([50, 0.3, 0.1], [1, 12, 0.1], [50, 0.3, 0.1]);
    expect(paces(words)).toEqual([]);
  });

  it("does not count the time of deleted words", () => {
    const words = say(unique(120)).map((w, i) => ({ ...w, deleted: i >= 40 && i < 80 && i % 4 !== 0 }));
    expect(paces(words)).toEqual([]);
  });
});

describe("what could not be checked", () => {
  it("is unavailable for no words, or none left", () => {
    for (const words of [[], say(["a", "b"]).map((w) => ({ ...w, deleted: true })), say(["...", "—"])]) {
      const result = detectPaceAndRepeats(words);
      expect(result.status).toBe("unavailable");
      expect(result.unavailable.map((u) => u.check)).toEqual(["pace", "repeated-phrase"]);
      expect(result.findings).toEqual([]);
    }
  });

  it("is unavailable for a handful of words", () => {
    expect(detectPaceAndRepeats(say(["hello", "there", "everyone"])).status).toBe("unavailable");
  });

  it("is partial for a short transcript: repeats are checked, pace is not", () => {
    const result = detectPaceAndRepeats(say("here we go here we go".split(" ")));
    expect(result.status).toBe("partial");
    expect(result.unavailable).toEqual([{ check: "pace", reason: expect.stringContaining("at least 40") }]);
    expect(result.findings.map((f) => f.category)).toEqual(["repeated-phrase"]);
  });

  it.each([null, Number.NaN, Number.POSITIVE_INFINITY])("is unavailable when every timestamp is %s", (time) => {
    const result = detectPaceAndRepeats(unique(60).map((text) => ({ text, start: time, end: time })));
    expect(result.status).toBe("unavailable");
    expect(result.unavailable.map((u) => u.check)).toEqual(["pace", "repeated-phrase"]);
  });

  it("is partial, and says so for both checks, when some timestamps are missing", () => {
    const words = say(unique(80));
    words[10] = { ...words[10]!, start: null };
    words[11] = { ...words[11]!, end: Number.NaN };
    const result = detectPaceAndRepeats(words);
    expect(result.status).toBe("partial");
    expect(result.findings).toEqual([]);
    expect(result.unavailable).toEqual([
      { check: "pace", reason: "2 of 80 words have missing or invalid timestamps" },
      { check: "repeated-phrase", reason: "2 of 80 words have missing or invalid timestamps" },
    ]);
  });

  it("only reports spans it has times for", () => {
    const words = say("one two three four one two three four".split(" "));
    words[7] = { ...words[7]!, end: null };
    expect(repeats(words)).toMatchObject([{ evidence: { phrase: "one two three" } }]);
    words[4] = { ...words[4]!, start: null };
    const result = detectPaceAndRepeats(words);
    expect(result.findings.flatMap((f) => f.spans).every((s) => Number.isFinite(s.startSeconds))).toBe(true);
    expect(result.status).toBe("partial");
  });
});
