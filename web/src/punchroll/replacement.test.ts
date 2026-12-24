import { describe, expect, it } from "vitest";
import type { Cut, Insert } from "../api/types";
import { editedDuration, nextPlayableTime, toEditedTime, toOriginalTime } from "../transcript/cuts";
import {
  createReplacement, mapRenderedToSource, mapSourceToRendered, mapTakeToRendered, migrateLegacySave, renderedDuration, validateReplacements,
  type RenderedPoint, type ReplacementContext, type ReplacementEdit, type ReplacementError,
} from "./replacement";

/** Replaces start..end of the recording with from..to of a take. */
const edit = (id: string, start: number, end: number, from = 0, to = 1): ReplacementEdit =>
  ({ version: 1, id, takeId: `take-${id}`, source: { start, end }, take: { start: from, end: to } });
const errorsOf = (result: { ok: true } | { ok: false; errors: ReplacementError[] }) => (result.ok ? [] : result.errors);
const codes = (result: Parameters<typeof errorsOf>[0]) => errorsOf(result).map((error) => error.code);

/** A repeatable random number source, and a whole number below n from it. */
const seeded = (seed: number) => () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const below = (random: () => number, n: number) => Math.floor(random() * n);

/** What neither a caller nor a save should hand in. */
const JUNK: unknown[] = [
  null, undefined, 5, NaN, "x", true, 10n, Symbol("x"), () => 1, {}, [[]], { version: 1 },
  { version: 1, id: "a", takeId: "t", source: null, take: 3 },
  { version: 1, id: {}, takeId: [], source: { start: "0", end: 10n }, take: [0, 1] },
];

describe("createReplacement", () => {
  const input = { id: "a", takeId: "take-1", source: { start: 2, end: 4 }, take: { start: 0.5, end: 4 } };

  it("points an interval of the recording at part of a take, as version 1", () => {
    expect(createReplacement(input)).toEqual({ ok: true, edit: { version: 1, ...input } });
  });
  it("rounds times to the millisecond, a hair below zero included", () => {
    expect(createReplacement({ ...input, source: { start: 0.1 + 0.2, end: 1.99951 }, take: { start: -0.0002, end: 1.0004 } }))
      .toEqual({ ok: true, edit: { version: 1, id: "a", takeId: "take-1", source: { start: 0.3, end: 2 }, take: { start: 0, end: 1 } } });
  });
  it("refuses an interval that is not finite, is negative or has no length, in the recording and in the take", () => {
    const bad = [
      { start: NaN, end: 1 }, { start: 0, end: NaN }, { start: 0, end: Infinity }, { start: -Infinity, end: 1 }, { start: 0, end: 1e308 },
      { start: -1, end: 1 }, { start: 1, end: 1 }, { start: 2, end: 1 }, { start: 1.0001, end: 1.0004 }, // the last: none once rounded
    ];
    for (const interval of bad) {
      expect(errorsOf(createReplacement({ ...input, source: interval }))).toMatchObject([{ code: "invalid-interval", editId: "a" }]);
      expect(errorsOf(createReplacement({ ...input, take: interval }))).toMatchObject([{ code: "invalid-interval", editId: "a" }]);
      expect(codes(createReplacement({ ...input, source: interval, take: interval }))).toEqual(["invalid-interval", "invalid-interval"]);
    }
  });
  it("refuses a replacement without an id or without a take", () => {
    expect(codes(createReplacement({ ...input, id: "" }))).toEqual(["invalid-id"]);
    expect(codes(createReplacement({ ...input, takeId: "" }))).toEqual(["invalid-id"]);
  });
});

describe("validateReplacements", () => {
  const ctx: ReplacementContext = { sourceDuration: 10 };

  it("returns them sorted by where they start and rounded, and leaves its input alone", () => {
    const edits = [edit("b", 5.0004, 6, 0.1 + 0.2, 1), edit("a", 1, 2.9996)];
    const context = { ...ctx, cuts: [{ start: 7, end: 8 }, { start: 3, end: 4 }], inserts: [{ at: 9, duration: 1 }] };
    const before = structuredClone({ edits, context });
    const result = validateReplacements(edits, context);
    expect(result).toEqual({ ok: true, edits: [edit("a", 1, 3), edit("b", 5, 6, 0.3, 1)] });
    expect({ edits, context }).toEqual(before);
    if (result.ok) result.edits[0]!.source.start = 0; // a copy, not the caller's
    expect(edits).toEqual(before.edits);
    expect(validateReplacements([], ctx)).toEqual({ ok: true, edits: [] });
  });
  it("lets replacements share an edge, also when they do only to the millisecond", () => {
    expect(validateReplacements([edit("a", 1, 2), edit("b", 2, 3), edit("c", 3, 4)], ctx).ok).toBe(true);
    expect(validateReplacements([edit("a", 1, 2.0004), edit("b", 2.0001, 3)], ctx))
      .toEqual({ ok: true, edits: [edit("a", 1, 2), edit("b", 2, 3)] });
    expect(codes(validateReplacements([edit("a", 1, 2.0006), edit("b", 2.0004, 3)], ctx))).toEqual(["overlap"]); // 2.001 and 2
  });
  it("refuses replacements that overlap, next to each other or not", () => {
    expect(errorsOf(validateReplacements([edit("b", 2, 4), edit("a", 1, 3)], ctx))).toMatchObject([{ code: "overlap", editId: "b" }]);
    expect(codes(validateReplacements([edit("a", 1, 3), edit("b", 1, 3)], ctx))).toEqual(["overlap"]);
    // b and c do not overlap, but both are inside a.
    expect(errorsOf(validateReplacements([edit("a", 1, 9), edit("b", 2, 3), edit("c", 5, 6)], ctx)).map((e) => [e.code, e.editId]))
      .toEqual([["overlap", "b"], ["overlap", "c"]]);
  });
  it("refuses a cut that overlaps a replacement and allows one that touches it", () => {
    const withCut = (start: number, end: number) => codes(validateReplacements([edit("a", 2, 4)], { ...ctx, cuts: [{ start, end }] }));
    for (const [start, end] of [[2.5, 3], [1, 2.001], [3.999, 5], [2, 4], [1, 5], [-1, 3], [3, Infinity]] as const) {
      expect(withCut(start, end)).toEqual(["cut-intersection"]);
    }
    for (const [start, end] of [[1, 2], [4, 5], [6, 7]] as const) expect(withCut(start, end)).toEqual([]);
    expect([withCut(1, 2.0004), withCut(3.9996, 5), withCut(3, 3)]).toEqual([[], [], []]); // touching, or no cut at all, once rounded
  });
  it("refuses an added pause inside a replacement and allows one at either edge", () => {
    const withPause = (at: number) => codes(validateReplacements([edit("a", 2, 4)], { ...ctx, inserts: [{ at, duration: 0.5 }] }));
    expect([2.001, 3, 3.999].map(withPause)).toEqual([["insert-intersection"], ["insert-intersection"], ["insert-intersection"]]);
    expect([1, 2, 2.0004, 3.9996, 4, 5].map(withPause)).toEqual([[], [], [], [], [], []]);
  });
  it("refuses one that runs past the end of the recording, compared to the millisecond", () => {
    const within = (end: number, sourceDuration: number) => codes(validateReplacements([edit("a", 2, end)], { sourceDuration }));
    expect([within(10, 10), within(9.9998, 9.9998), within(10, 9.9996)]).toEqual([[], [], []]);
    expect([within(10.001, 10), within(12, 10), within(4, 3)]).toEqual([["out-of-bounds"], ["out-of-bounds"], ["out-of-bounds"]]);
    // A media element's duration before its audio has loaded.
    expect(errorsOf(validateReplacements([edit("a", 2, 4)], { sourceDuration: NaN })))
      .toMatchObject([{ code: "out-of-bounds", message: expect.stringContaining("not known") }]);
  });
  it("refuses a repeated id and any version but 1", () => {
    expect(errorsOf(validateReplacements([edit("a", 1, 2), edit("a", 3, 4)], ctx))).toMatchObject([{ code: "duplicate-id", editId: "a" }]);
    for (const version of [2, 0, "1", undefined]) {
      expect(errorsOf(validateReplacements([{ ...edit("a", 1, 2), version } as never], ctx))).toMatchObject([{ code: "unsupported-version", editId: "a" }]);
    }
  });
  it("reports everything that is wrong at once, saying where and what to do about it", () => {
    const errors = errorsOf(validateReplacements([edit("a", 2, 4), edit("b", 3, 5), edit("c", 62.5, 70), edit("d", 6, 5)],
      { sourceDuration: 65, cuts: [{ start: 4.5, end: 6 }], inserts: [{ at: 2.5, duration: 1 }] }));
    expect(errors.map((e) => [e.editId, e.code])).toEqual([
      ["d", "invalid-interval"], ["a", "insert-intersection"], ["b", "overlap"], ["b", "cut-intersection"], ["c", "out-of-bounds"],
    ]);
    const message = (code: string) => errors.find((e) => e.code === code)!.message;
    expect(message("insert-intersection")).toMatch(/0:02\.000–0:04\.000 .* 0:02\.500.*Remove the pause, or/);
    expect(message("overlap")).toMatch(/0:03\.000–0:05\.000 .* 0:02\.000–0:04\.000.*Remove or shorten/);
    expect(message("cut-intersection")).toMatch(/0:03\.000–0:05\.000 .* 0:04\.500–0:06\.000.*Restore the cut, or/);
    expect(message("out-of-bounds")).toMatch(/1:02\.500–1:10\.000 .*ends at 1:05\.000 or earlier/);
  });
  it("never throws, whatever it is given", () => {
    for (const junk of JUNK) {
      expect(createReplacement(junk as never).ok).toBe(false);
      expect(validateReplacements([junk] as never, ctx).ok).toBe(false);
      if (!Array.isArray(junk)) expect(validateReplacements(junk as never, ctx).ok).toBe(false);
      expect(validateReplacements([edit("a", 1, 2)], junk as never).ok).toBe(false); // no length to check against
      expect(validateReplacements([edit("a", 1, 2)], { ...ctx, cuts: junk, inserts: junk } as never).ok).toBe(true);
      expect(validateReplacements([edit("a", 1, 2)], { ...ctx, cuts: [junk], inserts: [junk] } as never).ok).toBe(true);
    }
  });
});

describe("mapping times", () => {
  // One of everything. `a` puts 3.5 s of its take in place of 2 s and `b` half a second in place of 1 s;
  // 6-7 is cut, and a pause of 0.5 s is added at 5.
  //   source    0    2=====4    5    6xxxxx7    8=====9    10
  //   rendered  0    2    5.5  6.5|7     8      9    9.5   10.5
  const edits = [edit("a", 2, 4, 1, 4.5), edit("b", 8, 9, 0.25, 0.75)];
  const ctx: ReplacementContext = { sourceDuration: 10, cuts: [{ start: 6, end: 7 }], inserts: [{ at: 5, duration: 0.5 }] };
  const take = (editId: string, takeTime: number): RenderedPoint => ({ kind: "take", editId, takeId: `take-${editId}`, takeTime });
  const source = (time: number): RenderedPoint => ({ kind: "source", time });
  const pause = (at: number, offset: number): RenderedPoint => ({ kind: "insert", at, offset });

  it("moves what follows by the difference between a replaced interval and its take", () => {
    expect(validateReplacements(edits, ctx)).toEqual({ ok: true, edits });
    expect(renderedDuration(edits, ctx)).toBe(10.5);
    expect(renderedDuration([edits[0]!], { sourceDuration: 10 })).toBe(11.5);
    expect(renderedDuration([edits[1]!], { sourceDuration: 10 })).toBe(9.5);
  });
  it("takes source time to rendered time, the edges of a replacement to those of its take", () => {
    const expected = [[0, 0], [1.5, 1.5], [2, 2], [4, 5.5], [4.5, 6], [5, 7], [6, 8], [7, 8], [7.5, 8.5], [8, 9], [9, 9.5], [10, 10.5]];
    expect(expected.map(([time]) => [time, mapSourceToRendered(time!, edits, ctx)])).toEqual(expected);
  });
  it("has no rendered time inside a cut or a replaced interval, or outside the recording", () => {
    for (const time of [2.0002, 3, 3.9998, 6.0002, 6.5, 6.9998, 8.5, -0.001, 10.001, NaN]) expect(mapSourceToRendered(time, edits, ctx)).toBeNull();
  });
  it("takes rendered time to what plays from there on, and the very end to the end of the source", () => {
    const expected: [number, RenderedPoint][] = [
      [0, source(0)], [1.5, source(1.5)], [2, take("a", 1)], [3, take("a", 2)], [5.499, take("a", 4.499)], [5.5, source(4)], [6.5, pause(5, 0)],
      [6.75, pause(5, 0.25)], [7, source(5)], [8, source(7)], [9, take("b", 0.25)], [9.25, take("b", 0.5)], [9.5, source(9)], [10.5, source(10)],
    ];
    expect(expected.map(([time]) => [time, mapRenderedToSource(time, edits, ctx)])).toEqual(expected);
    for (const time of [-0.001, 10.501, NaN]) expect(mapRenderedToSource(time, edits, ctx)).toBeNull();
  });
  it("takes take time to rendered time within the trim, both its ends included", () => {
    expect([1, 2, 4.5].map((time) => mapTakeToRendered("a", time, edits, ctx))).toEqual([2, 3, 5.5]);
    expect([0.25, 0.75].map((time) => mapTakeToRendered("b", time, edits, ctx))).toEqual([9, 9.5]);
    for (const time of [0.999, 4.501, NaN]) expect(mapTakeToRendered("a", time, edits, ctx)).toBeNull();
    expect(mapTakeToRendered("take-a", 2, edits, ctx)).toBeNull(); // the id of the edit counts, not of the take
  });
  it("plays replacements that meet one after the other", () => {
    const pair = [edit("a", 2, 4, 0, 1), edit("b", 4, 6, 0, 3.5)]; // rendered 2-3 and 3-6.5
    const plain = { sourceDuration: 10 };
    expect(renderedDuration(pair, plain)).toBe(10.5);
    expect([2, 4, 6].map((time) => mapSourceToRendered(time, pair, plain))).toEqual([2, 3, 6.5]);
    expect([2.999, 3, 6.5].map((time) => mapRenderedToSource(time, pair, plain))).toEqual([take("a", 0.999), take("b", 0), source(6)]);
    // With a pause where they meet, that place is the start of the second one.
    const paused = { ...plain, inserts: [{ at: 4, duration: 0.5 }] };
    expect(mapSourceToRendered(4, pair, paused)).toBe(3.5);
    expect(mapTakeToRendered("a", 1, pair, paused)).toBe(3);
    expect([3, 3.25, 3.5].map((time) => mapRenderedToSource(time, pair, paused))).toEqual([pause(4, 0), pause(4, 0.25), take("b", 0)]);
  });
  it("plays a pause at the start of a replacement before the take and one at its end after it", () => {
    const paused = { sourceDuration: 10, inserts: [{ at: 2, duration: 0.5 }, { at: 4, duration: 0.25 }] };
    const one = [edits[0]!]; // pause 2-2.5, take 2.5-6, pause 6-6.25
    expect([2, 4, 4.5].map((time) => mapSourceToRendered(time, one, paused))).toEqual([2.5, 6, 6.75]);
    expect([2, 2.5, 6, 6.25].map((time) => mapRenderedToSource(time, one, paused))).toEqual([pause(2, 0), take("a", 1), pause(4, 0), source(4)]);
  });
  it("can replace the start, the end or all of a recording", () => {
    const all = [edit("a", 0, 10, 2, 5)];
    expect(renderedDuration(all, { sourceDuration: 10 })).toBe(3);
    expect([0, 5, 10].map((time) => mapSourceToRendered(time, all, { sourceDuration: 10 }))).toEqual([0, null, 3]);
    expect([0, 3].map((time) => mapRenderedToSource(time, all, { sourceDuration: 10 }))).toEqual([take("a", 2), source(10)]);
  });
  it("plays nothing twice where a replacement and a cut meet only to the millisecond", () => {
    const context = { sourceDuration: 10, cuts: [{ start: 1.9996, end: 3 }] };
    const result = validateReplacements([edit("a", 1, 2.0004)], context);
    expect(result).toEqual({ ok: true, edits: [edit("a", 1, 2)] });
    if (!result.ok) return;
    expect(renderedDuration(result.edits, context)).toBe(9);
    expect([1, 2, 3, 10].map((time) => mapSourceToRendered(time, result.edits, context))).toEqual([1, 2, 2, 9]);
  });
  it("does not round times between milliseconds, so one a hair before an edge stays before it", () => {
    for (const [edge, place] of [[2, 2], [6, 8], [8, 9]] as const) { // where a, the cut and b start
      const before = mapSourceToRendered(edge - 1e-12, edits, ctx)!;
      expect(before).toBeLessThan(place);
      expect(mapRenderedToSource(before, edits, ctx)).toEqual(source(expect.closeTo(edge, 9)));
    }
    expect(mapRenderedToSource(5.5 - 1e-12, edits, ctx)).toEqual(take("a", expect.closeTo(4.5, 9)));
    expect(mapSourceToRendered(4.56789, edits, ctx)).toBeCloseTo(6.06789, 12);
  });
  it("keeps the length of a recording that is no whole number of milliseconds", () => {
    const random = seeded(3);
    for (let n = 0; n < 100; n++) {
      const sourceDuration = 10 + random() * 5000;
      const context = { ...ctx, sourceDuration };
      const total = renderedDuration(edits, context);
      expect(total).toBeCloseTo(sourceDuration + 0.5, 9);
      expect(mapSourceToRendered(sourceDuration, edits, context)).toBe(total);
      expect(mapRenderedToSource(total, edits, context)).toEqual(source(sourceDuration));
    }
    expect(renderedDuration([], { sourceDuration: 183.27836 })).toBe(183.27836);
    // Replaced to its end, which rounds up to just past it.
    const result = validateReplacements([edit("a", 180, 183.2798, 0, 2)], { sourceDuration: 183.2798 });
    expect(result).toEqual({ ok: true, edits: [edit("a", 180, 183.28, 0, 2)] });
    if (result.ok) expect(mapSourceToRendered(183.2798, result.edits, { sourceDuration: 183.2798 })).toBe(182);
  });

  /** The same rendering done the slow, obvious way: what plays in every millisecond of the result. */
  function play(set: readonly ReplacementEdit[], { sourceDuration, cuts = [], inserts = [] }: ReplacementContext): RenderedPoint[] {
    const ms = (time: number) => Math.round(time * 1000);
    const played: RenderedPoint[] = [];
    for (let t = 0; t <= ms(sourceDuration); t++) {
      const pauses = cuts.some((c) => ms(c.start) < t && t < ms(c.end)) ? [] : inserts.filter((i) => ms(i.at) === t);
      for (const { duration } of pauses) for (let o = 0; o < ms(duration); o++) played.push(pause(t / 1000, o / 1000));
      if (t === ms(sourceDuration) || cuts.some((c) => ms(c.start) <= t && t < ms(c.end))) continue;
      const replaced = set.find((e) => ms(e.source.start) <= t && t < ms(e.source.end));
      if (!replaced) played.push(source(t / 1000));
      else if (ms(replaced.source.start) === t) {
        for (let o = ms(replaced.take.start); o < ms(replaced.take.end); o++) played.push(take(replaced.id, o / 1000));
      }
    }
    return played;
  }
  it("agrees with playing it back a millisecond at a time, for random sets in any order", () => {
    const random = seeded(19);
    for (let n = 0; n < 100; n++) {
      // A row of kept, cut and replaced stretches that touch, with pauses on their edges and inside kept and cut ones.
      const set: ReplacementEdit[] = [];
      const cuts: Cut[] = [];
      const pauses = new Map<number, number>();
      let end = 0;
      for (let k = 1 + below(random, 8); k > 0; k--) {
        const start = end;
        end += 1 + below(random, 12);
        const kind = (["keep", "cut", "replace"] as const)[below(random, 3)]!;
        const from = below(random, 5000);
        if (kind === "cut") cuts.push({ start: start / 1000, end: end / 1000 });
        if (kind === "replace") set.unshift(edit(`r${start}`, start / 1000, end / 1000, from / 1000, (from + 1 + below(random, 20)) / 1000));
        else if (random() < 0.4) pauses.set(start + below(random, end - start), 1 + below(random, 6));
        if (random() < 0.4) pauses.set(end, 1 + below(random, 6));
      }
      const inserts: Insert[] = [...pauses].map(([at, duration]) => ({ at: at / 1000, duration: duration / 1000 }));
      const context = { sourceDuration: end / 1000, cuts: [...cuts].reverse(), inserts: [...inserts].reverse() };
      expect(codes(validateReplacements(set, context))).toEqual([]);

      const played = play(set, context);
      expect(renderedDuration(set, context)).toBe(played.length / 1000);
      expect(played.map((_, i) => mapRenderedToSource(i / 1000, set, context))).toEqual(played);
      played.forEach((point, i) => {
        if (point.kind === "take") expect(mapTakeToRendered(point.editId, point.takeTime, set, context)).toBe(i / 1000);
      });

      // Source time the other way: what cuts and pauses alone make of it, moved by the takes before it.
      for (let t = 0; t <= end; t++) {
        const time = t / 1000;
        const got = mapSourceToRendered(time, set, context);
        const starts = set.find((e) => e.source.start === time);
        const ends = set.find((e) => e.source.end === time);
        if ([...cuts, ...set.map((e) => e.source)].some((r) => time > r.start && time < r.end)) expect(got).toBeNull();
        else if (starts) expect(got).toBe(mapTakeToRendered(starts.id, starts.take.start, set, context));
        else if (ends) expect(got).toBe(mapTakeToRendered(ends.id, ends.take.end, set, context));
        else {
          let expected = toEditedTime(cuts, time, inserts);
          for (const e of set) if (e.source.end <= time) expected += e.take.end - e.take.start - (e.source.end - e.source.start);
          expect(got).toBe(Math.round(expected * 1000) / 1000);
        }
      }
    }
  });
});

describe("without replacements", () => {
  it("times map as cuts and added pauses always have", () => {
    const random = seeded(7);
    for (let n = 0; n < 100; n++) {
      // Cuts that touch, pauses inside them and on their edges, at the start and at the end.
      const cuts: Cut[] = [];
      const inserts: Insert[] = [];
      let end = 0;
      for (let k = 1 + below(random, 8); k > 0; k--) {
        const start = end;
        end += (1 + below(random, 8)) / 4;
        if (random() < 0.5) cuts.push({ start, end });
        if (random() < 0.4) inserts.push({ at: start, duration: (1 + below(random, 4)) / 4 });
        if (random() < 0.4) inserts.push({ at: (start + end) / 2, duration: 0.5 });
      }
      const ctx = { sourceDuration: end, cuts, inserts };
      const total = renderedDuration([], ctx);
      expect(total).toBe(editedDuration(cuts, end, inserts));
      for (let time = 0; time <= end; time += 0.0625) {
        const cut = cuts.some((c) => time > c.start && time < c.end);
        expect(mapSourceToRendered(time, [], ctx)).toBe(cut ? null : toEditedTime(cuts, time, inserts));
      }
      for (let time = 0; time < total; time += 0.0625) {
        const point = mapRenderedToSource(time, [], ctx)!;
        const at = point.kind === "source" ? point.time : point.kind === "insert" ? point.at : NaN;
        // The same place; where a cut was, toOriginalTime may give either side of it.
        expect(nextPlayableTime(cuts, at)).toBe(nextPlayableTime(cuts, toOriginalTime(cuts, time, inserts)));
        if (point.kind === "source") expect(at).toBe(nextPlayableTime(cuts, at)); // here it is always the side that plays
      }
    }
  });
  it("a pause where a cut starts gives way to the audio after the cut, not to the audio removed", () => {
    const ctx = { sourceDuration: 10, cuts: [{ start: 1, end: 2 }], inserts: [{ at: 1, duration: 0.5 }] };
    expect([1, 2].map((time) => mapSourceToRendered(time, [], ctx))).toEqual([1.5, 1.5]);
    expect(mapRenderedToSource(1.25, [], ctx)).toEqual({ kind: "insert", at: 1, offset: 0.25 });
    expect(mapRenderedToSource(1.5, [], ctx)).toEqual({ kind: "source", time: 2 }); // toOriginalTime says 1
  });
  it("a time that rounding put just short of an added pause still comes after it", () => {
    const ctx = { sourceDuration: 10, inserts: [{ at: 3, duration: 0.5 }] };
    expect([2.999, 2.9998, 3, 3.0002].map((time) => mapSourceToRendered(time, [], ctx))).toEqual([2.999, 3.5, 3.5, 3.5002]);
    expect(toEditedTime([], 2.9998, ctx.inserts)).toBeCloseTo(3.5, 3);
  });
  it("cuts and pauses past the end of the recording do not count, as before", () => {
    const ctx = { sourceDuration: 4.5, cuts: [{ start: 1, end: 2 }, { start: 4, end: 5 }, { start: 7, end: 8 }], inserts: [{ at: 6, duration: 1 }] };
    expect(renderedDuration([], ctx)).toBe(editedDuration(ctx.cuts, 4.5, ctx.inserts));
    expect(mapSourceToRendered(4.5, [], ctx)).toBe(3);
    expect(mapRenderedToSource(3, [], ctx)).toEqual({ kind: "source", time: 4.5 });
    // One at the end does, also when rounding put it just past it.
    const last = { sourceDuration: 4.4998, inserts: [{ at: 4.5, duration: 1 }] };
    expect(renderedDuration([], last)).toBe(5.4998);
    expect(editedDuration([], 4.4998, last.inserts)).toBeCloseTo(5.4998, 9);
  });
});

describe("migrateLegacySave", () => {
  const cuts = [{ start: 5, end: 6 }];
  const inserts = [{ at: 8, duration: 0.5 }];

  it("reads cuts and inserts from before there were replacements, or cuts alone from before there were inserts", () => {
    expect(migrateLegacySave({ cuts, inserts })).toEqual({ ok: true, save: { version: 1, edits: [], cuts, inserts } });
    expect(migrateLegacySave({ cuts })).toEqual({ ok: true, save: { version: 1, edits: [], cuts, inserts: [] } });
    expect(migrateLegacySave({ cuts: [], inserts: [] })).toEqual({ ok: true, save: { version: 1, edits: [], cuts: [], inserts: [] } });
  });
  it("reads replacements from before they had a version, sorted and rounded", () => {
    const replacements = [
      { id: "b", takeId: "take-b", from: 3, to: 4.0004, takeStart: 0.1 + 0.2, takeEnd: 1 },
      { id: "a", takeId: "take-a", from: 1, to: 2, takeStart: 0, takeEnd: 2.5 },
    ];
    const edits = [edit("a", 1, 2, 0, 2.5), edit("b", 3, 4, 0.3, 1)];
    expect(migrateLegacySave({ replacements })).toEqual({ ok: true, save: { version: 1, edits, cuts: [], inserts: [] } });
    expect(migrateLegacySave({ replacements, cuts, inserts })).toMatchObject({ ok: true, save: { cuts, inserts } });
  });
  it("gives replacements without an id one that stays the same and is not taken", () => {
    const item = (from: number, id?: string | null) => ({ id, takeId: "t", from, to: from + 1, takeStart: 0, takeEnd: 1 });
    const legacy = { replacements: [item(1), item(2, "legacy-2"), item(3, ""), item(4, null)] };
    const ids = (result: ReturnType<typeof migrateLegacySave>) => (result.ok ? result.save.edits.map((e) => e.id) : []);
    expect(ids(migrateLegacySave(legacy))).toEqual(["legacy-1", "legacy-2", "legacy-3", "legacy-4"]);
    expect(migrateLegacySave(structuredClone(legacy))).toEqual(migrateLegacySave(legacy));
  });
  it("passes a version 1 save through, normalized, and gives the same back when that is loaded again", () => {
    const messy = {
      version: 1,
      edits: [edit("b", 3.0004, 4), edit("a", 1, 2)],
      cuts: [{ start: 9, end: 9.5 }, { start: 5, end: 6.0001 }, { start: 7.0001, end: 7.0003 }], // nothing is left of the last
      inserts: [{ at: 8.0004, duration: 0.5 }, { at: 0, duration: 1 }],
    };
    const save = {
      version: 1,
      edits: [edit("a", 1, 2), edit("b", 3, 4)],
      cuts: [{ start: 5, end: 6 }, { start: 9, end: 9.5 }],
      inserts: [{ at: 0, duration: 1 }, { at: 8, duration: 0.5 }],
    };
    const before = structuredClone(messy);
    expect(migrateLegacySave(messy)).toEqual({ ok: true, save });
    expect(messy).toEqual(before);
    expect(migrateLegacySave(JSON.parse(JSON.stringify(save)))).toEqual({ ok: true, save });
  });
  it("refuses replacements that conflict or cannot be read, with the reasons", () => {
    const item = { id: "a", takeId: "t", from: 1, to: 3, takeStart: 0, takeEnd: 1 };
    expect(codes(migrateLegacySave({ replacements: [item, { ...item, id: "b", from: 2, to: 5.5 }], cuts }))).toEqual(["overlap", "cut-intersection"]);
    expect(codes(migrateLegacySave({ replacements: [{ ...item, to: 1 }, { ...item, takeId: undefined }, null] })))
      .toEqual(["invalid-interval", "invalid-id", "invalid-id", "invalid-interval", "invalid-interval"]);
    expect(codes(migrateLegacySave({ version: 1, edits: [{ ...edit("a", 1, 2), version: 2 }] }))).toEqual(["unsupported-version"]);
    // The length of the recording is not in a save, so its end is not checked here.
    expect(migrateLegacySave({ replacements: [{ ...item, to: 1e6 }] }).ok).toBe(true);
  });
  it("refuses anything that is not a save, or that it would have to drop part of", () => {
    for (const junk of [...JUNK, [], cuts, { inserts }, { cuts: null }, { replacements: {} }, { edits: [], cuts, inserts }]) {
      const errors = errorsOf(migrateLegacySave(junk));
      expect(errors.length).toBeGreaterThan(0);
      for (const { message } of errors) expect(message).toMatch(/\w/);
    }
    expect(codes(migrateLegacySave({ version: 2, edits: [], cuts, inserts }))).toEqual(["unsupported-version"]);
    const broken = { cuts: [cuts[0], { start: 2, end: 1 }, { start: 2, end: 2 }, { start: -1, end: 1 }, { start: 0, end: 1e308 }], inserts: [{ at: 1 }] };
    expect(errorsOf(migrateLegacySave(broken)).map((e) => [e.code, e.message.split(" ")[0]])).toEqual([
      ["invalid-save", "cuts[1]"], ["invalid-save", "cuts[2]"], ["invalid-save", "cuts[3]"], ["invalid-save", "cuts[4]"], ["invalid-save", "inserts[0]"],
    ]);
  });
});
