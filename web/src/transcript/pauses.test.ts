// Pauses (shortened by a cut inside the gap), added pauses (inserts), and the editing state that
// turns into cuts and inserts and back.
import { describe, expect, it } from "vitest";
import type { Word } from "../api/types";
import {
  EMPTY_STATE, LONG_PAUSE_TARGET, PAUSE_SHORT, activeInserts, cutsDigest, editedDuration, editsDigest, editsFromState, findPauses,
  longPauses, stateFromEdits, toEditedTime, toOriginalTime, type EditState,
} from "./cuts";
import { applyChange, type History } from "./useEdits";

const w = (text: string, start: number, end: number): Word => ({ text, start, end });
// Gaps: a-b 0.2, b-c 1.8, c-d 0.5, d-e 0.4, e-f 1.2
const words = [w("a", 0, 0.5), w("b", 0.7, 1.0), w("c", 2.8, 3.2), w("d", 3.7, 4.0), w("e", 4.4, 4.8), w("f", 6.0, 6.5)];
const state = (deleted: number[] = [], pauses: [number, number][] = [], inserts: [number, number][] = []): EditState =>
  ({ deleted: new Set(deleted), pauses: new Map(pauses), inserts: new Map(inserts), manual: [] });
/** What a reload sees: the saved edits read back. */
const reload = (s: EditState) => stateFromEdits(words, JSON.parse(JSON.stringify(editsFromState(words, s))));

describe("findPauses", () => {
  it("finds gaps of 0.5 s or more between consecutive words, and nothing else", () => {
    expect(findPauses(words).map((p) => [p.after, p.start, p.end])).toEqual([[1, 1.0, 2.8], [2, 3.2, 3.7], [4, 4.8, 6.0]]);
    expect(findPauses([])).toEqual([]);
    expect(findPauses([w("x", 0, 1)])).toEqual([]);
  });
});

describe("shortened pauses", () => {
  it("are a cut in the middle of the gap that keeps the chosen length", () => {
    const edits = editsFromState(words, state([], [[1, PAUSE_SHORT]]));
    expect(edits.cuts).toEqual([{ start: 1.15, end: 2.65 }]);
    expect(edits.cuts[0]!.start - 1.0 + 2.8 - edits.cuts[0]!.end).toBeCloseTo(PAUSE_SHORT);
    expect(edits.inserts).toEqual([]);
  });
  it("survive a reload: a cut with no word in it is read back as a pause edit, not a deletion", () => {
    const s = state([], [[1, 0.3], [4, 0.75]]);
    expect(reload(s)).toEqual(s);
    expect(reload(s).deleted.size).toBe(0);
  });
  it("restoring one removes its cut", () => {
    expect(editsFromState(words, state([], [])).cuts).toEqual([]);
  });
  it("are not counted twice when the word before is deleted: that run already cuts the whole pause", () => {
    const s = state([1], [[1, 0.3]]);
    expect(editsFromState(words, s).cuts).toEqual([{ start: 0.7, end: 2.8 }]);
    expect(reload(s)).toEqual(state([1]));
  });
  it("sit beside a deleted word after the pause, without overlapping, and both come back", () => {
    const s = state([2], [[1, 0.4]]);
    const { cuts } = editsFromState(words, s);
    expect(cuts).toEqual([{ start: 1.2, end: 2.6 }, { start: 2.8, end: 3.7 }]);
    expect(reload(s)).toEqual(s);
  });
  it("round-trip with every combination of deleted words", () => {
    for (let mask = 0; mask < 1 << words.length; mask++) {
      const deleted = words.map((_, i) => i).filter((i) => mask & (1 << i));
      const s = state(deleted, [[1, 0.3], [2, 0.2], [4, 0.6]].filter(([i]) => !deleted.includes(i!)) as [number, number][]);
      expect(reload(s)).toEqual(s);
    }
  });
  it("cannot be set to the gap's length or longer, or below 0.1 s", () => {
    expect(editsFromState(words, state([], [[1, 1.8]])).cuts).toEqual([]);
    expect(editsFromState(words, state([], [[1, 0]])).cuts).toEqual([{ start: 1.05, end: 2.75 }]);
  });
  it("load from cut lists saved before pauses existed: only words are deleted", () => {
    expect(stateFromEdits(words, { cuts: [{ start: 0.7, end: 2.8 }] })).toEqual(state([1]));
    expect(stateFromEdits(words, { cuts: [] })).toEqual(EMPTY_STATE);
  });
});

describe("shorten long pauses", () => {
  it("finds the pauses over 1 s not already at or under the target", () => {
    expect(longPauses(words, EMPTY_STATE)).toEqual([1, 4]);
    expect(longPauses(words, state([], [[1, LONG_PAUSE_TARGET]]))).toEqual([4]);
    expect(longPauses(words, state([4]))).toEqual([1]);
    expect(longPauses(words, EMPTY_STATE, 1.5, 0.6)).toEqual([1]);
  });
  it("is one undo step", () => {
    const history: History = { words, past: [], present: EMPTY_STATE, future: [] };
    const targets = longPauses(words, history.present);
    const next = applyChange(history, (s) => ({ ...s, pauses: new Map(targets.map((i) => [i, LONG_PAUSE_TARGET])) }))!;
    expect(next.past).toHaveLength(1);
    expect([...next.present.pauses]).toEqual([[1, 0.6], [4, 0.6]]);
    expect(editsFromState(words, next.present).cuts).toEqual([{ start: 1.3, end: 2.5 }, { start: 5.1, end: 5.7 }]);
    expect(next.past[0]).toBe(EMPTY_STATE); // undo goes straight back to no edits
    expect(longPauses(words, next.present)).toEqual([]);
    expect(applyChange(next, (s) => ({ ...s, pauses: new Map(s.pauses) }))).toBeUndefined(); // nothing changed: no step
  });
});

describe("inserts", () => {
  const cuts = [{ start: 1, end: 2 }];
  it("shift edited time after their point, and the edited duration includes them", () => {
    const inserts = [{ at: 3, duration: 0.5 }];
    expect(toEditedTime([], 2.9, inserts)).toBe(2.9);
    expect(toEditedTime([], 3, inserts)).toBe(3.5); // a word starting there starts after the silence
    expect(toEditedTime(cuts, 4, inserts)).toBe(3.5);
    expect(editedDuration(cuts, 10, inserts)).toBe(9.5);
    expect(editedDuration([], 10, [{ at: 3, duration: 0.5 }, { at: 5, duration: 1.25 }])).toBe(11.75);
  });
  it("map back: a point inside the silence goes to where it was added", () => {
    const inserts = [{ at: 3, duration: 0.5 }];
    expect(toOriginalTime(cuts, 1.5, inserts)).toBe(2.5);
    expect(toOriginalTime(cuts, 2, inserts)).toBe(3);
    expect(toOriginalTime(cuts, 2.3, inserts)).toBe(3);
    expect(toOriginalTime(cuts, 2.5, inserts)).toBe(3);
    expect(toOriginalTime(cuts, 3, inserts)).toBe(3.5);
    for (let t = 0; t < 9; t += 0.25) {
      if (t >= 1 && t < 2) continue; // inside the cut (its start maps to just after it)
      expect(toOriginalTime(cuts, toEditedTime(cuts, t, inserts), inserts)).toBeCloseTo(t);
    }
  });
  it("are dropped strictly inside a cut and kept at either edge", () => {
    expect(activeInserts(cuts, [{ at: 0.5, duration: 1 }, { at: 1, duration: 1 }, { at: 1.5, duration: 1 }, { at: 2, duration: 1 }]))
      .toEqual([{ at: 0.5, duration: 1 }, { at: 1, duration: 1 }, { at: 2, duration: 1 }]);
    expect(editedDuration(cuts, 10, [{ at: 1.5, duration: 1 }])).toBe(9);
    expect(toEditedTime(cuts, 2, [{ at: 1, duration: 0.5 }])).toBe(1.5);
  });
  it("are saved at the start of the word they come before and read back to it", () => {
    const s = state([], [], [[2, 0.5], [5, 2]]);
    expect(editsFromState(words, s).inserts).toEqual([{ at: 2.8, duration: 0.5 }, { at: 6.0, duration: 2 }]);
    expect(reload(s)).toEqual(s);
    // Kept (not played) when the words around them are deleted, so restoring the words brings them back.
    expect(reload(state([1, 2], [], [[2, 0.5]]))).toEqual(state([1, 2], [], [[2, 0.5]]));
  });
  it("are clamped to 0.1-5 s", () => {
    expect(editsFromState(words, state([], [], [[1, 9]])).inserts).toEqual([{ at: 0.7, duration: 5 }]);
    expect(editsFromState(words, state([], [], [[1, 0.01]])).inserts).toEqual([{ at: 0.7, duration: 0.1 }]);
  });
});

describe("editsDigest", () => {
  it("is cutsDigest when there are no inserts, so older exports still match", () => {
    const cuts = [{ start: 1.5, end: 2.25 }, { start: 12.4, end: 14.95 }];
    expect(editsDigest(cuts, [])).toBe(cutsDigest(cuts));
    expect(editsDigest(cuts, [])).toBe("d397fd06");
  });
  it("changes with an insert's place or length", () => {
    const cuts = [{ start: 1, end: 2 }];
    const a = editsDigest(cuts, [{ at: 3, duration: 0.5 }]);
    expect(a).not.toBe(cutsDigest(cuts));
    expect(a).not.toBe(editsDigest(cuts, [{ at: 3, duration: 0.6 }]));
    expect(a).not.toBe(editsDigest(cuts, [{ at: 3.1, duration: 0.5 }]));
    expect(a).toBe(editsDigest([{ start: 1, end: 2 }], [{ at: 3, duration: 0.5 }]));
  });
  it("matches the API's copy for replacements", () => {
    // The same literal is asserted in api/test/captions.test.ts.
    const cuts = [{ start: 1.5, end: 2.25 }, { start: 12.4, end: 14.95 }];
    expect(editsDigest(cuts, [], [{ id: "r1", takeId: "t1", original: { start: 5, end: 6.5 }, trim: { start: 0.25, end: 2 }, gainDb: -3, fadeInSeconds: 0.05 }])).toBe("a59a0442");
  });
});
