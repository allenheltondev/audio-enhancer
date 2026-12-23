import { describe, expect, it } from "vitest";
import type { CaptionWord, Replacement, SyncedWord } from "./captionSync";
import { syncReplacementCaptions } from "./captionSync";

// Mocked timestamps: five words, half a second each, back to back.
const words: CaptionWord[] = [
  { text: "a", start: 0, end: 0.5 },
  { text: "b", start: 0.5, end: 1 },
  { text: "c", start: 1, end: 1.5 },
  { text: "d", start: 1.5, end: 2 },
  { text: "e", start: 2, end: 2.5 },
];

const shape = (ws: readonly SyncedWord[]) => ws.map((w) => [w.text, w.start, w.end] as [string, number, number]);
const asOriginals = (ws: readonly CaptionWord[]) => ws.map((w) => ({ ...w, source: "original" as const }));

const rep = (
  id: string,
  original: [number, number],
  trim: [number, number],
  takeWords: [string, number, number][],
  status: Replacement["status"] = "ready",
): Replacement => ({
  id,
  original: { start: original[0], end: original[1] },
  trim: { start: trim[0], end: trim[1] },
  takeWords: takeWords.map(([text, start, end]) => ({ text, start, end })),
  status,
});

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
    Object.freeze(value);
  }
  return value;
}

describe("ready replacements", () => {
  it("replaces the words inside the interval with the take words", () => {
    const result = syncReplacementCaptions(words, [rep("r1", [0.5, 1], [0, 0.5], [["B", 0, 0.5]])]);
    expect(result.status).toBe("ready");
    expect(result.captionsReady).toBe(true);
    expect(result.problems).toEqual([]);
    expect(shape(result.words)).toEqual([
      ["a", 0, 0.5],
      ["B", 0.5, 1],
      ["c", 1, 1.5],
      ["d", 1.5, 2],
      ["e", 2, 2.5],
    ]);
    expect(result.words[1]).toMatchObject({ source: "replacement", replacementId: "r1" });
    expect(result.words[0]!.source).toBe("original");
    expect(result.words[0]!.replacementId).toBeUndefined();
    expect(result.words[2]!.source).toBe("original");
  });

  it("shifts subsequent words by the trim-length minus original-length delta", () => {
    // A 1 s take replaces a 0.5 s passage: everything after shifts by +0.5.
    const longer = syncReplacementCaptions(words, [rep("r1", [0.5, 1], [0, 1], [["B", 0, 0.5], ["B2", 0.5, 1]])]);
    expect(shape(longer.words)).toEqual([
      ["a", 0, 0.5],
      ["B", 0.5, 1],
      ["B2", 1, 1.5],
      ["c", 1.5, 2],
      ["d", 2, 2.5],
      ["e", 2.5, 3],
    ]);
    // A 0.5 s take replaces a 1 s passage: everything after shifts by -0.5.
    const shorter = syncReplacementCaptions(words, [rep("r1", [0.5, 1.5], [0, 0.5], [["B", 0, 0.5]])]);
    expect(shape(shorter.words)).toEqual([
      ["a", 0, 0.5],
      ["B", 0.5, 1],
      ["d", 1, 1.5],
      ["e", 1.5, 2],
    ]);
  });

  it("clips take words to the trim and drops the ones outside it", () => {
    const result = syncReplacementCaptions(
      words,
      [rep("r1", [0.5, 1.5], [0.25, 0.75], [["x", 0, 0.5], ["y", 0.5, 1], ["z", 1.25, 1.5]])],
    );
    // x is clipped to [0.25, 0.5], y to [0.5, 0.75]; z lies outside the trim and is dropped.
    // The trim is 0.5 s replacing a 1 s passage, so the rest shifts by -0.5.
    expect(shape(result.words)).toEqual([
      ["a", 0, 0.5],
      ["x", 0.5, 0.75],
      ["y", 0.75, 1],
      ["d", 1, 1.5],
      ["e", 1.5, 2],
    ]);
    expect(result.words.every((w) => w.text !== "b" && w.text !== "c" && w.text !== "z")).toBe(true);
  });

  it("keeps boundary-straddling original words, clipped to outside the interval", () => {
    const long: CaptionWord[] = [
      { text: "a", start: 0, end: 1 },
      { text: "b", start: 1, end: 2 },
      { text: "c", start: 2, end: 3 },
    ];
    // The interval [1.5, 2.5] cuts through b and c; a 2 s take replaces the 1 s passage (+1).
    const result = syncReplacementCaptions(long, [rep("r1", [1.5, 2.5], [0, 2], [["T", 0, 2]])]);
    expect(shape(result.words)).toEqual([
      ["a", 0, 1],
      ["b", 1, 1.5], // straddles the start: kept up to the interval
      ["T", 1.5, 3.5], // the take, placed at the interval start
      ["c", 3.5, 4], // straddles the end: kept from the interval end, shifted by +1
    ]);
    expect(result.words[1]!.source).toBe("original");
    expect(result.words[3]!.source).toBe("original");
  });

  it("splits an original word that contains the whole interval", () => {
    const one: CaptionWord[] = [{ text: "a", start: 0, end: 3 }];
    const result = syncReplacementCaptions(one, [rep("r1", [1, 2], [0, 0.5], [["T", 0, 0.5]])]);
    expect(shape(result.words)).toEqual([
      ["a", 0, 1],
      ["T", 1, 1.5],
      ["a", 1.5, 2.5], // the part after the interval, shifted by -0.5
    ]);
  });

  it("deletes the passage when a ready take contributes no words", () => {
    // An empty take with an empty trim.
    const empty = syncReplacementCaptions(words, [rep("r1", [0.5, 1], [0, 0], [])]);
    expect(shape(empty.words)).toEqual([
      ["a", 0, 0.5],
      ["c", 0.5, 1],
      ["d", 1, 1.5],
      ["e", 1.5, 2],
    ]);
    // A take whose words all lie outside the trim contributes nothing either.
    const trimmedAway = syncReplacementCaptions(words, [rep("r1", [0.5, 1], [0, 0.5], [["x", 1, 2]])]);
    expect(shape(trimmedAway.words)).toEqual(shape(empty.words));
  });

  it("composes two different-length replacements", () => {
    const long: CaptionWord[] = [
      { text: "a", start: 0, end: 1 },
      { text: "b", start: 1, end: 2 },
      { text: "c", start: 2, end: 3 },
      { text: "d", start: 3, end: 4 },
      { text: "e", start: 4, end: 5 },
    ];
    const r1 = rep("r1", [1, 2], [0, 2], [["B1", 0, 1], ["B2", 1, 2]]); // 2 s for 1 s: +1
    const r2 = rep("r2", [3, 4], [0, 0.5], [["D", 0, 0.5]]); // 0.5 s for 1 s: -0.5
    const result = syncReplacementCaptions(long, [r1, r2]);
    expect(result.status).toBe("ready");
    expect(shape(result.words)).toEqual([
      ["a", 0, 1],
      ["B1", 1, 2],
      ["B2", 2, 3],
      ["c", 3, 4], // shifted by r1's +1 only
      ["D", 4, 4.5], // r2's take, placed at 3 + r1's delta
      ["e", 4.5, 5.5], // shifted by +1 - 0.5
    ]);
    expect(result.words[1]).toMatchObject({ source: "replacement", replacementId: "r1" });
    expect(result.words[2]).toMatchObject({ source: "replacement", replacementId: "r1" });
    expect(result.words[4]).toMatchObject({ source: "replacement", replacementId: "r2" });
    expect(result.originalWords).toEqual(long);
    // The order the replacements are given in does not matter.
    expect(shape(syncReplacementCaptions(long, [r2, r1]).words)).toEqual(shape(result.words));
  });

  it("leaves words alone when an interval covers none of them", () => {
    const result = syncReplacementCaptions(words, [rep("r1", [10, 11], [0, 1], [["T", 0, 1]])]);
    expect(shape(result.words)).toEqual([
      ["a", 0, 0.5],
      ["b", 0.5, 1],
      ["c", 1, 1.5],
      ["d", 1.5, 2],
      ["e", 2, 2.5],
      ["T", 10, 11],
    ]);
  });
});

describe("inserts (added pauses)", () => {
  it("shifts the words at or after the insert by its duration", () => {
    const result = syncReplacementCaptions(words, [], { inserts: [{ at: 1, duration: 0.5 }] });
    expect(result.status).toBe("ready");
    expect(shape(result.words)).toEqual([
      ["a", 0, 0.5],
      ["b", 0.5, 1],
      ["c", 1.5, 2],
      ["d", 2, 2.5],
      ["e", 2.5, 3],
    ]);
  });

  it("composes several inserts", () => {
    const result = syncReplacementCaptions(words, [], {
      inserts: [
        { at: 0.5, duration: 0.5 },
        { at: 2, duration: 0.25 },
      ],
    });
    expect(shape(result.words)).toEqual([
      ["a", 0, 0.5],
      ["b", 1, 1.5],
      ["c", 1.5, 2],
      ["d", 2, 2.5],
      ["e", 2.75, 3.25],
    ]);
  });

  it("composes with replacements: a pause after a replaced passage", () => {
    const long: CaptionWord[] = [
      { text: "a", start: 0, end: 1 },
      { text: "b", start: 1, end: 2 },
      { text: "c", start: 2, end: 3 },
    ];
    const r = rep("r1", [1, 2], [0, 1], [["T", 0, 1]]);
    const result = syncReplacementCaptions(long, [r], { inserts: [{ at: 2, duration: 0.5 }] });
    expect(shape(result.words)).toEqual([
      ["a", 0, 1],
      ["T", 1, 2],
      ["c", 2.5, 3.5],
    ]);
  });

  it("composes with replacements: a pause before one shifts the take words too", () => {
    const long: CaptionWord[] = [
      { text: "a", start: 0, end: 1 },
      { text: "b", start: 1, end: 2 },
      { text: "c", start: 2, end: 3 },
    ];
    const r = rep("r1", [1, 2], [0, 1], [["T", 0, 1]]);
    const result = syncReplacementCaptions(long, [r], { inserts: [{ at: 0.5, duration: 0.5 }] });
    expect(shape(result.words)).toEqual([
      ["a", 0, 1], // starts before the pause, so it does not move
      ["T", 1.5, 2.5],
      ["c", 2.5, 3.5],
    ]);
  });
});

describe("refusals: never partial or stale captions", () => {
  const ready = rep("r1", [0.5, 1], [0, 0.5], [["B", 0, 0.5]]);

  it("shows pending while a transcription is still running", () => {
    const result = syncReplacementCaptions(words, [{ ...ready, status: "pending", takeWords: [] }]);
    expect(result.status).toBe("pending");
    expect(result.captionsReady).toBe(false);
    expect(result.words).toEqual(asOriginals(words));
    expect(result.originalWords).toEqual(words);
    expect(result.problems[0]).toMatchObject({ kind: "pending", replacementId: "r1" });
  });

  it("never shows partial captions when only some replacements are ready", () => {
    const other = rep("r2", [1.5, 2], [0, 0.5], [["D", 0, 0.5]]);
    const result = syncReplacementCaptions(words, [other, { ...ready, status: "pending", takeWords: [] }]);
    expect(result.status).toBe("pending");
    expect(result.captionsReady).toBe(false);
    expect(result.words).toEqual(asOriginals(words));
  });

  it("reports a failed transcription with a retry message", () => {
    const result = syncReplacementCaptions(words, [{ ...ready, status: "failed" }]);
    expect(result.status).toBe("failed");
    expect(result.captionsReady).toBe(false);
    expect(result.problems[0]!.kind).toBe("failed");
    expect(result.problems[0]!.message).toMatch(/retry/i);
    expect(result.words).toEqual(asOriginals(words));
  });

  it("refuses a replacement transcribed against another transcript revision as stale", () => {
    const result = syncReplacementCaptions(words, [{ ...ready, revision: 1 }], { currentRevision: 2 });
    expect(result.status).toBe("stale");
    expect(result.captionsReady).toBe(false);
    expect(result.problems[0]!.kind).toBe("stale");
    expect(result.words).toEqual(asOriginals(words));
  });

  it("does not call a replacement stale when the revisions match or either is unknown", () => {
    expect(syncReplacementCaptions(words, [{ ...ready, revision: 2 }], { currentRevision: 2 }).status).toBe("ready");
    expect(syncReplacementCaptions(words, [{ ...ready, revision: 1 }]).status).toBe("ready");
    expect(syncReplacementCaptions(words, [ready], { currentRevision: 2 }).status).toBe("ready");
  });

  it("refuses overlapping replacements", () => {
    const a = rep("r1", [0.5, 1.5], [0, 0.5], [["X", 0, 0.5]]);
    const b = rep("r2", [1, 2], [0, 0.5], [["Y", 0, 0.5]]);
    const result = syncReplacementCaptions(words, [a, b]);
    expect(result.status).toBe("failed");
    expect(result.captionsReady).toBe(false);
    expect(result.problems[0]!.kind).toBe("overlap");
    expect(result.words).toEqual(asOriginals(words));
  });

  it("allows replacements that only touch", () => {
    const a = rep("r1", [0.5, 1], [0, 0.5], [["X", 0, 0.5]]);
    const b = rep("r2", [1, 1.5], [0, 0.5], [["Y", 0, 0.5]]);
    const result = syncReplacementCaptions(words, [a, b]);
    expect(result.status).toBe("ready");
    expect(shape(result.words)).toEqual([
      ["a", 0, 0.5],
      ["X", 0.5, 1],
      ["Y", 1, 1.5],
      ["d", 1.5, 2],
      ["e", 2, 2.5],
    ]);
  });

  it("refuses invalid intervals", () => {
    const cases: Replacement[] = [
      rep("r1", [1, 0.5], [0, 0.5], [["X", 0, 0.5]]), // end before start
      rep("r1", [0.5, 0.5], [0, 0.5], []), // empty interval
      rep("r1", [-1, 0.5], [0, 0.5], []), // negative start
      rep("r1", [0.5, 1], [1, 0.5], [["X", 0, 0.5]]), // invalid trim
    ];
    for (const replacement of cases) {
      const result = syncReplacementCaptions(words, [replacement]);
      expect(result.status).toBe("failed");
      expect(result.captionsReady).toBe(false);
      expect(result.problems[0]!.kind).toBe("invalid-interval");
      expect(result.words).toEqual(asOriginals(words));
    }
  });

  it("leaves the words unchanged in a refusal, even with inserts", () => {
    const result = syncReplacementCaptions(words, [{ ...ready, status: "pending", takeWords: [] }], {
      inserts: [{ at: 0, duration: 1 }],
    });
    expect(result.words).toEqual(asOriginals(words));
  });

  it("synchronizes the captions when a late transcription arrives", () => {
    // Still transcribing: the originals stay up.
    expect(syncReplacementCaptions(words, [{ ...ready, status: "pending", takeWords: [] }]).status).toBe("pending");
    // The response arrives: the same call now synchronizes the captions.
    const arrived = syncReplacementCaptions(words, [ready]);
    expect(arrived.status).toBe("ready");
    expect(arrived.captionsReady).toBe(true);
    expect(shape(arrived.words)).toEqual([
      ["a", 0, 0.5],
      ["B", 0.5, 1],
      ["c", 1, 1.5],
      ["d", 1.5, 2],
      ["e", 2, 2.5],
    ]);
    // A transcript revision bump in the meantime makes the late response stale.
    const revised = syncReplacementCaptions(words, [{ ...ready, revision: 1 }], { currentRevision: 2 });
    expect(revised.status).toBe("stale");
    expect(revised.captionsReady).toBe(false);
  });
});

describe("originals and input", () => {
  it("returns the words unchanged when there is nothing to apply", () => {
    const result = syncReplacementCaptions(words, []);
    expect(result.status).toBe("ready");
    expect(result.captionsReady).toBe(true);
    expect(result.problems).toEqual([]);
    expect(result.words).toEqual(asOriginals(words));
    expect(result.originalWords).toEqual(words);
  });

  it("preserves the untouched originals for revert", () => {
    const result = syncReplacementCaptions(words, [rep("r1", [0.5, 1.5], [0, 1], [["B", 0, 1]])]);
    expect(result.originalWords).toEqual(words);
    expect(result.words.map((w) => w.text)).toEqual(["a", "B", "d", "e"]);
  });

  it("keeps speaker labels on the original words", () => {
    const spoken: CaptionWord[] = [
      { text: "a", start: 0, end: 0.5, speaker: "s1" },
      { text: "b", start: 0.5, end: 1, speaker: "s2" },
    ];
    const result = syncReplacementCaptions(spoken, []);
    expect(result.words[0]!.speaker).toBe("s1");
    expect(result.words[1]!.speaker).toBe("s2");
    expect(result.originalWords[1]!.speaker).toBe("s2");
  });

  it("does not mutate its input", () => {
    const frozenWords = deepFreeze(words.map((w) => ({ ...w })));
    const replacement = deepFreeze(rep("r1", [0.5, 1], [0, 1], [["B", 0, 0.5], ["B2", 0.5, 1]]));
    const inserts = deepFreeze([{ at: 1, duration: 0.5 }]);
    const before = JSON.stringify({ frozenWords, replacement, inserts });
    const result = syncReplacementCaptions(frozenWords, [replacement], { inserts });
    expect(JSON.stringify({ frozenWords, replacement, inserts })).toBe(before);
    expect(result.status).toBe("ready");
  });
});
