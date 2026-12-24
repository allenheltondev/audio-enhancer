import { describe, expect, it } from "vitest";
import { detectPaceAndRepeats, type InspectionWord } from "./pace";

interface Timing { length?: number; gap?: number }

/** Words read one after another from `at`: by default 0.3 s each with 0.1 s between (150 per minute). */
function read(texts: string | string[], at = 0, { length = 0.3, gap = 0.1 }: Timing = {}): InspectionWord[] {
  const list = typeof texts === "string" ? texts.split(" ") : texts;
  return list.map((text, i) => {
    const start = at + i * (length + gap);
    return { text, start, end: start + length };
  });
}

/** `count` words that never repeat. */
const unique = (count: number, prefix = "w") => Array.from({ length: count }, (_, i) => `${prefix}${i}`);

/** Stretches read one after another, each with its own timing. */
function stretches(...parts: [count: number, timing?: Timing][]): InspectionWord[] {
  const words: InspectionWord[] = [];
  let at = 0;
  parts.forEach(([count, timing], p) => {
    words.push(...read(unique(count, `p${p}w`), at, timing));
    at = words[words.length - 1]!.end! + 0.1;
  });
  return words;
}

const FAST: Timing = { length: 0.15, gap: 0.05 };
const SLOW: Timing = { length: 0.6, gap: 0.2 };

const repeats = (words: InspectionWord[]) => detectPaceAndRepeats(words).findings.filter((f) => f.category === "repeated-phrase");
const paces = (words: InspectionWord[]) => detectPaceAndRepeats(words).findings.filter((f) => f.category === "pace");

describe("repeated phrases", () => {
  it("flags a nearby repeat once, with both spans, ignoring case and punctuation", () => {
    const words = read("The trick is, not the TRICK is not expensive gear.");
    const result = detectPaceAndRepeats(words);
    expect(result.findings).toHaveLength(1);
    const [finding] = result.findings;
    expect(finding!.category).toBe("repeated-phrase");
    expect(finding!.evidence.phrase).toBe("the trick is not");
    expect(finding!.spans.map((s) => s.text)).toEqual(["The trick is, not", "the TRICK is not"]);
    expect(finding!.spans[0]!.startSeconds).toBe(0);
    expect(finding!.spans[1]!.startSeconds).toBe(words[4]!.start);
    expect(finding!.interval).toEqual({ startSeconds: 0, endSeconds: words[7]!.end });
  });

  it("puts three takes in one finding", () => {
    const [finding, ...rest] = repeats(read("we start here we start here we start here today"));
    expect(rest).toEqual([]);
    expect(finding!.spans).toHaveLength(3);
  });

  it("leaves deliberate repetition of one or two words alone", () => {
    for (const text of [
      "it was very very very very very very good",
      "thank you thank you thank you thank you thank you",
      "no no no and then much later no no no again",
      "thank you thank you so they said thank you thank you",
      "location location location is what matters about location location location",
    ]) expect(repeats(read(text)), text).toEqual([]);
  });

  it("flags deliberate repetition of a longer phrase, including one that starts and ends alike", () => {
    expect(repeats(read("we go step by step and keep going step by step"))).toHaveLength(1);
  });

  it("does not count two-word phrases", () => {
    expect(repeats(read("the trick works because the trick helps everyone here"))).toEqual([]);
  });

  it("flags only when the second starts within 30 s of the first ending", () => {
    const first = read("open the window please");
    const end = first[3]!.end!;
    const again = (after: number) => repeats([...first, ...read("open the window please", end + after)]);
    expect(again(30)).toHaveLength(1);
    expect(again(30.1)).toEqual([]);
  });

  it("ignores deleted words, and hesitations", () => {
    const words = read("open the window open the window");
    expect(repeats(words.map((w, i) => ({ ...w, deleted: i < 3 })))).toEqual([]);
    // With the word in the middle cut, the phrase is what is left.
    const cut = read("open the big window open the window").map((w, i) => ({ ...w, deleted: i === 2 }));
    expect(repeats(cut)).toHaveLength(1);
    expect(repeats(read("open the, um, window uh open the window"))).toHaveLength(1);
  });

  it("does not let punctuation on its own break a phrase", () => {
    expect(repeats(read("open the — window , open the window ."))).toHaveLength(1);
  });
});

describe("pace", () => {
  it("is clean for a steady reading", () => {
    expect(detectPaceAndRepeats(read(unique(100)))).toEqual({ status: "ok", findings: [], unavailable: [] });
  });

  it.each([["fast", FAST, 300], ["slow", SLOW, 75]] as const)("flags a sustained %s stretch", (direction, timing, wpm) => {
    const words = stretches([60], [30, timing], [60]);
    const [finding, ...rest] = paces(words);
    expect(rest).toEqual([]);
    expect(finding!.evidence).toMatchObject({ direction, baselineWordsPerMinute: 150 });
    // The last word of the stretch is followed by the steady reading's gap, not its own.
    expect(Math.abs(finding!.evidence.wordsPerMinute! - wpm)).toBeLessThan(wpm * 0.01);
    expect(finding!.interval).toEqual({ startSeconds: words[60]!.start, endSeconds: words[89]!.end });
    expect(finding!.spans[0]!.text.split(" ")).toHaveLength(30);
  });

  it("flags a stretch at the start of the recording", () => {
    expect(paces(stretches([25, FAST], [80]))[0]!.interval.startSeconds).toBe(0);
  });

  it("measures against the recording's own pace, not a fixed one", () => {
    expect(paces(read(unique(100), 0, FAST))).toEqual([]);
    expect(paces(read(unique(100), 0, SLOW))).toEqual([]);
  });

  it("ignores changes inside the bounds and short bursts", () => {
    expect(paces(stretches([60], [30, { length: 0.22, gap: 0.07 }], [60]))).toEqual([]);
    expect(paces(stretches([60], [30, { length: 0.42, gap: 0.14 }], [60]))).toEqual([]);
    expect(paces(stretches([60], [6, FAST], [60]))).toEqual([]);
    expect(paces(stretches([60], [1, { length: 8 }], [60]))).toEqual([]);
  });

  it("does not read long pauses as slow speech", () => {
    expect(paces(stretches([60], [30, { gap: 3 }], [60]))).toEqual([]);
    let shift = 0;
    const paused = read(unique(120)).map((w, i) => {
      if (i > 40 && i < 80 && i % 3 === 0) shift += 2;
      return { ...w, start: w.start! + shift, end: w.end! + shift };
    });
    expect(paces(paused)).toEqual([]);
  });

  it("does not count the time of deleted or untimed words", () => {
    const words = stretches([50], [30, SLOW], [50]);
    const inSlow = (i: number) => i >= 50 && i < 80;
    expect(paces(words.map((w, i) => ({ ...w, deleted: inSlow(i) })))).toEqual([]);
    expect(paces(words.map((w, i) => (inSlow(i) ? { ...w, start: null, end: null } : w)))).toEqual([]);
  });
});

describe("unavailable checks", () => {
  const checks = (words: InspectionWord[]) => {
    const result = detectPaceAndRepeats(words);
    return [result.status, result.unavailable.map((u) => u.check)];
  };

  it("says an empty transcript could not be checked", () => {
    expect(checks([])).toEqual(["unavailable", ["pace", "repeated-phrase"]]);
    expect(checks(read("a b c").map((w) => ({ ...w, deleted: true })))).toEqual(["unavailable", ["pace", "repeated-phrase"]]);
  });

  it("runs what a short transcript allows", () => {
    expect(checks(read("one two three"))).toEqual(["unavailable", ["pace", "repeated-phrase"]]);
    expect(checks(read(unique(39)))).toEqual(["partial", ["pace"]]);
    expect(checks(read(unique(40)))).toEqual(["ok", []]);
  });

  it.each([null, NaN, Infinity])("is partial when a timestamp is %s, and still checks the rest", (bad) => {
    const words = read([...unique(50), ..."open the window open the window".split(" ")]);
    words[10] = { ...words[10]!, start: bad };
    words[20] = { ...words[20]!, end: bad };
    const result = detectPaceAndRepeats(words);
    expect(result.status).toBe("partial");
    expect(result.unavailable.map((u) => u.check)).toEqual(["pace", "repeated-phrase"]);
    expect(result.unavailable[0]!.reason).toContain("2 words have no usable timestamps");
    expect(result.findings).toHaveLength(1);
  });

  it("is unavailable when nothing is timed", () => {
    expect(checks(read(unique(60)).map((w) => ({ ...w, start: null, end: null })))).toEqual(["unavailable", ["pace", "repeated-phrase"]]);
  });

  it("does not join a phrase across an untimed word", () => {
    const words = read("open the big window then open the window now");
    words[2] = { ...words[2]!, start: null };
    expect(repeats(words)).toEqual([]);
  });

  it("does not divide by zero when words take no time", () => {
    const words = read(unique(50)).map((w) => ({ ...w, start: 1, end: 1 }));
    expect(checks(words)).toEqual(["partial", ["pace"]]);
  });
});
