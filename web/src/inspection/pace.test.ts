import { expect, test } from "vitest";
import sample from "../mock/sample-transcript.json";
import { detectPaceAndRepeats, type TimedWord } from "./pace";

/** `text` as words, one every `step` seconds from `from`, each lasting 80% of it. */
function say(text: string, from = 0, step = 0.4): TimedWord[] {
  return text.split(" ").map((word, i) => ({ text: word, start: from + i * step, end: from + (i + 0.8) * step }));
}
/** `count` different words. */
const filler = (count: number, from = 0, step = 0.4, tag = "w") =>
  say(Array.from({ length: count }, (_, i) => `${tag}${i}`).join(" "), from, step);
/** Stretches of different words back to back: [count, seconds per word, pause after]. */
function stretches(...parts: [number, number, number?][]): TimedWord[] {
  let from = 0;
  return parts.flatMap(([count, step, pause = 0], p) => {
    const words = filler(count, from, step, `p${p}-`);
    from += count * step + pause;
    return words;
  });
}
const repeats = (words: TimedWord[]) => detectPaceAndRepeats(words).findings.filter((f) => f.category === "repeated-phrase");
const paces = (words: TimedWord[]) => detectPaceAndRepeats(words).findings.filter((f) => f.category === "pace");

test("a deliberate repetition is flagged once with both spans, ignoring case and punctuation", () => {
  const found = repeats(say("So the trick is not, the TRICK is not expensive gear."));
  expect(found).toHaveLength(1);
  expect(found[0]!.evidence).toEqual({ phrase: "the trick is not" });
  expect(found[0]!.spans.map((s) => s.text)).toEqual(["the trick is not,", "the TRICK is not"]);
  expect(found[0]!.spans[0]!.startSeconds).toBeCloseTo(0.4);
  expect(found[0]!.spans[1]!.startSeconds).toBeCloseTo(2);
  expect(found[0]!.interval).toEqual({ startSeconds: found[0]!.spans[0]!.startSeconds, endSeconds: found[0]!.spans[1]!.endSeconds });
});

test("apostrophes and punctuation on their own do not hide a repeat", () => {
  const words = say("it's a good room — it’s a good — room indeed");
  words[4] = { text: "—", start: null, end: null };
  expect(repeats(words).map((f) => f.evidence.phrase)).toEqual(["its a good room"]);
  expect(detectPaceAndRepeats(words).unavailable.map((u) => u.check)).toEqual(["pace"]);
});

test("each extra take pairs with the one before", () => {
  const found = repeats(say("we begin here we begin here we begin here"));
  expect(found.map((f) => f.spans.map((s) => Math.round(s.startSeconds / 0.4)))).toEqual([[0, 3], [3, 6]]);
});

test("repeating one or two words is not flagged", () => {
  expect(repeats(say("very very good you know you know what I mean the the end"))).toEqual([]);
  expect(repeats(say("no no no no no no no no"))).toEqual([]);
  expect(repeats(say("I know I know I know I know yes"))).toEqual([]);
});

test("the second time must start within 30 s of the first ending, pauses included", () => {
  const phrase = "open the front door";
  // The first ends at 1.52 s.
  expect(repeats([...say(phrase), ...say(phrase, 31.5)])).toHaveLength(1);
  expect(repeats([...say(phrase), ...say(phrase, 31.6)])).toEqual([]);
  expect(repeats([...say(phrase), ...filler(100, 2), ...say(phrase, 43)])).toEqual([]);
});

test("deleted words are neither repeats nor in the way of one", () => {
  const cut = say("the trick is the trick is simple enough").map((w, i) => (i < 3 ? { ...w, deleted: true } : w));
  expect(repeats(cut)).toEqual([]);
  const stumble = say("the trick um is the trick is simple");
  stumble[2]!.deleted = true;
  expect(repeats(stumble).map((f) => f.spans[0]!.text)).toEqual(["the trick is"]);
});

test("missing and non-finite timestamps are marked, never silently clean", () => {
  const words = say("the trick is here the trick is here today");
  words[1] = { ...words[1]!, start: null };
  words[5] = { ...words[5]!, end: NaN };
  words[8] = { ...words[8]!, start: Infinity };
  const result = detectPaceAndRepeats(words);
  expect(result.status).toBe("partial");
  expect(result.unavailable.find((u) => u.check === "repeated-phrase")?.reason).toBe("3 of 9 words have no usable timestamps");
  // Untimed words inside a phrase still match; the spans are bounded by timed ones.
  expect(result.findings.map((f) => f.evidence.phrase)).toEqual(["the trick is here"]);

  const untimed = detectPaceAndRepeats(words.map((w) => ({ ...w, start: null, end: null })));
  expect(untimed.status).toBe("unavailable");
  expect(untimed.findings).toEqual([]);
  expect(untimed.unavailable).toEqual([
    { check: "pace", reason: "no word has usable timestamps" },
    { check: "repeated-phrase", reason: "no word has usable timestamps" },
  ]);
});

test("a phrase whose end has no time is reported up to the last timed word", () => {
  const words = say("one two three four one two three four");
  words[7] = { ...words[7]!, end: null };
  expect(repeats(words).map((f) => f.evidence.phrase)).toEqual(["one two three"]);
});

test("empty and very short transcripts are unavailable; short ones are partial", () => {
  for (const words of [[], say("hello there"), say("gone now").map((w) => ({ ...w, deleted: true }))]) {
    const result = detectPaceAndRepeats(words);
    expect(result.status).toBe("unavailable");
    expect(result.unavailable.map((u) => u.check)).toEqual(["pace", "repeated-phrase"]);
  }
  const short = detectPaceAndRepeats(say("say it again say it again"));
  expect(short.status).toBe("partial");
  expect(short.unavailable.map((u) => u.check)).toEqual(["pace"]);
  expect(short.findings).toHaveLength(1);
});

test("a steady reading is clean", () => {
  expect(detectPaceAndRepeats(filler(150))).toEqual({ status: "ok", findings: [], unavailable: [] });
});

test("uneven word lengths and sentence pauses are not a pace change", () => {
  const lengths = [0.12, 0.55, 0.2, 0.7, 0.15, 0.3, 0.1, 0.45, 0.25, 0.6, 0.18];
  let from = 0;
  const words = Array.from({ length: 300 }, (_, i) => {
    const length = lengths[(i * 7 + Math.floor(i / 13)) % lengths.length]!;
    const word = { text: `w${i}`, start: from, end: from + length };
    from = word.end + (i % 17 === 16 ? 2 : 0.06);
    return word;
  });
  expect(paces(words)).toEqual([]);
});

test.each([
  ["fast", 0.2, 300],
  ["slow", 0.8, 75],
] as const)("a sustained %s stretch is flagged against the transcript's own baseline", (direction, step, wpm) => {
  const found = paces(stretches([80, 0.4], [40, step], [80, 0.4]));
  expect(found).toHaveLength(1);
  expect(found[0]!.evidence.direction).toBe(direction);
  expect(found[0]!.evidence.wordsPerMinute).toBeCloseTo(wpm, -1);
  expect(found[0]!.evidence.baselineWordsPerMinute).toBeCloseTo(150, 0);
  expect(found[0]!.spans).toHaveLength(1);
  expect(found[0]!.spans[0]!.text.split(" ")[0]).toBe("p1-0");
  expect(found[0]!.spans[0]!.text.split(" ").at(-1)).toBe("p1-39");
  expect(found[0]!.interval.startSeconds).toBeCloseTo(32);
});

test("a fast or slow stretch at either end is found too", () => {
  expect(paces(stretches([40, 0.2], [100, 0.4])).map((f) => f.evidence.direction)).toEqual(["fast"]);
  expect(paces(stretches([100, 0.4], [20, 0.8])).map((f) => f.evidence.direction)).toEqual(["slow"]);
});

test("a brief burst or a milder change is not flagged", () => {
  expect(paces(stretches([80, 0.4], [8, 0.2], [80, 0.4]))).toEqual([]);
  expect(paces(stretches([80, 0.4], [60, 0.3], [80, 0.4]))).toEqual([]);
  expect(paces(stretches([80, 0.4], [30, 0.55], [80, 0.4]))).toEqual([]);
});

test("long pauses, shortened or deleted stretches do not read as slow speech", () => {
  const pausing = stretches([60, 0.4], ...Array.from({ length: 10 }, (): [number, number, number] => [4, 0.4, 3]), [60, 0.4]);
  expect(paces(pausing)).toEqual([]);
  const edited = filler(200).map((w, i) => (i >= 60 && i < 140 && i % 3 ? { ...w, deleted: true } : w));
  expect(paces(edited)).toEqual([]);
});

test("the sample recording's false start is found, with no pace findings", () => {
  const result = detectPaceAndRepeats(sample.words);
  expect(result.status).toBe("ok");
  expect(result.findings.map((f) => [f.category, f.evidence.phrase])).toEqual([["repeated-phrase", "the trick is not"]]);
});
