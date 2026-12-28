import { describe, expect, it } from "vitest";
import type { Word } from "../api/types";
import { cutAt, cutsDigest, cutsFromDeleted, deletedFromCuts, editedDuration, editsDigest, findFillers, nextPlayableTime, toEditedTime, toOriginalTime } from "./cuts";

const w = (text: string, start: number, end: number): Word => ({ text, start, end });
// 0:a 1:b 2:c 3:d 4:e, with gaps between them
const words = [w("a", 0.5, 1.0), w("b", 1.2, 1.6), w("c", 1.7, 2.0), w("d", 3.0, 3.5), w("e", 3.6, 4.0)];
const set = (...indices: number[]) => new Set(indices);

describe("cutsFromDeleted", () => {
  it("cuts from a deleted word's start to the next kept word's start", () => {
    expect(cutsFromDeleted(words, set(1))).toEqual([{ start: 1.2, end: 1.7 }]);
  });
  it("merges adjacent deleted words into one cut and keeps separate runs apart", () => {
    expect(cutsFromDeleted(words, set(1, 2))).toEqual([{ start: 1.2, end: 3.0 }]);
    expect(cutsFromDeleted(words, set(0, 2))).toEqual([{ start: 0.5, end: 1.2 }, { start: 1.7, end: 3.0 }]);
  });
  it("ends a trailing run at its last word's end", () => {
    expect(cutsFromDeleted(words, set(3, 4))).toEqual([{ start: 3.0, end: 4.0 }]);
    expect(cutsFromDeleted(words, set(0, 1, 2, 3, 4))).toEqual([{ start: 0.5, end: 4.0 }]);
  });
  it("is empty for no deletions or no words, and ignores indices out of range", () => {
    expect(cutsFromDeleted(words, set())).toEqual([]);
    expect(cutsFromDeleted([], set(0))).toEqual([]);
    expect(cutsFromDeleted(words, set(7))).toEqual([]);
  });
  it("skips a zero-length word at the end rather than produce an empty cut", () => {
    expect(cutsFromDeleted([w("a", 0, 1), w("b", 2, 2)], set(1))).toEqual([]);
  });
});

describe("deletedFromCuts", () => {
  it("round-trips every subset of deletions", () => {
    for (let mask = 0; mask < 1 << words.length; mask++) {
      const deleted = new Set(words.map((_, i) => i).filter((i) => mask & (1 << i)));
      expect(deletedFromCuts(words, cutsFromDeleted(words, deleted))).toEqual(deleted);
    }
  });
  it("only counts words whose whole span is inside a cut", () => {
    expect(deletedFromCuts(words, [{ start: 0.7, end: 1.65 }])).toEqual(set(1));
    expect(deletedFromCuts(words, [{ start: 0, end: 0.9 }])).toEqual(set());
    expect(deletedFromCuts(words, [{ start: 0, end: 10 }])).toEqual(set(0, 1, 2, 3, 4));
  });
  it("tolerates times rounded to the millisecond", () => {
    const precise = [w("a", 1.0004, 1.2996), w("b", 1.4, 1.6)];
    expect(deletedFromCuts(precise, [{ start: 1, end: 1.3 }])).toEqual(set(0));
  });
});

describe("nextPlayableTime and cutAt", () => {
  const cuts = [{ start: 1, end: 2 }, { start: 2, end: 2.5 }, { start: 4, end: 5 }];
  it("leaves times outside cuts alone", () => {
    expect(nextPlayableTime(cuts, 0.5)).toBe(0.5);
    expect(nextPlayableTime(cuts, 3)).toBe(3);
    expect(nextPlayableTime(cuts, 5)).toBe(5);
    expect(nextPlayableTime([], 1.5)).toBe(1.5);
  });
  it("moves a time inside a cut to its end, across touching cuts", () => {
    expect(nextPlayableTime(cuts, 1)).toBe(2.5);
    expect(nextPlayableTime(cuts, 1.9)).toBe(2.5);
    expect(nextPlayableTime(cuts, 4.2)).toBe(5);
  });
  it("finds the cut at a time, or one about to start", () => {
    expect(cutAt(cuts, 1.5)).toEqual({ start: 1, end: 2 });
    expect(cutAt(cuts, 0.99)).toBeUndefined();
    expect(cutAt(cuts, 0.99, 0.02)).toEqual({ start: 1, end: 2 });
    expect(cutAt(cuts, 5)).toBeUndefined();
  });
});

describe("edited time", () => {
  const cuts = [{ start: 1, end: 2 }, { start: 4, end: 5 }];
  it("computes the edited duration, clipping cuts past the end", () => {
    expect(editedDuration(cuts, 10)).toBe(8);
    expect(editedDuration([], 10)).toBe(10);
    expect(editedDuration(cuts, 4.5)).toBe(3);
  });
  it("maps original time to edited time", () => {
    expect(toEditedTime(cuts, 0.5)).toBe(0.5);
    expect(toEditedTime(cuts, 1.5)).toBe(1);
    expect(toEditedTime(cuts, 3)).toBe(2);
    expect(toEditedTime(cuts, 6)).toBe(4);
  });
  it("maps edited time back to playable original time", () => {
    expect(toOriginalTime(cuts, 0.5)).toBe(0.5);
    expect(toOriginalTime(cuts, 1)).toBe(2);
    expect(toOriginalTime(cuts, 2)).toBe(3);
    expect(toOriginalTime(cuts, 3)).toBe(5);
    expect(toOriginalTime(cuts, 4)).toBe(6);
    for (let t = 0; t < 8; t += 0.25) expect(toEditedTime(cuts, toOriginalTime(cuts, t))).toBeCloseTo(t);
  });
});

describe("findFillers", () => {
  it("finds standalone fillers regardless of case and punctuation", () => {
    const text = ["Um,", "so", "uh", "the", "umbrella", "Hmm.", "is", "ER", "mm", "...ah!", "you", "know", "like", "umm"];
    expect(findFillers(text.map((t, i) => w(t, i, i + 0.5)))).toEqual([0, 2, 5, 7, 8, 9]);
  });
});

describe("cutsDigest", () => {
  it("matches the API's copy and changes with the cuts", () => {
    // The same literal is asserted in api/test/captions.test.ts.
    expect(cutsDigest([{ start: 1.5, end: 2.25 }, { start: 12.4, end: 14.95 }])).toBe("d397fd06");
    expect(cutsDigest([{ start: 1, end: 2 }])).not.toBe(cutsDigest([{ start: 1, end: 2.001 }]));
    expect(cutsDigest([])).toBe(cutsDigest([]));
  });
  it("matches the API's copy with takes too, and is what it was without any", () => {
    const cuts = [{ start: 1.5, end: 2.25 }, { start: 12.4, end: 14.95 }];
    const inserts = [{ at: 3, duration: 0.5 }];
    const retake = { id: "r1", takeId: "k1", original: { start: 4, end: 6.5 }, trim: { start: 0.25, end: 3 }, gainDb: -1.5, fadeInSeconds: 0.02, fadeOutSeconds: 0.05 };
    // The same literals are asserted in api/test/captions.test.ts. The first two are from before there were takes.
    expect(editsDigest(cuts, [], [])).toBe("d397fd06");
    expect(editsDigest(cuts, inserts, [])).toBe("d08b0c46");
    expect(editsDigest(cuts, inserts, [retake])).toBe("f794f674");
    // What the API adds to say about the take is not part of the edit.
    expect(editsDigest(cuts, inserts, [{ ...retake, takeDurationSeconds: 4, takeEnhanced: true }])).toBe("f794f674");
  });
});
