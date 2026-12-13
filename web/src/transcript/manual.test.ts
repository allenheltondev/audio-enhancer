// Manual cuts (made on the timeline): any range of the original audio, saved in the same cut list as
// word deletions and pause edits and recognized by shape on load.
import { describe, expect, it } from "vitest";
import type { Cut, Word } from "../api/types";
import {
  EMPTY_STATE, MIN_CUT, addCut, classifyCuts, cutWords, editedDuration, editsDigest, editsFromState, mergeCuts, nextPlayableTime,
  normalizeState, removeCut, remapState, restoreWords, setCutRange, stateFromEdits, type EditState,
} from "./cuts";
import { applyChange, remapHistory, type History } from "./useEdits";

const w = (text: string, start: number, end: number): Word => ({ text, start, end });
// Gaps: a-b 0.2, b-c 1.8 (a pause), c-d 0.5 (a pause), d-e 0.4
const words = [w("a", 0, 0.5), w("b", 0.7, 1.0), w("c", 2.8, 3.2), w("d", 3.7, 4.0), w("e", 4.4, 4.8)];
const state = (deleted: number[] = [], pauses: [number, number][] = [], manual: Cut[] = [], inserts: [number, number][] = []): EditState =>
  ({ deleted: new Set(deleted), pauses: new Map(pauses), inserts: new Map(inserts), manual });
const canon = (s: EditState) => normalizeState(words, s);
/** What a reload sees: the saved edits, through JSON, read back. */
const reload = (s: EditState) => stateFromEdits(words, JSON.parse(JSON.stringify(editsFromState(words, s))));

describe("mergeCuts", () => {
  it("sorts, merges overlapping ranges and keeps touching ones apart unless asked", () => {
    expect(mergeCuts([{ start: 2, end: 3 }, { start: 0, end: 1 }, { start: 0.5, end: 1.5 }])).toEqual([{ start: 0, end: 1.5 }, { start: 2, end: 3 }]);
    expect(mergeCuts([{ start: 0, end: 1 }, { start: 1, end: 2 }])).toEqual([{ start: 0, end: 1 }, { start: 1, end: 2 }]);
    expect(mergeCuts([{ start: 0, end: 1 }, { start: 1, end: 2 }], true)).toEqual([{ start: 0, end: 2 }]);
    expect(mergeCuts([{ start: 0, end: 1 }, { start: 0.2, end: 0.4 }])).toEqual([{ start: 0, end: 1 }]);
  });
  it("butts a range that overlaps by less than the rounding slack against the one before", () => {
    expect(mergeCuts([{ start: 0, end: 1 }, { start: 0.9998, end: 2 }])).toEqual([{ start: 0, end: 1 }, { start: 1, end: 2 }]);
  });
});

describe("manual cuts", () => {
  it("save alongside word deletions and pause edits as one sorted, non-overlapping cut list", () => {
    const s = canon(state([3], [[1, 0.4]], [{ start: 0.1, end: 0.25 }, { start: 4.85, end: 4.9 }]));
    expect(editsFromState(words, s).cuts).toEqual([
      { start: 0.1, end: 0.25 }, { start: 1.2, end: 2.6 }, { start: 3.7, end: 4.4 }, { start: 4.85, end: 4.9 },
    ]);
    expect(classifyCuts(words, editsFromState(words, s).cuts).map((c) => c.kind)).toEqual(["manual", "pause", "words", "manual"]);
  });
  it("round-trip through save and reload, inside a word, in a gap, across words", () => {
    const cases: Cut[][] = [
      [{ start: 0.1, end: 0.25 }], // inside a word (a split word)
      [{ start: 1.1, end: 1.3 }], // a cough in a pause, not centered
      [{ start: 0.2, end: 3.0 }], // from inside a to inside c
      [{ start: 0.6, end: 1.05 }], // all of b, but not a deletion's shape
      [{ start: 4.85, end: 5 }], // after the last word
    ];
    for (const manual of cases) {
      const s = canon(state([], [], manual));
      expect(s.manual).toEqual(manual);
      expect(reload(s)).toEqual(s);
    }
  });
  it("that are exactly what a word deletion or pause edit makes load as that", () => {
    expect(stateFromEdits(words, { cuts: [{ start: 0.7, end: 2.8 }] })).toEqual(state([1]));
    expect(stateFromEdits(words, { cuts: [{ start: 1.15, end: 2.65 }] })).toEqual(state([], [[1, 0.3]]));
    expect(canon(state([], [], [{ start: 3.7, end: 4.4 }]))).toEqual(state([3]));
    // The last word: cut to its end.
    expect(stateFromEdits(words, { cuts: [{ start: 4.4, end: 4.8 }] })).toEqual(state([4]));
  });
  it("that only nearly match, or sit in a gap too short to be a pause, stay manual", () => {
    expect(stateFromEdits(words, { cuts: [{ start: 0.7, end: 2.7 }] })).toEqual(state([], [], [{ start: 0.7, end: 2.7 }]));
    expect(stateFromEdits(words, { cuts: [{ start: 1.15, end: 2.6 }] })).toEqual(state([], [], [{ start: 1.15, end: 2.6 }]));
    expect(stateFromEdits(words, { cuts: [{ start: 4.1, end: 4.3 }] })).toEqual(state([], [], [{ start: 4.1, end: 4.3 }])); // a 0.4 s gap
  });
  it("merge with word deletions and pause edits they overlap into one manual cut", () => {
    const s = canon(addCut(state([1]), { start: 0.3, end: 0.8 }));
    expect(s).toEqual(state([], [], [{ start: 0.3, end: 2.8 }]));
    expect(cutWords(words, editsFromState(words, s).cuts).deleted).toEqual(new Set([1]));
    expect(cutWords(words, editsFromState(words, s).cuts).partly).toEqual(new Set([0]));
    const p = canon(addCut(state([], [[1, 0.4]]), { start: 2.5, end: 3.0 }));
    expect(p).toEqual(state([], [], [{ start: 1.2, end: 3.0 }]));
    // Two manual cuts that overlap or touch become one.
    expect(canon(state([], [], [{ start: 0.1, end: 0.2 }, { start: 0.15, end: 0.3 }, { start: 0.3, end: 0.4 }])).manual).toEqual([{ start: 0.1, end: 0.4 }]);
  });
  it("touching a word deletion stay separate and both come back", () => {
    const s = canon(state([1], [], [{ start: 0.6, end: 0.7 }]));
    expect(editsFromState(words, s).cuts).toEqual([{ start: 0.6, end: 0.7 }, { start: 0.7, end: 2.8 }]);
    expect(reload(s)).toEqual(s);
  });
  it("are rounded to milliseconds, kept from 0, and dropped under MIN_CUT", () => {
    expect(canon(state([], [], [{ start: -1, end: 0.12345 }])).manual).toEqual([{ start: 0, end: 0.123 }]);
    expect(canon(state([], [], [{ start: 0.1, end: 0.1 + MIN_CUT / 2 }])).manual).toEqual([]);
  });
  it("make playback skip them and shorten the edited duration", () => {
    const { cuts } = editsFromState(words, canon(state([], [], [{ start: 1.1, end: 1.3 }])));
    expect(nextPlayableTime(cuts, 1.2)).toBe(1.3);
    expect(editedDuration(cuts, 5)).toBeCloseTo(4.8);
  });
  it("change the export digest", () => {
    const before = editsFromState(words, canon(state([1])));
    const after = editsFromState(words, canon(addCut(state([1]), { start: 4.85, end: 4.9 })));
    expect(editsDigest(after.cuts, after.inserts)).not.toBe(editsDigest(before.cuts, before.inserts));
  });
  it("round-trip in random combinations, and normalizing is idempotent", () => {
    let seed = 7;
    const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    for (let n = 0; n < 400; n++) {
      const deleted = words.map((_, i) => i).filter(() => random() < 0.25);
      const pauses: [number, number][] = random() < 0.5 ? [[1, 0.3]] : [];
      const manual: Cut[] = [];
      for (let k = Math.floor(random() * 3); k > 0; k--) {
        const start = Math.round(random() * 5000) / 1000;
        manual.push({ start, end: start + Math.round(random() * 800) / 1000 + 0.01 });
      }
      const s = canon(state(deleted, pauses, manual));
      expect(canon(s)).toEqual(s);
      expect(reload(s)).toEqual(s);
    }
  });
});

describe("restoring words", () => {
  it("takes the word's span out of a manual cut and keeps the rest cut", () => {
    const s = canon(state([], [], [{ start: 0.6, end: 4.2 }])); // b, c, d inside
    const r = canon(restoreWords(words, s, [2]));
    expect(r.manual).toEqual([{ start: 0.6, end: 2.8 }, { start: 3.2, end: 4.2 }]);
    expect(cutWords(words, editsFromState(words, r).cuts).deleted).toEqual(new Set([1, 3]));
  });
  it("drops pieces shorter than MIN_CUT", () => {
    const s = canon(state([], [], [{ start: 0.695, end: 1.005 }]));
    expect(canon(restoreWords(words, s, [1])).manual).toEqual([]);
  });
  it("restores deleted words as before", () => {
    expect(canon(restoreWords(words, canon(state([1, 2])), [2]))).toEqual(state([1]));
  });
});

describe("timeline edits", () => {
  it("adjusting a derived cut turns it into a manual cut over the new range", () => {
    const s = canon(state([1, 2]));
    const [cut] = classifyCuts(words, editsFromState(words, s).cuts);
    expect(cut).toMatchObject({ kind: "words", first: 1, last: 2 });
    const moved = canon(setCutRange(words, s, cut!, { start: 0.7, end: 3.0 }));
    expect(moved).toEqual(state([], [], [{ start: 0.7, end: 3.0 }]));
    // b is still wholly inside, c is now only partly cut.
    expect(cutWords(words, editsFromState(words, moved).cuts)).toEqual({ deleted: new Set([1]), partly: new Set([2]) });
  });
  it("adjusting a pause edit's cut makes it manual; moving it back to the exact shape reads as the pause again", () => {
    const s = canon(state([], [[1, 0.3]]));
    const [cut] = classifyCuts(words, editsFromState(words, s).cuts);
    const moved = canon(setCutRange(words, s, cut!, { start: 1.15, end: 2.7 }));
    expect(moved).toEqual(state([], [], [{ start: 1.15, end: 2.7 }]));
    const [manual] = classifyCuts(words, editsFromState(words, moved).cuts);
    expect(canon(setCutRange(words, moved, manual!, { start: 1.15, end: 2.65 }))).toEqual(s);
  });
  it("moving an edge across another cut merges them", () => {
    const s = canon(state([], [], [{ start: 0.1, end: 0.2 }, { start: 0.3, end: 0.4 }]));
    const [first] = classifyCuts(words, editsFromState(words, s).cuts);
    expect(canon(setCutRange(words, s, first!, { start: 0.1, end: 0.35 })).manual).toEqual([{ start: 0.1, end: 0.4 }]);
  });
  it("removing a cut undoes whatever made it", () => {
    const s = canon(state([3], [[1, 0.3]], [{ start: 0.1, end: 0.2 }]));
    const cuts = classifyCuts(words, editsFromState(words, s).cuts);
    expect(canon(removeCut(words, s, cuts[0]!))).toEqual(state([3], [[1, 0.3]]));
    expect(canon(removeCut(words, s, cuts[1]!))).toEqual(state([3], [], [{ start: 0.1, end: 0.2 }]));
    expect(canon(removeCut(words, s, cuts[2]!))).toEqual(state([], [[1, 0.3]], [{ start: 0.1, end: 0.2 }]));
  });
  it("a drag is one undo step, and undo goes back to the state before it", () => {
    const history: History = { words, past: [], present: canon(state([1])), future: [] };
    const [cut] = classifyCuts(words, editsFromState(words, history.present).cuts);
    const next = applyChange(history, (s) => setCutRange(words, s, cut!, { start: 0.65, end: 2.9 }))!;
    expect(next.past).toEqual([history.present]);
    expect(next.present.manual).toEqual([{ start: 0.65, end: 2.9 }]);
    const cutAgain = applyChange(next, (s) => addCut(s, { start: 4.85, end: 4.95 }))!;
    expect(cutAgain.past).toHaveLength(2);
    expect(applyChange(cutAgain, (s) => addCut(s, { start: 4.86, end: 4.9 }))).toBeUndefined(); // already cut: no step
  });
});

describe("proofreading", () => {
  // "air table" merged into "Airtable": indices after it move down by one.
  const raw = [w("we", 0, 0.4), w("air", 1.0, 1.3), w("table", 1.35, 1.8), w("a", 2.0, 2.1), w("lot", 2.2, 2.5)];
  const fixed = [raw[0]!, w("Airtable", 1.0, 1.8), raw[3]!, raw[4]!];
  it("keeps manual cuts unchanged: they are times", () => {
    const s = normalizeState(raw, state([4], [], [{ start: 0.42, end: 0.55 }, { start: 1.1, end: 1.2 }]));
    const after = remapState(raw, fixed, s);
    expect(after.manual).toEqual([{ start: 0.42, end: 0.55 }, { start: 1.1, end: 1.2 }]);
    expect([...after.deleted]).toEqual([3]);
    expect(editsFromState(fixed, after).cuts).toEqual(editsFromState(raw, s).cuts);
  });
  it("carries them through the whole undo history", () => {
    const present = normalizeState(raw, state([], [], [{ start: 2.12, end: 2.18 }]));
    const history: History = { words: raw, past: [EMPTY_STATE], present, future: [] };
    expect(remapHistory(history, fixed).present.manual).toEqual([{ start: 2.12, end: 2.18 }]);
  });
});
