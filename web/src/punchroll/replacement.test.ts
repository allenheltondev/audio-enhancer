// Replacements: making and checking them, mapping times through them, and reading older saves.
import { describe, expect, it } from "vitest";
import { editedDuration, toEditedTime, toOriginalTime } from "../transcript/cuts";
import {
  createReplacement, mapRenderedToSource, mapSourceToRendered, mapTakeToRendered, migrateLegacySave, renderedDuration, validateReplacements,
  type RenderedPoint, type ReplacementEdit,
} from "./replacement";

type Range = [start: number, end: number];
/** Replaces a range of the recording with a range of the take "take-<id>". */
const edit = (id: string, source: Range, take: Range = [0, 1]): ReplacementEdit =>
  ({ version: 1, id, takeId: `take-${id}`, source: { start: source[0], end: source[1] }, take: { start: take[0], end: take[1] } });
/** A 10 s recording with these cuts and added pauses. */
const recording = (cuts: Range[] = [], inserts: [at: number, duration: number][] = []) =>
  ({ sourceDuration: 10, cuts: cuts.map(([start, end]) => ({ start, end })), inserts: inserts.map(([at, duration]) => ({ at, duration })) });
/** "ok", or the code of each thing that is wrong. */
const outcome = (result: { ok: true } | { ok: false; errors: { code: string }[] }) => (result.ok ? "ok" : result.errors.map((e) => e.code));
const freeze = <T>(value: T): T => {
  if (typeof value === "object" && value !== null) Object.values(Object.freeze(value)).forEach(freeze);
  return value;
};

describe("createReplacement", () => {
  const input = { id: "a", takeId: "t1", source: { start: 2, end: 4 }, take: { start: 0, end: 1 } };
  it("makes a version 1 edit with its times rounded to the millisecond", () => {
    expect(createReplacement({ id: "a", takeId: "t1", source: { start: 1.0004, end: 2.0006 }, take: { start: -0.0004, end: 3.4996 } }))
      .toEqual({ ok: true, edit: { version: 1, id: "a", takeId: "t1", source: { start: 1, end: 2.001 }, take: { start: 0, end: 3.5 } } });
  });
  it("refuses an interval that is not finite, is negative or is empty, on the recording or on the take", () => {
    const bad: Range[] = [[NaN, 1], [0, Infinity], [-Infinity, 1], [-0.001, 1], [-2, -1], [3, 3], [3, 2], [1.0001, 1.0004]];
    for (const [start, end] of bad) {
      expect(outcome(createReplacement({ ...input, source: { start, end } }))).toEqual(["invalid-interval"]);
      expect(outcome(createReplacement({ ...input, take: { start, end } }))).toEqual(["invalid-interval"]);
    }
  });
  it("says everything that is wrong, and with which edit", () => {
    expect(createReplacement({ ...input, source: { start: 4, end: 2 }, take: { start: -1, end: 1 } })).toEqual({ ok: false, errors: [
      { code: "invalid-interval", editId: "a", message: "The part of the recording to replace must end after it starts. Make it at least a millisecond long." },
      { code: "invalid-interval", editId: "a", message: "The part of the take to play starts before 0:00. Start it at 0:00 or later." },
    ] });
  });
  it("needs an id and a take to refer to", () => {
    expect(outcome(createReplacement({ ...input, id: "" }))).toEqual(["malformed"]);
    expect(outcome(createReplacement({ ...input, takeId: "" }))).toEqual(["malformed"]);
  });
});

describe("validateReplacements", () => {
  const check = (edits: ReplacementEdit[], ctx = recording()) => outcome(validateReplacements(edits, ctx));

  it("gives the edits back sorted and rounded, and leaves the ones it was given alone", () => {
    const edits = freeze([edit("b", [5.0004, 6], [0, 2.0006]), edit("a", [1, 1.9996])]);
    expect(validateReplacements(edits, freeze(recording([[3, 4]], [[2, 1]]))))
      .toEqual({ ok: true, edits: [edit("a", [1, 2]), edit("b", [5, 6], [0, 2.001])] });
  });
  it("lets replacements share an edge, also when only rounding puts them there", () => {
    expect(check([edit("a", [2, 4]), edit("b", [4, 6]), edit("c", [6, 7])])).toBe("ok");
    expect(check([edit("a", [2, 4.0004]), edit("b", [3.9996, 6])])).toBe("ok");
  });
  it("refuses replacements that overlap, whatever their order", () => {
    expect(check([edit("a", [2, 4]), edit("b", [3.999, 6])])).toEqual(["overlap"]);
    expect(check([edit("b", [3, 6]), edit("a", [2, 4])])).toEqual(["overlap"]);
    expect(check([edit("a", [2, 4]), edit("b", [2, 4])])).toEqual(["overlap"]);
    // Both are inside the long one, though they do not follow each other.
    expect(check([edit("long", [1, 9]), edit("a", [2, 3]), edit("b", [5, 6])])).toEqual(["overlap", "overlap"]);
  });
  it("refuses edits of another version without reading further", () => {
    for (const version of [2, 0, "1", undefined, null]) {
      expect(check([{ ...edit("a", [4, 2]), version } as never])).toEqual(["unsupported-version"]);
    }
  });
  it("refuses an id used twice, but not a take used twice", () => {
    expect(check([edit("a", [1, 2]), edit("a", [3, 4])])).toEqual(["duplicate-id"]);
    expect(check([edit("a", [1, 2]), { ...edit("b", [3, 4]), takeId: "take-a" }])).toBe("ok");
  });
  it("refuses one that runs past the end of the recording, to the millisecond", () => {
    expect(check([edit("a", [8, 10])])).toBe("ok");
    expect(check([edit("a", [8, 10.0004])])).toBe("ok");
    expect(check([edit("a", [8, 10.001])])).toEqual(["out-of-bounds"]);
    // The length of a real recording is seldom a whole millisecond; replacing up to its end is fine.
    expect(check([edit("a", [8, 9.9996])], { ...recording(), sourceDuration: 9.9996 })).toBe("ok");
    expect(check([edit("a", [8, 9])], { ...recording(), sourceDuration: NaN })).toEqual(["out-of-bounds"]);
  });
  it("lets a cut touch a replacement but not reach inside it", () => {
    const against = (...cuts: Range[]) => check([edit("a", [2, 4])], recording(cuts));
    expect(against([1, 2], [4, 5])).toBe("ok");
    expect(against([1, 2.0004], [3.9996, 5])).toBe("ok");
    expect(against([1, 2.001])).toEqual(["cut-intersection"]);
    expect(against([3.999, 5])).toEqual(["cut-intersection"]);
    expect(against([2.5, 3])).toEqual(["cut-intersection"]);
    expect(against([0, 10])).toEqual(["cut-intersection"]);
    expect(against([1, 3], [3, 5])).toEqual(["cut-intersection", "cut-intersection"]);
  });
  it("lets an added pause sit at either edge of a replacement but not inside it", () => {
    const against = (...at: number[]) => check([edit("a", [2, 4])], recording([], at.map((x) => [x, 0.5])));
    expect(against(1, 2, 4, 5)).toBe("ok");
    expect(against(2.0004, 3.9996)).toBe("ok");
    expect(against(2.001)).toEqual(["insert-intersection"]);
    expect(against(3.999)).toEqual(["insert-intersection"]);
  });
  it("reports everything at once, each with the times involved and what to do", () => {
    const edits = [edit("a", [2, 4]), edit("b", [3, 12]), edit("a", [70, 71]), { ...edit("c", [1, 2]), version: 2 as never }];
    expect(validateReplacements(edits, recording([[1, 2.5]], [[3.5, 1]]))).toEqual({ ok: false, errors: [
      { code: "unsupported-version", editId: "c", message: "This replacement was saved as version 2, and this page only reads version 1. Reload the page to update the app." },
      { code: "cut-intersection", editId: "a",
        message: "The replacement at 0:02.000–0:04.000 overlaps the cut at 0:01.000–0:02.500. Restore the cut, or move the replacement so that they only touch." },
      { code: "insert-intersection", editId: "a",
        message: "The replacement at 0:02.000–0:04.000 has the added pause at 0:03.500 inside it. Remove the pause, or move the replacement so that it starts or ends there." },
      { code: "out-of-bounds", editId: "b", message: "The replacement at 0:03.000–0:12.000 runs past the end of the recording. End it at 0:10.000 or earlier." },
      { code: "overlap", editId: "b",
        message: "The replacement at 0:03.000–0:12.000 overlaps the one at 0:02.000–0:04.000. Shorten one so that they only touch, or remove one." },
      { code: "insert-intersection", editId: "b",
        message: "The replacement at 0:03.000–0:12.000 has the added pause at 0:03.500 inside it. Remove the pause, or move the replacement so that it starts or ends there." },
      { code: "duplicate-id", editId: "a", message: 'The replacement at 1:10.000–1:11.000 has the same id as another one, "a". Remove one of them, or give it an id of its own.' },
      { code: "out-of-bounds", editId: "a", message: "The replacement at 1:10.000–1:11.000 runs past the end of the recording. End it at 0:10.000 or earlier." },
    ] });
  });
  it("never throws, whatever it is given", () => {
    const junk = [undefined, null, 7, "x", 1n, Symbol("x"), [], [null], new Array(2), {}, { version: 1 }, { start: "2", end: 1n }, { version: 1, id: {}, source: 3, take: null }];
    for (const a of junk) {
      expect(createReplacement(a as never).ok).toBe(false);
      expect(validateReplacements(a as never, recording()).ok).toBe(Array.isArray(a) && a.length === 0);
      expect(validateReplacements([a] as never, recording()).ok).toBe(false);
      expect(outcome(validateReplacements([edit("a", [2, 4])], a as never))).toEqual(["out-of-bounds"]);
      expect(outcome(validateReplacements([edit("a", [2, 4])], { sourceDuration: 10, cuts: a, inserts: a } as never))).toBe("ok");
      expect(outcome(validateReplacements([edit("a", [2, 4])], { sourceDuration: 10, cuts: [a], inserts: [a] } as never))).toBe("ok");
    }
  });
});

describe("the rendered timeline", () => {
  const source = (time: number) => ({ kind: "source", time });
  const pause = (at: number, offset: number) => ({ kind: "insert", at, offset });
  const take = (id: string, takeTime: number) => ({ kind: "take", editId: id, takeId: `take-${id}`, takeTime });

  // Plays as: 0-2 of the recording, a (3.5 s for 2 s), b (0.5 s for 1 s), 5-8 of the recording, c (3 s for 2 s).
  const edits = [edit("a", [2, 4], [1, 4.5]), edit("b", [4, 5], [0.25, 0.75]), edit("c", [8, 10], [0, 3])];
  const ctx = recording();

  it("moves what follows a replacement by the difference in length", () => {
    expect(renderedDuration([edit("a", [2, 4], [0, 3])], ctx)).toBe(11);
    expect(renderedDuration([edit("a", [2, 4], [0, 0.5])], ctx)).toBe(8.5);
    expect(renderedDuration(edits, ctx)).toBe(12);
    expect(renderedDuration([edit("a", [0, 10], [0, 0.25])], ctx)).toBe(0.25);
  });
  it("maps times of the recording, with nothing for the ones inside a replaced interval", () => {
    const at = (...times: number[]) => times.map((time) => mapSourceToRendered(time, edits, ctx));
    expect(at(0, 1, 2)).toEqual([0, 1, 2]);
    expect(at(2.001, 3, 3.999, 4.5, 9)).toEqual([null, null, null, null, null]);
    expect(at(4, 5, 6.5, 8, 10)).toEqual([5.5, 6, 7.5, 9, 12]);
    expect(at(-0.001, 10.001, NaN)).toEqual([null, null, null]);
  });
  it("maps times of a take, with nothing for the ones its trim leaves out", () => {
    expect(mapTakeToRendered("a", 1, edits, ctx)).toBe(2);
    expect(mapTakeToRendered("a", 3, edits, ctx)).toBe(4);
    expect(mapTakeToRendered("a", 4.5, edits, ctx)).toBe(5.5);
    expect(mapTakeToRendered("b", 0.25, edits, ctx)).toBe(5.5); // adjacent: b starts where a ends
    expect(mapTakeToRendered("a", 0.999, edits, ctx)).toBeNull();
    expect(mapTakeToRendered("a", 4.501, edits, ctx)).toBeNull();
    expect(mapTakeToRendered("a", NaN, edits, ctx)).toBeNull();
    expect(mapTakeToRendered("take-a", 2, edits, ctx)).toBeNull();
  });
  it("maps back to what plays: where two pieces meet, the one that starts there", () => {
    const at = (...times: number[]) => times.map((time) => mapRenderedToSource(time, edits, ctx));
    expect(at(0, 1.999, 2, 5.499)).toEqual([source(0), source(1.999), take("a", 1), take("a", 4.499)]);
    expect(at(5.5, 5.75, 6, 8.999)).toEqual([take("b", 0.25), take("b", 0.5), source(5), source(7.999)]);
    expect(at(9, 11.999)).toEqual([take("c", 0), take("c", 2.999)]);
    expect(at(12, 12.001, -0.001, NaN)).toEqual([source(10), null, null, null]); // the exact end is the end of the recording
  });
  it("plays a pause at a replacement's start before the take and one at its end after it, beside cuts too", () => {
    // 0-1 of the recording, the pauses at 1 and 2, the take, the pauses at 4 and 5, 5-10 of the recording.
    const beside = recording([[1, 2], [4, 5]], [[1, 0.5], [2, 0.25], [4, 0.5], [5, 0.25]]);
    const one = [edit("a", [2, 4])];
    expect(validateReplacements(one, beside).ok).toBe(true);
    expect(renderedDuration(one, beside)).toBe(8.5);
    expect([0.999, 1, 1.5, 1.75, 2.749].map((time) => mapRenderedToSource(time, one, beside)))
      .toEqual([source(0.999), pause(1, 0), pause(2, 0), take("a", 0), take("a", 0.999)]);
    expect([2.75, 3, 3.25, 3.5].map((time) => mapRenderedToSource(time, one, beside))).toEqual([pause(4, 0), pause(4, 0.25), pause(5, 0), source(5)]);
    expect([1, 1.5, 2, 4, 4.5, 5].map((time) => mapSourceToRendered(time, one, beside))).toEqual([1.5, null, 1.75, 2.75, null, 3.5]);
  });
  it("puts an edge two replacements share at the start of the second, after a pause added there", () => {
    const two = [edit("a", [2, 4]), edit("b", [4, 6], [0, 3])];
    const between = recording([], [[4, 0.5]]);
    expect(mapTakeToRendered("a", 1, two, between)).toBe(3);
    expect(mapSourceToRendered(4, two, between)).toBe(3.5);
    expect(mapTakeToRendered("b", 0, two, between)).toBe(3.5);
  });
  it("reaches the end of a recording whose length is not a whole millisecond", () => {
    for (const sourceDuration of [9.9996, 10.0004]) {
      const made = createReplacement({ id: "a", takeId: "take-a", source: { start: 8, end: sourceDuration }, take: { start: 0, end: 3 } });
      if (!made.ok) throw new Error("refused");
      const toEnd = [made.edit];
      const long = { sourceDuration };
      const end = renderedDuration(toEnd, long);
      expect(end).toBeCloseTo(11, 3);
      expect(mapSourceToRendered(sourceDuration, toEnd, long)).toBe(end);
      expect(mapSourceToRendered(made.edit.source.end, toEnd, long)).toBe(11);
      expect(mapRenderedToSource(end, toEnd, long)).toEqual(source(sourceDuration));
    }
  });
  it("takes edits, cuts and pauses in any order", () => {
    const shuffled = [...edits].reverse();
    const around = recording([[7, 7.5], [0.5, 1]], [[6, 2], [1.5, 0.25], [0.75, 4]]); // the last is inside a cut, so it does not play
    expect(validateReplacements(shuffled, around).ok).toBe(true);
    expect(renderedDuration(shuffled, around)).toBe(13.25);
    expect([1, 2, 5, 6, 7.5, 10].map((time) => mapSourceToRendered(time, shuffled, around))).toEqual([0.5, 1.75, 5.75, 8.75, 9.75, 13.25]);
    expect([1, 1.75, 6.75, 9.75].map((time) => mapRenderedToSource(time, shuffled, around))).toEqual([pause(1.5, 0), take("a", 1), pause(6, 0), source(7.5)]);
  });
  it("takes a time that sums or rounding left just off an edge for the edge", () => {
    const small = [edit("a", [0.1, 0.3], [0, 0.7])];
    expect(mapSourceToRendered(0.1 + 0.2, small, ctx)).toBe(0.8); // 0.30000000000000004
    expect(mapRenderedToSource(0.1 + 0.7, small, ctx)).toEqual(source(0.3)); // 0.7999999999999999
    // Validation lets these touch the replacement, so they do here: the cut is over where the take starts.
    const near = recording([[1, 2.0004]], [[2.0004, 0.5], [3.9996, 0.25]]);
    const one = [edit("a", [2, 4])];
    expect(validateReplacements(one, near).ok).toBe(true);
    expect([2, 4].map((time) => mapSourceToRendered(time, one, near))).toEqual([1.5, 2.5]);
    expect(renderedDuration(one, near)).toBe(8.75);
  });
  it("without replacements is the mapping of cuts and added pauses, at any time", () => {
    // Two cuts that touch, one off the millisecond grid and one past the end; pauses at edges, inside a cut and past the end.
    const { cuts, inserts } = recording([[1, 2], [2, 2.5], [6.00025, 7.25], [9.5, 12]], [[0, 0.5], [1, 0.25], [2.2, 3], [7.25, 1], [8, 0.75], [13, 1]]);
    const sourceDuration = 9.7654321;
    const plain = { sourceDuration, cuts, inserts };
    const total = renderedDuration([], plain);
    expect(total).toBeCloseTo(editedDuration(cuts, sourceDuration, inserts), 8);
    for (let k = 0; k < 1000; k++) {
      const time = (k / 1000) * sourceDuration;
      const inside = cuts.some((cut) => time > cut.start && time < cut.end);
      const expected = inside ? null : expect.closeTo(toEditedTime(cuts, time, inserts), 8);
      expect(mapSourceToRendered(time, [], plain)).toEqual(expected);
      const rendered = (k / 1000) * total;
      const original = expect.closeTo(toOriginalTime(cuts, rendered, inserts), 8);
      const point = mapRenderedToSource(rendered, [], plain)!;
      expect(point).toEqual(point.kind === "insert" ? { kind: "insert", at: original, offset: expect.any(Number) } : { kind: "source", time: original });
    }
    // One ends where the other does, though a cut runs on past it.
    expect(mapSourceToRendered(sourceDuration, [], plain)).toBe(total);
    expect(mapRenderedToSource(total, [], plain)).toEqual(source(sourceDuration));
    // As there, a time that rounding left just before a pause is after it, and a pause it left just inside a cut plays.
    expect(mapSourceToRendered(7.9996, [], plain)).toBeCloseTo(toEditedTime(cuts, 7.9996, inserts), 8);
    const barely = recording([[1.0004, 2]], [[1.0008, 0.5]]);
    expect(renderedDuration([], barely)).toBeCloseTo(editedDuration(barely.cuts, 10, barely.inserts), 8);
    expect(mapSourceToRendered(3, [], barely)).toBeCloseTo(toEditedTime(barely.cuts, 3, barely.inserts), 8);
  });
  it("matches the recording played out one millisecond at a time, both ways", () => {
    let seed = 7;
    const random = (n: number) => Math.floor(((seed = (seed * 16807) % 2147483647) / 2147483647) * n);
    for (let n = 0; n < 200; n++) {
      // All in milliseconds. Cuts and replacements (the ones with a take), many of them touching.
      const length = 20 + random(100);
      const spots: { start: number; end: number; take?: Range }[] = [];
      for (let start = random(6); start < length;) {
        const end = Math.min(length, start + 1 + random(15));
        const from = random(30);
        spots.push({ start, end, take: random(2) ? [from, from + 1 + random(20)] : undefined });
        start = end + random(2) * random(12);
      }
      // Pauses anywhere but inside a replaced interval, more often than not at an edge.
      const pauses = new Map<number, number>();
      for (let k = random(6); k > 0; k--) {
        const spot = spots[random(spots.length)]!;
        const at = [spot.start, spot.end, random(length + 1)][random(3)]!;
        if (!spots.some((s) => s.take && s.start < at && at < s.end)) pauses.set(at, 1 + random(9));
      }

      const played: RenderedPoint[] = [];
      for (let t = 0; t <= length; t++) {
        const spot = spots.find((s) => s.start <= t && t < s.end);
        const silent = spot && spot.start < t; // a pause inside a cut
        if (!silent) for (let k = 0; k < (pauses.get(t) ?? 0); k++) played.push({ kind: "insert", at: t / 1000, offset: k / 1000 });
        if (t === length) break;
        if (!spot) played.push({ kind: "source", time: t / 1000 });
        else if (spot.take && spot.start === t) {
          for (let k = spot.take[0]; k < spot.take[1]; k++) played.push({ kind: "take", editId: `${t}`, takeId: `take-${t}`, takeTime: k / 1000 });
        }
      }

      const seconds = ([start, end]: Range): Range => [start / 1000, end / 1000];
      const some = spots.flatMap((s) => (s.take ? [edit(`${s.start}`, seconds([s.start, s.end]), seconds(s.take))] : []));
      const around = {
        sourceDuration: length / 1000, cuts: spots.filter((s) => !s.take).map((s) => ({ start: s.start / 1000, end: s.end / 1000 })),
        inserts: [...pauses].sort(([a], [b]) => a - b).map(([at, duration]) => ({ at: at / 1000, duration: duration / 1000 })),
      };
      expect(validateReplacements(some, around)).toEqual({ ok: true, edits: some });
      expect(renderedDuration(some, around)).toBe(played.length / 1000);
      expect(played.map((_, k) => mapRenderedToSource(k / 1000, some, around))).toEqual(played);
      played.forEach((point, k) => {
        if (point.kind === "take") expect(mapTakeToRendered(point.editId, point.takeTime, some, around)).toBe(k / 1000);
        // The end of a replacement is the end of its take, which a pause there comes after.
        const afterPause = point.kind === "source" && some.some((e) => e.source.end === point.time) && pauses.has(Math.round(point.time * 1000));
        if (point.kind === "source" && !afterPause) expect(mapSourceToRendered(point.time, some, around)).toBe(k / 1000);
      });
      for (const { start, end } of spots) {
        for (let t = start + 1; t < end; t++) expect(mapSourceToRendered(t / 1000, some, around)).toBeNull();
      }
    }
  });
});

describe("migrateLegacySave", () => {
  const legacy = { takeId: "t1", from: 2, to: 4, takeStart: 0.5, takeEnd: 3 };
  it("reads a save with only cuts and added pauses, or from before there were any pauses", () => {
    expect(migrateLegacySave({ cuts: [{ start: 5.0004, end: 6 }, { start: 1, end: 1.9996 }], inserts: [{ at: 7, duration: 1 }, { at: 3.0004, duration: 0.5004 }] }))
      .toEqual({ ok: true, save: { version: 1, edits: [], cuts: [{ start: 1, end: 2 }, { start: 5, end: 6 }], inserts: [{ at: 3, duration: 0.5 }, { at: 7, duration: 1 }] } });
    expect(migrateLegacySave({ cuts: [{ start: 1, end: 2 }] })).toEqual({ ok: true, save: { version: 1, edits: [], cuts: [{ start: 1, end: 2 }], inserts: [] } });
    expect(migrateLegacySave({ cuts: [], inserts: [] })).toEqual({ ok: true, save: { version: 1, edits: [], cuts: [], inserts: [] } });
  });
  it("turns replacements saved without a version into version 1 edits", () => {
    expect(migrateLegacySave({ replacements: [{ ...legacy, id: "b", from: 6.0004, to: 7 }, { ...legacy, id: "a" }], cuts: [{ start: 1, end: 2 }] })).toEqual({ ok: true, save: {
      version: 1,
      edits: [
        { version: 1, id: "a", takeId: "t1", source: { start: 2, end: 4 }, take: { start: 0.5, end: 3 } },
        { version: 1, id: "b", takeId: "t1", source: { start: 6, end: 7 }, take: { start: 0.5, end: 3 } },
      ],
      cuts: [{ start: 1, end: 2 }], inserts: [],
    } });
  });
  it("names replacements saved without an id the same way on every load, and unlike the others", () => {
    const save = { replacements: [legacy, { ...legacy, id: "legacy-1", from: 5, to: 6 }, { ...legacy, id: "", from: 7, to: 8 }, { ...legacy, id: null, from: 8, to: 9 }] };
    const ids = () => { const result = migrateLegacySave(save); return result.ok && result.save.edits.map((e) => e.id); };
    expect(ids()).toEqual(["legacy-2", "legacy-1", "legacy-3", "legacy-4"]);
    expect(ids()).toEqual(ids());
  });
  it("passes a version 1 save through normalized, and a normalized one through unchanged", () => {
    const raw = { version: 1, edits: [edit("b", [6, 7.0004]), edit("a", [2.0004, 4])], cuts: [{ start: 8, end: 9.0004 }], inserts: [{ at: 1.0004, duration: 0.5 }] };
    const result = migrateLegacySave(freeze(raw));
    expect(result).toEqual({ ok: true, save: { version: 1, edits: [edit("a", [2, 4]), edit("b", [6, 7])], cuts: [{ start: 8, end: 9 }], inserts: [{ at: 1, duration: 0.5 }] } });
    expect(result.ok && migrateLegacySave(JSON.parse(JSON.stringify(result.save)))).toEqual(result);
  });
  it("refuses anything else", () => {
    const others = [
      undefined, null, 1, "{}", true, [], [{ start: 1, end: 2 }], {}, { filename: "a.wav" }, { version: 1 }, { version: 1, replacements: [legacy] },
      { edits: [], cuts: [], inserts: [] }, { cuts: null }, { cuts: {}, inserts: [] }, { cuts: [], inserts: "none" }, { replacements: {} }, { replacements: null, cuts: [] },
      { cuts: [{ start: 1, end: Infinity }] }, { cuts: [null] }, { cuts: [], inserts: [{ at: 1, duration: 0 }] }, { cuts: [], inserts: [{ at: 1, duration: Infinity }] },
    ];
    for (const other of others) {
      const result = migrateLegacySave(other);
      expect(result.ok, JSON.stringify(other)).toBe(false);
      expect(!result.ok && result.errors.every((e) => e.code && e.message)).toBe(true);
    }
    expect(outcome(migrateLegacySave({ version: 2, edits: [], cuts: [], inserts: [] }))).toEqual(["unsupported-version"]);
  });
  it("refuses a save with an entry it cannot read, and says which", () => {
    expect(migrateLegacySave({ cuts: [{ start: 1, end: 2 }, { start: 4, end: 3 }], inserts: [{ at: -1, duration: 1 }] })).toEqual({ ok: false, errors: [
      { code: "malformed", message: "cuts[1] must have 0 <= start < end, in seconds." },
      { code: "malformed", message: "inserts[0] must have a time of 0 or later and a length above 0, in seconds." },
    ] });
    expect(migrateLegacySave({ replacements: [legacy, { ...legacy, id: "b", to: 1 }] })).toMatchObject({ ok: false, errors: [{ code: "invalid-interval", editId: "b" }] });
    expect(outcome(migrateLegacySave({ replacements: [{ ...legacy, takeId: undefined }, null] }))).toEqual(["malformed", "malformed", "invalid-interval", "invalid-interval"]);
    expect(outcome(migrateLegacySave({ version: 1, edits: [{ ...edit("a", [2, 4]), version: 3 }], cuts: [], inserts: [] }))).toEqual(["unsupported-version"]);
  });
  it("leaves out a cut that rounding makes empty rather than refuse the save", () => {
    expect(migrateLegacySave({ cuts: [{ start: 1.0001, end: 1.0004 }, { start: 2, end: 3 }] })).toMatchObject({ ok: true, save: { cuts: [{ start: 2, end: 3 }] } });
  });
  it("opens a save with a conflict in it, for validateReplacements to explain", () => {
    const result = migrateLegacySave({ replacements: [{ ...legacy, id: "a" }, { ...legacy, id: "b", from: 3, to: 5 }], cuts: [{ start: 1, end: 2.5 }], inserts: [] });
    if (!result.ok) throw new Error("refused");
    expect(outcome(validateReplacements(result.save.edits, { sourceDuration: 10, ...result.save }))).toEqual(["cut-intersection", "overlap"]);
  });
});
