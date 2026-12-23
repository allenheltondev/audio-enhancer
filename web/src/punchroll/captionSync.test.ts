// Caption sync for punch-and-roll replacement takes: splicing take words into the timeline,
// shifting what follows, and refusing pending, failed, stale or overlapping replacements.
import { describe, expect, it } from "vitest";
import type { Word } from "../api/types";
import { syncReplacementCaptions, type CaptionWord, type Replacement } from "./captionSync";

const w = (text: string, start: number, end: number, speaker?: string): Word =>
  speaker === undefined ? { text, start, end } : { text, start, end, speaker };
const orig = (text: string, start: number, end: number, speaker?: string): CaptionWord =>
  speaker === undefined
    ? { text, start, end, source: "original" }
    : { text, start, end, speaker, source: "original" };
const repl = (text: string, start: number, end: number, replacementId: string): CaptionWord => ({
  text, start, end, source: "replacement", replacementId,
});

// The quick brown fox jumps over the lazy dog. Gaps of 0.25 s between the words.
const words = [
  w("The", 0, 0.5), w("quick", 0.75, 1.25), w("brown", 1.5, 2), w("fox", 2.25, 2.75),
  w("jumps", 3, 3.5), w("over", 3.75, 4.25), w("the", 4.5, 5), w("lazy", 5.25, 5.75), w("dog.", 6, 6.5),
];

/** A ready replacement of "brown fox" ([1.5, 2.75]) by a take whose trimmed words run 1.5 s. */
const replacement = (over: Partial<Replacement> = {}): Replacement => ({
  id: "r1",
  original: { start: 1.5, end: 2.75 },
  trim: { start: 0, end: 1.5 },
  takeWords: [
    { text: "red", start: 0, end: 0.5 },
    { text: "fox", start: 0.75, end: 1.5 },
  ],
  status: "ready",
  ...over,
});

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
    Object.freeze(value);
  }
  return value;
}

describe("syncReplacementCaptions", () => {
  it("replaces the passage's words with the take's and shifts the rest by the delta", () => {
    // Trim 1.5 s into a 1.25 s passage: everything after moves 0.25 s later.
    const result = syncReplacementCaptions(words, [replacement()]);
    expect(result.status).toBe("ready");
    expect(result.captionsReady).toBe(true);
    expect(result.problems).toEqual([]);
    expect(result.words).toEqual([
      orig("The", 0, 0.5), orig("quick", 0.75, 1.25),
      repl("red", 1.5, 2, "r1"), repl("fox", 2.25, 3, "r1"),
      orig("jumps", 3.25, 3.75), orig("over", 4, 4.5), orig("the", 4.75, 5.25),
      orig("lazy", 5.5, 6), orig("dog.", 6.25, 6.75),
    ]);
    // The untouched originals are preserved for a revert.
    expect(result.originalWords).toEqual(words);
  });

  it("clips the take's words to the trim and drops the ones outside it", () => {
    const result = syncReplacementCaptions(words, [replacement({
      trim: { start: 0.25, end: 1.25 },
      takeWords: [
        { text: "a", start: 0, end: 0.5 },   // straddles the trim's start: kept from 0.25
        { text: "b", start: 0.5, end: 1 },   // wholly inside
        { text: "c", start: 1, end: 1.5 },   // straddles the trim's end: kept to 1.25
        { text: "d", start: 2, end: 2.5 },   // outside: dropped
      ],
    })]);
    // Trim 1.0 s into a 1.25 s passage: everything after moves 0.25 s earlier.
    expect(result.words).toEqual([
      orig("The", 0, 0.5), orig("quick", 0.75, 1.25),
      repl("a", 1.5, 1.75, "r1"), repl("b", 1.75, 2.25, "r1"), repl("c", 2.25, 2.5, "r1"),
      orig("jumps", 2.75, 3.25), orig("over", 3.5, 4), orig("the", 4.25, 4.75),
      orig("lazy", 5, 5.5), orig("dog.", 5.75, 6.25),
    ]);
  });

  it("keeps boundary-straddling original words clipped to outside the passage", () => {
    const result = syncReplacementCaptions(
      [w("leadin", 0.5, 1.25), w("mid", 1.5, 1.75), w("leadout", 2, 2.75)],
      [replacement({
        original: { start: 1, end: 2.5 },
        trim: { start: 0, end: 1 },
        takeWords: [{ text: "x", start: 0, end: 1 }],
      })],
    );
    expect(result.words).toEqual([
      orig("leadin", 0.5, 1),
      repl("x", 1, 2, "r1"),
      orig("leadout", 2, 2.25),
    ]);
  });

  it("keeps the longer outside piece of a word spanning the whole passage", () => {
    const result = syncReplacementCaptions([w("whole", 0, 4)], [replacement({
      original: { start: 1, end: 2 },
      trim: { start: 0, end: 0.5 },
      takeWords: [],
    })]);
    expect(result.words).toEqual([orig("whole", 1.5, 3.5)]);
  });

  it("composes two replacements of different lengths", () => {
    const result = syncReplacementCaptions(
      [w("a", 0, 0.5), w("b", 1, 1.5), w("c", 2, 2.5), w("d", 3, 3.5), w("e", 4, 4.5), w("f", 5, 5.5)],
      [
        replacement({
          original: { start: 1, end: 1.5 },
          trim: { start: 0, end: 1.5 },
          takeWords: [{ text: "x", start: 0, end: 1.5 }],
        }),
        replacement({
          id: "r2",
          original: { start: 4, end: 4.5 },
          trim: { start: 0, end: 0.25 },
          takeWords: [{ text: "y", start: 0, end: 0.25 }],
        }),
      ],
    );
    // +1 s from the first replacement, then -0.25 s from the second.
    expect(result.words).toEqual([
      orig("a", 0, 0.5),
      repl("x", 1, 2.5, "r1"),
      orig("c", 3, 3.5), orig("d", 4, 4.5),
      repl("y", 5, 5.25, "r2"),
      orig("f", 5.75, 6.25),
    ]);
  });

  describe("inserted pauses", () => {
    const pauseWords = [w("a", 0, 0.5), w("b", 1, 1.5), w("c", 2, 2.5)];
    const inserts = [{ at: 1, duration: 0.5 }, { at: 2, duration: 0.25 }];

    it("shift the words at or after their point", () => {
      const result = syncReplacementCaptions(pauseWords, [], { inserts });
      expect(result.words).toEqual([orig("a", 0, 0.5), orig("b", 1.5, 2), orig("c", 2.75, 3.25)]);
    });

    it("add to a replacement's delta", () => {
      const result = syncReplacementCaptions(pauseWords, [replacement({
        original: { start: 1, end: 1.5 },
        trim: { start: 0, end: 1 },
        takeWords: [{ text: "x", start: 0, end: 1 }],
      })], { inserts });
      expect(result.words).toEqual([
        orig("a", 0, 0.5),
        repl("x", 1.5, 2.5, "r1"),
        orig("c", 3.25, 3.75),
      ]);
    });
  });

  describe("refusals", () => {
    it("a pending transcription keeps the original words", () => {
      const result = syncReplacementCaptions(words, [replacement({ status: "pending" })]);
      expect(result.status).toBe("pending");
      expect(result.captionsReady).toBe(false);
      expect(result.problems.map((p) => p.kind)).toEqual(["pending"]);
      expect(result.words).toEqual(words);
      expect(result.originalWords).toEqual(words);
    });

    it("shows the originals while a take transcribes, then syncs when it arrives", () => {
      const pending = syncReplacementCaptions(words, [replacement({ status: "pending" })]);
      expect(pending.words).toEqual(words);
      const arrived = syncReplacementCaptions(words, [replacement({ status: "ready" })]);
      expect(arrived.status).toBe("ready");
      expect(arrived.captionsReady).toBe(true);
      expect(arrived.words.map((word) => word.text)).toEqual(
        ["The", "quick", "red", "fox", "jumps", "over", "the", "lazy", "dog."],
      );
    });

    it("a failed transcription refuses the sync and says to retry", () => {
      const result = syncReplacementCaptions(words, [replacement({ status: "failed" })]);
      expect(result.status).toBe("failed");
      expect(result.captionsReady).toBe(false);
      expect(result.problems[0]!.kind).toBe("failed");
      expect(result.problems[0]!.message).toMatch(/retry/i);
      expect(result.words).toEqual(words);
    });

    it("a replacement from another transcript revision is stale", () => {
      const stale = syncReplacementCaptions(words, [replacement({ revision: 2 })], { currentRevision: 3 });
      expect(stale.status).toBe("stale");
      expect(stale.captionsReady).toBe(false);
      expect(stale.problems[0]!.kind).toBe("stale");
      expect(stale.words).toEqual(words);
    });

    it("is not stale when the revisions match or only one side gives one", () => {
      expect(syncReplacementCaptions(words, [replacement({ revision: 3 })], { currentRevision: 3 }).status).toBe("ready");
      expect(syncReplacementCaptions(words, [replacement({ revision: 2 })]).status).toBe("ready");
      expect(syncReplacementCaptions(words, [replacement()], { currentRevision: 3 }).status).toBe("ready");
    });

    it("overlapping passages refuse the sync, touching ones do not", () => {
      const overlapping = syncReplacementCaptions(words, [
        replacement(),
        replacement({ id: "r2", original: { start: 2, end: 3 } }),
      ]);
      expect(overlapping.status).toBe("failed");
      expect(overlapping.captionsReady).toBe(false);
      expect(overlapping.problems[0]!.kind).toBe("overlap");
      expect(overlapping.words).toEqual(words);

      const touching = syncReplacementCaptions(words, [
        replacement(),
        replacement({ id: "r2", original: { start: 2.75, end: 3.5 } }),
      ]);
      expect(touching.status).toBe("ready");
      expect(touching.problems).toEqual([]);
    });

    it("invalid intervals refuse the sync", () => {
      const badReplacements = [
        replacement({ original: { start: 2.75, end: 1.5 } }),  // end before start
        replacement({ original: { start: 1.5, end: 1.5 } }),   // empty passage
        replacement({ original: { start: Number.NaN, end: 2 } }),
        replacement({ trim: { start: 1.5, end: 0 } }),         // trim end before start
      ];
      for (const bad of badReplacements) {
        const result = syncReplacementCaptions(words, [bad]);
        expect(result.status).toBe("failed");
        expect(result.captionsReady).toBe(false);
        expect(result.problems[0]!.kind).toBe("invalid-interval");
        expect(result.words).toEqual(words);
      }
    });

    it("reports invalid intervals before pending ones, and pending before failed", () => {
      const invalidFirst = syncReplacementCaptions(words, [
        replacement({ original: { start: 2, end: 1 } }),
        replacement({ id: "r2", status: "pending", original: { start: 4, end: 4.5 } }),
      ]);
      expect(invalidFirst.status).toBe("failed");
      expect(invalidFirst.problems.map((p) => p.kind)).toEqual(["invalid-interval", "pending"]);

      const pendingFirst = syncReplacementCaptions(words, [
        replacement({ status: "pending" }),
        replacement({ id: "r2", status: "failed", original: { start: 4, end: 4.5 } }),
      ]);
      expect(pendingFirst.status).toBe("pending");
      expect(pendingFirst.problems.map((p) => p.kind)).toEqual(["pending", "failed"]);
    });
  });

  describe("empty takes", () => {
    const passageWords = [w("a", 0, 0.5), w("b", 1, 1.5), w("c", 2, 2.5), w("d", 3, 3.5)];

    it("a ready take trimmed to nothing deletes the passage", () => {
      const result = syncReplacementCaptions(passageWords, [replacement({
        original: { start: 1, end: 2.5 },
        trim: { start: 0, end: 0 },
        takeWords: [],
      })]);
      expect(result.status).toBe("ready");
      expect(result.words).toEqual([orig("a", 0, 0.5), orig("d", 1.5, 2)]);
    });

    it("a ready take with no words still shifts by its trim's delta", () => {
      const result = syncReplacementCaptions(passageWords, [replacement({
        original: { start: 1, end: 2.5 },
        trim: { start: 0, end: 1 },
        takeWords: [],
      })]);
      expect(result.words).toEqual([orig("a", 0, 0.5), orig("d", 2.5, 3)]);
    });
  });

  it("keeps speaker labels on original words; take words have none", () => {
    const result = syncReplacementCaptions(
      [w("hi", 0, 0.5, "a"), w("there", 1, 1.5, "a"), w("bye", 2, 2.5, "b")],
      [replacement({
        original: { start: 1, end: 1.5 },
        trim: { start: 0, end: 0.5 },
        takeWords: [{ text: "hey", start: 0, end: 0.5 }],
      })],
    );
    expect(result.words).toEqual([
      { text: "hi", start: 0, end: 0.5, speaker: "a", source: "original" },
      { text: "hey", start: 1, end: 1.5, source: "replacement", replacementId: "r1" },
      { text: "bye", start: 2, end: 2.5, speaker: "b", source: "original" },
    ]);
  });

  it("does not mutate its inputs", () => {
    const frozenWords = deepFreeze(words.map((word) => ({ ...word })));
    const frozenReplacements = deepFreeze([replacement()]);
    const options = deepFreeze({ currentRevision: 1, inserts: [{ at: 3, duration: 0.5 }] });
    const before = JSON.stringify([frozenWords, frozenReplacements, options]);
    const result = syncReplacementCaptions(frozenWords, frozenReplacements, options);
    expect(result.status).toBe("ready");
    expect(JSON.stringify([frozenWords, frozenReplacements, options])).toBe(before);
  });

  it("handles empty input", () => {
    expect(syncReplacementCaptions([], [])).toEqual({
      status: "ready", captionsReady: true, words: [], originalWords: [], problems: [],
    });
  });
});
