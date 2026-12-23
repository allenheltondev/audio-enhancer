import { describe, expect, it } from "vitest";
import type { CaptionWord, Replacement, ReplacementStatus, SyncedWord, TakeWord } from "./captionSync";
import { syncReplacementCaptions } from "./captionSync";

const w = (text: string, start: number, end: number): CaptionWord => ({ text, start, end });
// 0:a 1:b 2:c 3:d 4:e, with gaps between them; all times are mocked source seconds
const words = [w("a", 0.5, 1.0), w("b", 1.2, 1.6), w("c", 1.7, 2.0), w("d", 3.0, 3.5), w("e", 3.6, 4.0)];

const replacement = (
  id: string,
  original: [number, number],
  trim: [number, number],
  takeWords: [string, number, number][],
  status: ReplacementStatus = "ready",
): Replacement => ({
  id,
  original: { start: original[0], end: original[1] },
  trim: { start: trim[0], end: trim[1] },
  takeWords: takeWords.map(([text, start, end]): TakeWord => ({ text, start, end })),
  status,
});

interface ExpectedWord {
  text: string;
  start: number;
  end: number;
  source?: "original" | "replacement";
  replacementId?: string;
  speaker?: string;
}

// Times go through float sums, so compare them with slack; text and flags exactly.
const expectWords = (actual: readonly SyncedWord[], expected: ExpectedWord[]) => {
  expect(actual.length).toBe(expected.length);
  actual.forEach((word, i) => {
    const e = expected[i]!;
    expect(word.text).toBe(e.text);
    expect(word.start).toBeCloseTo(e.start, 10);
    expect(word.end).toBeCloseTo(e.end, 10);
    expect(word.source).toBe(e.source);
    expect(word.replacementId).toBe(e.replacementId);
    expect(word.speaker).toBe(e.speaker);
  });
};

describe("syncReplacementCaptions ready sync", () => {
  it("returns the originals marked as original when there is nothing to apply", () => {
    const res = syncReplacementCaptions(words, []);
    expect(res.status).toBe("ready");
    expect(res.captionsReady).toBe(true);
    expect(res.problems).toEqual([]);
    expectWords(res.words, words.map((word) => ({ ...word, source: "original" as const })));
    expect(res.originalWords).toStrictEqual(words);
  });

  it("replaces a word wholly inside the interval and shifts the rest by the length delta", () => {
    // trim 0.8 replaces original 0.4, so everything after moves +0.4
    const r1 = replacement("r1", [1.2, 1.6], [0, 0.8], [["B", 0.2, 0.5]]);
    const res = syncReplacementCaptions(words, [r1]);
    expect(res.status).toBe("ready");
    expect(res.captionsReady).toBe(true);
    expectWords(res.words, [
      { text: "a", start: 0.5, end: 1.0, source: "original" },
      { text: "B", start: 1.4, end: 1.7, source: "replacement", replacementId: "r1" },
      { text: "c", start: 2.1, end: 2.4, source: "original" },
      { text: "d", start: 3.4, end: 3.9, source: "original" },
      { text: "e", start: 4.0, end: 4.4, source: "original" },
    ]);
  });

  it("maps the trim's start onto the interval start when the trim is offset into the take", () => {
    const r1 = replacement("r1", [1.2, 1.6], [0.2, 1.0], [
      ["B", 0.2, 0.5],
      ["B2", 0.6, 0.9],
    ]);
    const res = syncReplacementCaptions(words, [r1]);
    expectWords(res.words, [
      { text: "a", start: 0.5, end: 1.0, source: "original" },
      { text: "B", start: 1.2, end: 1.5, source: "replacement", replacementId: "r1" },
      { text: "B2", start: 1.6, end: 1.9, source: "replacement", replacementId: "r1" },
      { text: "c", start: 2.1, end: 2.4, source: "original" },
      { text: "d", start: 3.4, end: 3.9, source: "original" },
      { text: "e", start: 4.0, end: 4.4, source: "original" },
    ]);
  });

  it("clips take words to the trim and drops the ones outside it", () => {
    const r1 = replacement("r1", [1.2, 1.6], [0.2, 0.8], [
      ["v", 0.0, 0.1], // wholly before the trim
      ["x", 0.0, 0.3], // clipped at the trim start
      ["y", 0.3, 0.7], // wholly inside
      ["z", 0.7, 1.2], // clipped at the trim end
      ["w", 1.5, 1.8], // wholly after the trim
    ]);
    const res = syncReplacementCaptions(words, [r1]);
    expect(res.status).toBe("ready");
    // trim 0.6 replaces original 0.4, so the rest moves +0.2
    expectWords(res.words, [
      { text: "a", start: 0.5, end: 1.0, source: "original" },
      { text: "x", start: 1.2, end: 1.3, source: "replacement", replacementId: "r1" },
      { text: "y", start: 1.3, end: 1.7, source: "replacement", replacementId: "r1" },
      { text: "z", start: 1.7, end: 1.8, source: "replacement", replacementId: "r1" },
      { text: "c", start: 1.9, end: 2.2, source: "original" },
      { text: "d", start: 3.2, end: 3.7, source: "original" },
      { text: "e", start: 3.8, end: 4.2, source: "original" },
    ]);
  });

  it("keeps boundary-straddling words as the piece outside the interval", () => {
    // interval 0.8-1.8 cuts word a at 0.8 and word c at 1.8; trim 0.5 replaces 1.0, delta -0.5
    const r1 = replacement("r1", [0.8, 1.8], [0, 0.5], [["B", 0, 0.5]]);
    const res = syncReplacementCaptions(words, [r1]);
    expectWords(res.words, [
      { text: "a", start: 0.5, end: 0.8, source: "original" },
      { text: "B", start: 0.8, end: 1.3, source: "replacement", replacementId: "r1" },
      { text: "c", start: 1.3, end: 1.5, source: "original" },
      { text: "d", start: 2.5, end: 3.0, source: "original" },
      { text: "e", start: 3.1, end: 3.5, source: "original" },
    ]);
  });

  it("keeps a word that only touches the interval boundary whole", () => {
    // word a ends exactly where the interval starts
    const r1 = replacement("r1", [1.0, 1.6], [0, 0.4], [["B", 0, 0.4]]);
    const res = syncReplacementCaptions(words, [r1]);
    expectWords(res.words, [
      { text: "a", start: 0.5, end: 1.0, source: "original" },
      { text: "B", start: 1.0, end: 1.4, source: "replacement", replacementId: "r1" },
      { text: "c", start: 1.5, end: 1.8, source: "original" },
      { text: "d", start: 2.8, end: 3.3, source: "original" },
      { text: "e", start: 3.4, end: 3.8, source: "original" },
    ]);
  });

  it("deletes the passage when the ready take has no words", () => {
    const r1 = replacement("r1", [1.2, 2.0], [0, 0], []);
    const res = syncReplacementCaptions(words, [r1]);
    expect(res.status).toBe("ready");
    expectWords(res.words, [
      { text: "a", start: 0.5, end: 1.0, source: "original" },
      { text: "d", start: 2.2, end: 2.7, source: "original" },
      { text: "e", start: 2.8, end: 3.2, source: "original" },
    ]);
    // an empty take over a positive trim still removes the words and shifts by the delta
    const r2 = replacement("r2", [1.2, 2.0], [0, 0.5], []);
    const res2 = syncReplacementCaptions(words, [r2]);
    expectWords(res2.words, [
      { text: "a", start: 0.5, end: 1.0, source: "original" },
      { text: "d", start: 2.7, end: 3.2, source: "original" },
      { text: "e", start: 3.3, end: 3.7, source: "original" },
    ]);
  });

  it("composes two replacements of different lengths", () => {
    const r1 = replacement("r1", [1.2, 1.6], [0, 0.9], [["B", 0.1, 0.4]]); // delta +0.5
    const r2 = replacement("r2", [3.0, 3.5], [0, 0.2], [["D", 0, 0.2]]); // delta -0.3
    const res = syncReplacementCaptions(words, [r1, r2]);
    expect(res.status).toBe("ready");
    expectWords(res.words, [
      { text: "a", start: 0.5, end: 1.0, source: "original" },
      { text: "B", start: 1.3, end: 1.6, source: "replacement", replacementId: "r1" },
      { text: "c", start: 2.2, end: 2.5, source: "original" },
      { text: "D", start: 3.5, end: 3.7, source: "replacement", replacementId: "r2" },
      { text: "e", start: 3.8, end: 4.2, source: "original" },
    ]);
  });

  it("shifts words at or after an inserted pause, and only those", () => {
    const res = syncReplacementCaptions(words, [], { inserts: [{ at: 2.0, duration: 0.5 }] });
    expect(res.status).toBe("ready");
    expectWords(res.words, [
      { text: "a", start: 0.5, end: 1.0, source: "original" },
      { text: "b", start: 1.2, end: 1.6, source: "original" },
      { text: "c", start: 1.7, end: 2.0, source: "original" }, // ends at the pause, starts before it
      { text: "d", start: 3.5, end: 4.0, source: "original" },
      { text: "e", start: 4.1, end: 4.5, source: "original" },
    ]);
    // a pause exactly at a word's start moves that word
    const res2 = syncReplacementCaptions(words, [], { inserts: [{ at: 3.0, duration: 0.5 }] });
    expectWords(res2.words, [
      { text: "a", start: 0.5, end: 1.0, source: "original" },
      { text: "b", start: 1.2, end: 1.6, source: "original" },
      { text: "c", start: 1.7, end: 2.0, source: "original" },
      { text: "d", start: 3.5, end: 4.0, source: "original" },
      { text: "e", start: 4.1, end: 4.5, source: "original" },
    ]);
  });

  it("composes inserts with replacements", () => {
    const r1 = replacement("r1", [1.2, 1.6], [0, 0.9], [["B", 0.1, 0.4]]); // delta +0.5
    const res = syncReplacementCaptions(words, [r1], { inserts: [{ at: 2.5, duration: 0.25 }] });
    expectWords(res.words, [
      { text: "a", start: 0.5, end: 1.0, source: "original" },
      { text: "B", start: 1.3, end: 1.6, source: "replacement", replacementId: "r1" },
      { text: "c", start: 2.2, end: 2.5, source: "original" },
      { text: "d", start: 3.75, end: 4.25, source: "original" },
      { text: "e", start: 4.35, end: 4.75, source: "original" },
    ]);
  });

  it("keeps the speaker on original words and tags replacement words", () => {
    const spoken = [
      { text: "a", start: 0.5, end: 1.0, speaker: "alice" },
      { text: "b", start: 1.2, end: 1.6, speaker: "alice" },
      { text: "c", start: 1.7, end: 2.0, speaker: "bob" },
    ];
    const r1 = replacement("r1", [1.2, 1.6], [0, 0.4], [["B", 0, 0.4]]); // delta 0
    const res = syncReplacementCaptions(spoken, [r1]);
    expectWords(res.words, [
      { text: "a", start: 0.5, end: 1.0, source: "original", speaker: "alice" },
      { text: "B", start: 1.2, end: 1.6, source: "replacement", replacementId: "r1" },
      { text: "c", start: 1.7, end: 2.0, source: "original", speaker: "bob" },
    ]);
  });
});

describe("syncReplacementCaptions refusals", () => {
  it("refuses while any take is still transcribing, never showing partial captions", () => {
    const pending = replacement("r1", [1.2, 1.6], [0, 0.8], [], "pending");
    const ready = replacement("r2", [3.0, 3.5], [0, 0.2], [["D", 0, 0.2]]);
    const res = syncReplacementCaptions(words, [pending, ready]);
    expect(res.status).toBe("pending");
    expect(res.captionsReady).toBe(false);
    expect(res.problems[0]!.kind).toBe("pending");
    expect(res.words).toStrictEqual(words);
    expect(res.originalWords).toStrictEqual(words);
  });

  it("refuses a failed take with a problem that mentions retry", () => {
    const failed = replacement("r1", [1.2, 1.6], [0, 0.8], [], "failed");
    const res = syncReplacementCaptions(words, [failed]);
    expect(res.status).toBe("failed");
    expect(res.captionsReady).toBe(false);
    expect(res.problems[0]!.kind).toBe("failed");
    expect(res.problems[0]!.message).toMatch(/retry/i);
    expect(res.words).toStrictEqual(words);
  });

  it("prefers pending over failed when both are present", () => {
    const pending = replacement("r1", [1.2, 1.6], [0, 0.8], [], "pending");
    const failed = replacement("r2", [3.0, 3.5], [0, 0.2], [], "failed");
    const res = syncReplacementCaptions(words, [pending, failed]);
    expect(res.status).toBe("pending");
    expect(res.problems[0]!.kind).toBe("pending");
    expect(res.words).toStrictEqual(words);
  });

  it("marks a take transcribed at an older revision stale, and accepts a current one", () => {
    const old = { ...replacement("r1", [1.2, 1.6], [0, 0.8], [["B", 0, 0.4]]), revision: 1 };
    const stale = syncReplacementCaptions(words, [old], { currentRevision: 2 });
    expect(stale.status).toBe("stale");
    expect(stale.captionsReady).toBe(false);
    expect(stale.problems[0]!.kind).toBe("stale");
    expect(stale.words).toStrictEqual(words);

    const current = { ...replacement("r1", [1.2, 1.6], [0, 0.8], [["B", 0, 0.4]]), revision: 2 };
    expect(syncReplacementCaptions(words, [current], { currentRevision: 2 }).status).toBe("ready");
    // the comparison only applies when both sides give a revision
    expect(syncReplacementCaptions(words, [old]).status).toBe("ready");
    expect(syncReplacementCaptions(words, [replacement("r1", [1.2, 1.6], [0, 0.8], [["B", 0, 0.4]])], { currentRevision: 2 }).status).toBe("ready");
  });

  it("refuses overlapping intervals but allows adjacent ones", () => {
    const r1 = replacement("r1", [1.2, 1.6], [0, 0.4], [["B", 0, 0.4]]);
    const overlapping = replacement("r2", [1.5, 2.2], [0, 0.4], [["C", 0, 0.4]]);
    const res = syncReplacementCaptions(words, [r1, overlapping]);
    expect(res.status).toBe("failed");
    expect(res.captionsReady).toBe(false);
    expect(res.problems[0]!.kind).toBe("overlap");
    expect(res.words).toStrictEqual(words);

    const adjacent = replacement("r2", [1.6, 2.2], [0, 0.4], [["C", 0, 0.4]]);
    expect(syncReplacementCaptions(words, [r1, adjacent]).status).toBe("ready");
  });

  it("refuses invalid intervals", () => {
    const cases: Replacement[] = [
      replacement("r1", [2, 1], [0, 0.4], [["B", 0, 0.4]]), // end before start
      replacement("r1", [1.2, 1.6], [1, 0.5], [["B", 0, 0.4]]), // invalid trim
      replacement("r1", [Number.NaN, 1.6], [0, 0.4], [["B", 0, 0.4]]), // non-finite
      replacement("r1", [-1, 2], [0, 0.4], [["B", 0, 0.4]]), // negative
    ];
    for (const bad of cases) {
      const res = syncReplacementCaptions(words, [bad]);
      expect(res.status).toBe("failed");
      expect(res.captionsReady).toBe(false);
      expect(res.problems[0]!.kind).toBe("invalid-interval");
      expect(res.words).toStrictEqual(words);
    }
  });
});

describe("syncReplacementCaptions originals and immutability", () => {
  it("always preserves the untouched originals for revert", () => {
    const r1 = replacement("r1", [1.2, 1.6], [0, 0.9], [["B", 0.1, 0.4]]);
    const ready = syncReplacementCaptions(words, [r1], { inserts: [{ at: 2.5, duration: 0.25 }] });
    expect(ready.originalWords).toStrictEqual(words);
    const refused = syncReplacementCaptions(words, [{ ...r1, status: "pending" as const }]);
    expect(refused.originalWords).toStrictEqual(words);
  });

  it("does not mutate its inputs", () => {
    const r1 = replacement("r1", [1.2, 1.6], [0, 0.9], [["B", 0.1, 0.4]]);
    const r2 = replacement("r2", [3.0, 3.5], [0, 0.2], [["D", 0, 0.2]]);
    const options = { inserts: [{ at: 2.5, duration: 0.25 }], currentRevision: 3 };
    const input = [r1, r2];
    const snapshot = JSON.stringify({ words, replacements: input, options });
    syncReplacementCaptions(words, input, options);
    syncReplacementCaptions(words, [{ ...r1, status: "pending" as const }], options);
    expect(JSON.stringify({ words, replacements: input, options })).toBe(snapshot);
  });
});
