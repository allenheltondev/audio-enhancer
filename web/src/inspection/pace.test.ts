import { describe, expect, it } from "vitest";
import {
  detectPaceAndRepeats,
  FAST_RATIO,
  REPEAT_MAX_GAP_SECONDS,
  SLOW_RATIO,
  type Finding,
  type PaceAndRepeatsResult,
  type TimedWord,
} from "./pace";

const w = (
  text: string,
  start: number | null,
  end: number | null,
  deleted?: boolean,
): TimedWord => ({ text, start, end, deleted });

const range = (n: number): number[] =>
  Array.from({ length: n }, (_, i) => i);

/** Words at a steady rate: each lasts `dur` seconds, `gap` seconds before the next. */
function stretch(
  texts: readonly string[],
  from: number,
  dur: number,
  gap: number,
): TimedWord[] {
  return texts.map((text, i) =>
    w(text, from + i * (dur + gap), from + i * (dur + gap) + dur),
  );
}

/** Parts laid end to end, each at its own steady rate. */
function chain(
  parts: readonly { texts: readonly string[]; dur: number; gap: number }[],
): TimedWord[] {
  const words: TimedWord[] = [];
  let t = 0;
  for (const part of parts) {
    for (const text of part.texts) {
      words.push(w(text, t, t + part.dur));
      t += part.dur + part.gap;
    }
  }
  return words;
}

const repeats = (result: PaceAndRepeatsResult): Finding[] =>
  result.findings.filter((f) => f.category === "repeated-phrase");

const paceFindings = (result: PaceAndRepeatsResult): Finding[] =>
  result.findings.filter((f) => f.category === "pace");

/**
 * 24 words at a steady pace with one deliberate repetition: "The trick is
 * not," at 0-1.9s and "the trick is not." at 8.0-9.64s. All other words are
 * distinct, so nothing else can flag.
 */
function repetitionTranscript(): TimedWord[] {
  return [
    ...stretch(["The", "trick", "is", "not,"], 0, 0.4, 0.1),
    ...stretch(
      [
        "welcome",
        "back",
        "today",
        "we",
        "are",
        "talking",
        "about",
        "how",
        "to",
        "make",
        "a",
        "recording",
      ],
      2.0,
      0.35,
      0.08,
    ),
    ...stretch(["the", "trick", "is", "not."], 8.0, 0.35, 0.08),
    ...stretch(["sound", "like", "very", "clear"], 9.8, 0.35, 0.08),
  ];
}

describe("input problems", () => {
  it("marks empty input unavailable", () => {
    const result = detectPaceAndRepeats([]);
    expect(result.status).toBe("unavailable");
    expect(result.findings).toEqual([]);
    expect(result.unavailable.map((u) => u.check)).toContain("pace");
    expect(result.unavailable.map((u) => u.check)).toContain(
      "repeated-phrase",
    );
  });

  it("marks a very short transcript unavailable", () => {
    const result = detectPaceAndRepeats(
      stretch(["a", "b", "c", "d", "e"], 0, 0.5, 0.25),
    );
    expect(result.status).toBe("unavailable");
    expect(result.findings).toEqual([]);
    expect(result.unavailable.map((u) => u.check)).toContain("pace");
    expect(result.unavailable.map((u) => u.check)).toContain(
      "repeated-phrase",
    );
  });

  it("marks only pace unavailable for a mid-size transcript", () => {
    const result = detectPaceAndRepeats(
      stretch(
        ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l"],
        0,
        0.5,
        0.25,
      ),
    );
    expect(result.status).toBe("partial");
    expect(result.findings).toEqual([]);
    expect(result.unavailable.map((u) => u.check)).toContain("pace");
    expect(result.unavailable.map((u) => u.check)).not.toContain(
      "repeated-phrase",
    );
  });

  it("marks missing, non-finite and reversed timestamps and still inspects the rest", () => {
    const words = repetitionTranscript();
    words[5] = { ...words[5]!, start: null };
    words[9] = { ...words[9]!, end: Number.NaN };
    words.push(w("extra", 12.0, 11.0)); // reversed
    const result = detectPaceAndRepeats(words);
    expect(result.status).toBe("partial");
    const timestamps = result.unavailable.find(
      (u) => u.check === "timestamps",
    );
    expect(timestamps).toBeDefined();
    expect(timestamps!.reason).toContain("3 of 25");
    // The repetition among the intact words still flags.
    expect(repeats(result)).toHaveLength(1);
    expect(paceFindings(result)).toHaveLength(0);
  });

  it("marks the result unavailable when no timestamp is usable", () => {
    const result = detectPaceAndRepeats([
      w("a", null, null),
      w("b", Number.NaN, 1),
      w("c", 0, Number.POSITIVE_INFINITY),
    ]);
    expect(result.status).toBe("unavailable");
    expect(result.findings).toEqual([]);
    const checks = result.unavailable.map((u) => u.check);
    expect(checks).toContain("timestamps");
    expect(checks).toContain("pace");
    expect(checks).toContain("repeated-phrase");
  });

  it("leaves deleted words out silently", () => {
    const words = [
      ...stretch(["the", "trick", "is", "not"], 0, 0.5, 0.25),
      ...stretch(["f1", "f2", "f3", "f4"], 3.5, 0.5, 0.25),
      ...stretch(["the", "trick", "is", "not"], 6.5, 0.5, 0.25).map(
        (word) => ({ ...word, deleted: true }),
      ),
    ];
    const result = detectPaceAndRepeats(words);
    expect(repeats(result)).toHaveLength(0);
    expect(
      result.unavailable.some((u) => u.check === "timestamps"),
    ).toBe(false);
  });
});

describe("repeated phrases", () => {
  it("flags a deliberate repetition once, with both spans", () => {
    const result = detectPaceAndRepeats(repetitionTranscript());
    expect(result.status).toBe("ok");
    expect(result.unavailable).toEqual([]);
    const found = repeats(result);
    expect(found).toHaveLength(1);
    const finding = found[0]!;
    expect(finding.spans).toHaveLength(2);
    expect(finding.spans[0]!.text).toBe("The trick is not,");
    expect(finding.spans[1]!.text).toBe("the trick is not.");
    expect(finding.spans[0]!.startSeconds).toBeCloseTo(0);
    expect(finding.spans[0]!.endSeconds).toBeCloseTo(1.9);
    expect(finding.spans[1]!.startSeconds).toBeCloseTo(8.0);
    expect(finding.spans[1]!.endSeconds).toBeCloseTo(9.64);
    expect(finding.interval.startSeconds).toBeCloseTo(0);
    expect(finding.interval.endSeconds).toBeCloseTo(9.64);
    // Case and punctuation are ignored when matching.
    expect(finding.evidence.phrase).toBe("the trick is not");
    expect(paceFindings(result)).toHaveLength(0);
  });

  it("extends a repetition to the longest matching passage", () => {
    const words = [
      ...stretch(["alpha", "beta", "gamma", "delta", "epsilon"], 0, 0.3, 0.1),
      ...stretch(["f1", "f2", "f3", "f4", "f5", "f6"], 2.2, 0.3, 0.1),
      ...stretch(["alpha", "beta", "gamma", "delta", "epsilon"], 4.6, 0.3, 0.1),
    ];
    const result = detectPaceAndRepeats(words);
    const found = repeats(result);
    expect(found).toHaveLength(1);
    const finding = found[0]!;
    expect(finding.evidence.phrase).toBe("alpha beta gamma delta epsilon");
    expect(finding.spans).toHaveLength(2);
    expect(finding.spans[0]!.text).toBe("alpha beta gamma delta epsilon");
    expect(finding.spans[1]!.text).toBe("alpha beta gamma delta epsilon");
  });

  it("does not flag repetitions of one or two words", () => {
    const words = [
      ...stretch(["very", "very"], 0, 0.3, 0.1),
      ...stretch(["is", "not"], 0.9, 0.3, 0.1),
      ...stretch(["f1", "f2"], 1.7, 0.3, 0.1),
      ...stretch(["is", "not"], 2.5, 0.3, 0.1),
    ];
    expect(repeats(detectPaceAndRepeats(words))).toHaveLength(0);
  });

  it("flags a second span starting exactly 30s after the first ends, and not beyond", () => {
    const phrase = ["the", "trick", "is", "not"];
    // dur 0.5 / gap 0.25 keeps every timestamp an exact binary fraction:
    // the first span ends exactly at 2.75s.
    const at = (gap: number): TimedWord[] => [
      ...stretch(phrase, 0, 0.5, 0.25),
      ...stretch(phrase, 2.75 + gap, 0.5, 0.25),
    ];
    expect(
      repeats(detectPaceAndRepeats(at(REPEAT_MAX_GAP_SECONDS))),
    ).toHaveLength(1);
    expect(
      repeats(detectPaceAndRepeats(at(REPEAT_MAX_GAP_SECONDS + 0.25))),
    ).toHaveLength(0);
  });

  it("does not flag a repetition whose second occurrence is deleted", () => {
    const words = [
      ...stretch(["the", "trick", "is", "not"], 0, 0.5, 0.25),
      ...stretch(["f1", "f2", "f3", "f4"], 3.5, 0.5, 0.25),
      ...stretch(["the", "trick", "is", "not"], 6.5, 0.5, 0.25).map(
        (word) => ({ ...word, deleted: true }),
      ),
    ];
    expect(repeats(detectPaceAndRepeats(words))).toHaveLength(0);
  });

  it("flags each nearby pair when a phrase occurs three times", () => {
    const words = [
      ...stretch(["alpha", "beta", "gamma"], 0, 0.5, 0.25),
      ...stretch(["f1", "f2"], 2.0, 0.5, 0.25),
      ...stretch(["alpha", "beta", "gamma"], 3.5, 0.5, 0.25),
      ...stretch(["f3", "f4"], 5.5, 0.5, 0.25),
      ...stretch(["alpha", "beta", "gamma"], 7.0, 0.5, 0.25),
    ];
    const found = repeats(detectPaceAndRepeats(words));
    expect(found.length).toBeGreaterThanOrEqual(1);
    for (const finding of found) {
      expect(finding.spans).toHaveLength(2);
      expect(finding.evidence.phrase).toBe("alpha beta gamma");
    }
  });
});

describe("pace", () => {
  it("reports a uniform pace as ok with no findings", () => {
    const result = detectPaceAndRepeats(
      stretch(range(40).map((i) => `w${i}`), 0, 0.35, 0.08),
    );
    expect(result.status).toBe("ok");
    expect(result.unavailable).toEqual([]);
    expect(result.findings).toEqual([]);
  });

  it("flags a sustained fast segment against the transcript's own baseline", () => {
    const normal = stretch(range(40).map((i) => `n${i}`), 0, 0.35, 0.08);
    const fastStart = 40 * 0.43;
    const fast = stretch(
      range(20).map((i) => `f${i}`),
      fastStart,
      0.15,
      0.05,
    );
    const words = [...normal, ...fast];
    const result = detectPaceAndRepeats(words);
    expect(result.status).toBe("ok");
    expect(repeats(result)).toHaveLength(0);
    const found = paceFindings(result);
    expect(found).toHaveLength(1);
    const finding = found[0]!;
    expect(finding.evidence.direction).toBe("fast");
    expect(finding.evidence.wordsPerMinute!).toBeGreaterThan(
      FAST_RATIO * finding.evidence.baselineWordsPerMinute!,
    );
    expect(finding.interval.endSeconds).toBe(words[words.length - 1]!.end);
    expect(finding.interval.startSeconds).toBeGreaterThan(fastStart - 5);
    expect(finding.interval.startSeconds).toBeLessThan(fastStart + 2);
  });

  it("flags a sustained slow segment against the transcript's own baseline", () => {
    const normal = stretch(range(40).map((i) => `n${i}`), 0, 0.35, 0.08);
    const slowStart = 40 * 0.43;
    const slow = stretch(
      range(20).map((i) => `s${i}`),
      slowStart,
      0.7,
      0.15,
    );
    const words = [...normal, ...slow];
    const result = detectPaceAndRepeats(words);
    expect(result.status).toBe("ok");
    const found = paceFindings(result);
    expect(found).toHaveLength(1);
    const finding = found[0]!;
    expect(finding.evidence.direction).toBe("slow");
    expect(finding.evidence.wordsPerMinute!).toBeLessThan(
      SLOW_RATIO * finding.evidence.baselineWordsPerMinute!,
    );
    expect(finding.interval.endSeconds).toBe(words[words.length - 1]!.end);
    expect(finding.interval.startSeconds).toBeGreaterThan(slowStart - 5);
    expect(finding.interval.startSeconds).toBeLessThan(slowStart + 2);
  });

  it("does not read long pauses as slow speech", () => {
    const first = stretch(range(30).map((i) => `a${i}`), 0, 0.35, 0.08);
    const second = stretch(
      range(30).map((i) => `b${i}`),
      first[first.length - 1]!.end! + 10,
      0.35,
      0.08,
    );
    const result = detectPaceAndRepeats([...first, ...second]);
    expect(result.status).toBe("ok");
    expect(result.findings).toEqual([]);
  });

  it("does not flag a brief burst that no window sustains", () => {
    const before = stretch(range(30).map((i) => `a${i}`), 0, 0.35, 0.08);
    const burstAt = before[before.length - 1]!.end! + 0.2;
    const burst = stretch(["x1", "x2", "x3"], burstAt, 0.1, 0.02);
    const after = stretch(
      range(30).map((i) => `b${i}`),
      burstAt + 3 * 0.12 + 0.2,
      0.35,
      0.08,
    );
    const result = detectPaceAndRepeats([...before, ...burst, ...after]);
    expect(result.status).toBe("ok");
    expect(result.findings).toEqual([]);
  });

  it("reports pace and repeated-phrase findings together, sorted by interval start", () => {
    const words = chain([
      { texts: range(10).map((i) => `a${i}`), dur: 0.35, gap: 0.08 },
      { texts: ["alpha", "beta", "gamma"], dur: 0.35, gap: 0.08 },
      { texts: range(7).map((i) => `c${i}`), dur: 0.35, gap: 0.08 },
      { texts: ["alpha", "beta", "gamma"], dur: 0.35, gap: 0.08 },
      { texts: range(17).map((i) => `d${i}`), dur: 0.35, gap: 0.08 },
      { texts: range(20).map((i) => `f${i}`), dur: 0.15, gap: 0.05 },
    ]);
    const result = detectPaceAndRepeats(words);
    expect(result.status).toBe("ok");
    expect(result.findings.map((f) => f.category)).toEqual([
      "repeated-phrase",
      "pace",
    ]);
    expect(repeats(result)).toHaveLength(1);
    expect(paceFindings(result)).toHaveLength(1);
    expect(paceFindings(result)[0]!.evidence.direction).toBe("fast");
  });
});
