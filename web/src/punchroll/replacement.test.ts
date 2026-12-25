// Replacements: making and checking them, mapping times between the source, the takes and the edited
// audio in both directions, and loading saves from before they had versions.
import { describe, expect, it } from "vitest";
import type { Cut, Insert } from "../api/types";
import { nextPlayableTime, toEditedTime, toOriginalTime } from "../transcript/cuts";
import {
  createReplacement, mapRenderedToSource, mapSourceToRendered, mapTakeToRendered, migrateLegacySave, renderedDuration, validateReplacements,
  type RenderedPoint, type ReplacementContext, type ReplacementEdit, type ReplacementError,
} from "./replacement";

/** Replaces source start..end with from..to of the take "take-<id>". */
const edit = (id: string, start: number, end: number, from: number, to: number): ReplacementEdit =>
  ({ version: 1, id, takeId: `take-${id}`, source: { start, end }, take: { start: from, end: to } });
const problems = (result: { ok: true } | { ok: false; errors: ReplacementError[] }) => (result.ok ? [] : result.errors);
const codes = (result: Parameters<typeof problems>[0]) => problems(result).map((e) => e.code);
/** Freezes a value all the way down, so changing it throws. */
function frozen<T>(value: T): T {
  if (typeof value === "object" && value !== null) Object.values(Object.freeze(value)).forEach(frozen);
  return value;
}
const source = (time: number): RenderedPoint => ({ kind: "source", time });
const insert = (at: number, offset: number): RenderedPoint => ({ kind: "insert", at, offset });
const take = (id: string, takeTime: number): RenderedPoint => ({ kind: "take", editId: id, takeId: `take-${id}`, takeTime });

describe("createReplacement", () => {
  it("makes a version 1 edit with its times rounded to milliseconds", () => {
    const input = frozen({ id: "a", takeId: "t", source: { start: 1.0004, end: 2.0006 }, take: { start: 0.12345, end: 3.98765 } });
    expect(createReplacement(input)).toEqual({
      ok: true, edit: { version: 1, id: "a", takeId: "t", source: { start: 1, end: 2.001 }, take: { start: 0.123, end: 3.988 } },
    });
  });
  it("rejects a source or take interval that is not one, naming which", () => {
    const good = { start: 1, end: 2 };
    for (const bad of [{ start: 2, end: 2 }, { start: 3, end: 2 }, { start: -1, end: 2 }, { start: NaN, end: 2 }, { start: 1, end: Infinity }]) {
      for (const input of [{ source: bad, take: good }, { source: good, take: bad }]) {
        const result = createReplacement({ id: "a", takeId: "t", ...input });
        expect(problems(result)).toMatchObject([{ code: "invalid-interval", editId: "a" }]);
        expect(problems(result)[0]!.message).toContain(input.source === bad ? "The part of the recording" : "The part of the take");
      }
    }
    expect(codes(createReplacement({ id: "a", takeId: "t", source: { start: 3, end: 2 }, take: { start: 3, end: 2 } }))).toEqual(["invalid-interval", "invalid-interval"]);
  });
  it("checks the interval after rounding: one that rounds to nothing is empty, one a float error below 0 starts at 0", () => {
    expect(codes(createReplacement({ id: "a", takeId: "t", source: { start: 1.0001, end: 1.0004 }, take: { start: 0, end: 1 } }))).toEqual(["invalid-interval"]);
    const result = createReplacement({ id: "a", takeId: "t", source: { start: 0.3 - 0.1 - 0.2, end: 1 }, take: { start: 0, end: 1 } });
    expect(result).toEqual({ ok: true, edit: { version: 1, id: "a", takeId: "t", source: { start: 0, end: 1 }, take: { start: 0, end: 1 } } });
  });
  it("needs an id and a take", () => {
    const spans = { source: { start: 1, end: 2 }, take: { start: 0, end: 1 } };
    expect(codes(createReplacement({ id: "", takeId: "t", ...spans }))).toEqual(["invalid-id"]);
    expect(codes(createReplacement({ id: "a", takeId: "", ...spans }))).toEqual(["invalid-id"]);
  });
});

describe("validateReplacements", () => {
  const ctx: ReplacementContext = { sourceDuration: 10 };

  it("returns the edits in source order and rounded, and leaves what it was given alone", () => {
    const edits = frozen([edit("b", 5.0004, 6, 0, 2), edit("a", 1, 2.0004, 3.0006, 4)]);
    const result = validateReplacements(edits, frozen({ sourceDuration: 10, cuts: [{ start: 8, end: 9 }, { start: 3, end: 4 }], inserts: [{ at: 7, duration: 1 }] }));
    expect(result).toEqual({ ok: true, edits: [edit("a", 1, 2, 3.001, 4), edit("b", 5, 6, 0, 2)] });
    expect(validateReplacements([], ctx)).toEqual({ ok: true, edits: [] });
  });

  it("allows adjacent spans, also ones that only share an edge once rounded", () => {
    expect(validateReplacements([edit("b", 2, 3, 0, 5), edit("a", 1, 2, 0, 5)], ctx).ok).toBe(true);
    expect(validateReplacements([edit("a", 1, 2.0004, 0, 5), edit("b", 1.9996, 3, 0, 5)], ctx)).toEqual({ ok: true, edits: [edit("a", 1, 2, 0, 5), edit("b", 2, 3, 0, 5)] });
  });
  it("rejects replacements that overlap, by a millisecond or entirely, and says which and what to do", () => {
    const [error, ...rest] = problems(validateReplacements([edit("b", 3, 5, 0, 1), edit("a", 2, 4, 0, 1)], ctx));
    expect(rest).toEqual([]);
    expect(error).toMatchObject({ code: "overlap", editId: "b" });
    expect(error!.message).toBe("The replacement from 0:03.000 to 0:05.000 overlaps the one from 0:02.000 to 0:04.000. "
      + "Remove one of them, or change them so that one starts where the other ends.");
    expect(codes(validateReplacements([edit("a", 1, 2, 0, 1), edit("b", 1.999, 3, 0, 1)], ctx))).toEqual(["overlap"]);
    expect(codes(validateReplacements([edit("a", 1, 2, 0, 1), edit("b", 1, 2, 0, 1)], ctx))).toEqual(["overlap"]);
  });
  it("sees an overlap with a long replacement past a short one inside it", () => {
    const result = validateReplacements([edit("long", 1, 9, 0, 1), edit("x", 2, 3, 0, 1), edit("y", 4, 5, 0, 1)], ctx);
    expect(problems(result).map((e) => [e.code, e.editId])).toEqual([["overlap", "x"], ["overlap", "y"]]);
  });

  it("rejects a cut that overlaps a replacement, whichever is the longer, and allows one that touches it", () => {
    const withCut = (start: number, end: number) => validateReplacements([edit("a", 2, 4, 0, 1)], { sourceDuration: 10, cuts: [{ start, end }] });
    for (const [start, end] of [[1, 2.001], [3.999, 5], [2.5, 3], [1, 5], [2, 4]] as const) expect(codes(withCut(start, end))).toEqual(["cut-intersection"]);
    for (const [start, end] of [[1, 2], [4, 5], [1, 2.0004], [3.9996, 5], [6, 7]] as const) expect(codes(withCut(start, end))).toEqual([]);
    expect(problems(withCut(3, 5))).toEqual([{ code: "cut-intersection", editId: "a",
      message: "The replacement from 0:02.000 to 0:04.000 overlaps the cut from 0:03.000 to 0:05.000. Restore the cut, or replace a part of the recording that only touches it." }]);
  });
  it("rejects an added pause strictly inside a replacement, and allows one at either edge", () => {
    const withPause = (at: number) => validateReplacements([edit("a", 2, 4, 0, 1)], { sourceDuration: 10, inserts: [{ at, duration: 0.5 }] });
    for (const at of [2.001, 3, 3.999]) expect(codes(withPause(at))).toEqual(["insert-intersection"]);
    for (const at of [1, 2, 4, 5, 2.0004, 3.9996]) expect(codes(withPause(at))).toEqual([]);
    expect(problems(withPause(3))).toEqual([{ code: "insert-intersection", editId: "a",
      message: "The replacement from 0:02.000 to 0:04.000 has an added pause inside it, at 0:03.000. Remove the pause, or start or end the replacement there." }]);
  });
  it("rejects one that runs past the end of the recording, whose length is rounded like the edit's", () => {
    const ending = (end: number, sourceDuration: number) => codes(validateReplacements([edit("a", 8, end, 0, 1)], { sourceDuration }));
    expect(ending(10, 10)).toEqual([]);
    expect(ending(10.001, 10)).toEqual(["out-of-bounds"]);
    expect(ending(9.99963, 9.99963)).toEqual([]); // rounds to 10.000, which is no further than its end
    expect(ending(10.0004, 10)).toEqual([]);
    // A length that is not known (the audio is still loading) vouches for nothing, and the message says so.
    const [error] = problems(validateReplacements([edit("a", 8, 9, 0, 1)], { sourceDuration: NaN }));
    expect(error).toMatchObject({ code: "out-of-bounds", editId: "a" });
    expect(error!.message).toContain("length of the recording is not known");
  });
  it("rejects a shared id, another version and a malformed interval", () => {
    expect(problems(validateReplacements([edit("a", 1, 2, 0, 1), edit("a", 3, 4, 0, 1)], ctx))).toMatchObject([{ code: "duplicate-id", editId: "a" }]);
    const newer = { ...edit("a", 1, 2, 0, 1), version: 2 } as unknown as ReplacementEdit;
    expect(problems(validateReplacements([newer], ctx))).toMatchObject([{ code: "unsupported-version", editId: "a" }]);
    expect(codes(validateReplacements([edit("a", 2, 1, 0, 1)], ctx))).toEqual(["invalid-interval"]);
    expect(codes(validateReplacements([edit("a", 1, 2, 0, NaN)], ctx))).toEqual(["invalid-interval"]);
  });
  it("reports everything there is to fix at once, each with a message", () => {
    const result = validateReplacements([edit("a", 1, 4, 0, 1), edit("b", 3, 12, 0, 1), edit("c", 5, 5, 0, 1)],
      { sourceDuration: 10, cuts: [{ start: 1, end: 2 }, { start: 11, end: 12 }], inserts: [{ at: 3.5, duration: 1 }] });
    expect(problems(result).map((e) => [e.code, e.editId])).toEqual([
      ["invalid-interval", "c"], ["cut-intersection", "a"], ["insert-intersection", "a"],
      ["out-of-bounds", "b"], ["overlap", "b"], ["cut-intersection", "b"], ["insert-intersection", "b"],
    ]);
    for (const { message } of problems(result)) expect(message).toMatch(/^[A-Z].+\. .+\.$/); // what is wrong, then what to do
  });
  it("turns down what it cannot check instead of throwing", () => {
    for (const junk of [null, undefined, 3, "a", [], {}, { version: 1 }, { version: 1, id: "a", takeId: "t" },
      { version: 1, id: "a", takeId: "t", source: null, take: 4 }, { ...edit("a", 1, 2, 0, 1), source: { start: "1", end: "2" } }]) {
      expect(problems(validateReplacements([junk as unknown as ReplacementEdit], ctx)).length).toBeGreaterThan(0);
    }
    expect(validateReplacements(null as unknown as ReplacementEdit[], ctx).ok).toBe(false);
    for (const junk of [undefined, null, {}, { sourceDuration: "10" }, { cuts: "none", inserts: [null] }]) {
      expect(codes(validateReplacements([edit("a", 1, 2, 0, 1)], junk as unknown as ReplacementContext))).toEqual(["out-of-bounds"]);
    }
  });
});

/** The edited audio laid out a millisecond at a time: what each one plays, and where each source time lands. */
function layOut(edits: readonly ReplacementEdit[], { sourceDuration, cuts = [], inserts = [] }: ReplacementContext) {
  const n = (seconds: number) => Math.round(seconds * 1000);
  const within = (t: number, spans: readonly Cut[]) => spans.some((s) => n(s.start) < t && t < n(s.end));
  const spans = [...cuts, ...edits.map((e) => e.source)];
  const plays: RenderedPoint[] = [];
  const lands: (number | null)[] = [];
  for (let t = 0; t <= n(sourceDuration); t++) {
    const starting = edits.find((e) => n(e.source.start) === t);
    const before = plays.length;
    for (const { at, duration } of inserts) {
      if (n(at) === t && !within(t, cuts)) for (let k = 0; k < n(duration); k++) plays.push(insert(at, k / 1000));
    }
    const ends = !starting && edits.some((e) => n(e.source.end) === t);
    lands.push(within(t, spans) ? null : (ends ? before : plays.length) / 1000);
    if (starting) for (let k = n(starting.take.start); k < n(starting.take.end); k++) plays.push(take(starting.id, k / 1000));
    else if (t < n(sourceDuration) && !spans.some((s) => n(s.start) <= t && t < n(s.end))) plays.push(source(t / 1000));
  }
  return { plays, lands };
}

describe("mapping", () => {
  it("shifts what follows by the difference when a take is longer or shorter than what it replaces", () => {
    const ctx = { sourceDuration: 10 };
    // 2 s replaced by 3 s, then 3 s by 0.5 s: 0-2 source, 2-5 take a, 5-6 source from 4, 6-6.5 take b, 6.5-8.5 source from 8.
    const edits = [edit("a", 2, 4, 1, 4), edit("b", 5, 8, 0.25, 0.75)];
    expect(renderedDuration(edits, ctx)).toBe(8.5);
    expect([0, 1, 2, 3, 4, 4.5, 5, 6, 8, 9, 10].map((t) => mapSourceToRendered(t, edits, ctx))).toEqual([0, 1, 2, null, 5, 5.5, 6, null, 6.5, 7.5, 8.5]);
    expect([0, 1.5, 2, 4.5, 5, 5.5, 6, 6.25, 6.5, 8.5].map((t) => mapRenderedToSource(t, edits, ctx))).toEqual([
      source(0), source(1.5), take("a", 1), take("a", 3.5), source(4), source(4.5), take("b", 0.25), take("b", 0.5), source(8), source(10),
    ]);
    expect([1, 2.5, 4].map((t) => mapTakeToRendered("a", t, edits, ctx))).toEqual([2, 3.5, 5]);
    expect([0.25, 0.75].map((t) => mapTakeToRendered("b", t, edits, ctx))).toEqual([6, 6.5]);
  });
  it("runs from one take straight into the next when their spans are adjacent", () => {
    const ctx = { sourceDuration: 10 };
    const edits = [edit("b", 4, 5, 0, 2), edit("a", 2, 4, 0, 0.5)]; // in any order
    expect(renderedDuration(edits, ctx)).toBe(9.5);
    expect([2, 4, 5].map((t) => mapSourceToRendered(t, edits, ctx))).toEqual([2, 2.5, 4.5]);
    expect([2.25, 2.5, 4.25, 4.5].map((t) => mapRenderedToSource(t, edits, ctx))).toEqual([take("a", 0.25), take("b", 0), take("b", 1.75), source(5)]);
    expect(mapTakeToRendered("a", 0.5, edits, ctx)).toBe(mapTakeToRendered("b", 0, edits, ctx));
  });
  it("counts the cuts and added pauses around a replacement", () => {
    // 0-1 source, (1-2 cut), 1-2 source from 2, 2-2.5 pause, 2.5-3.5 source from 3, 3.5-5 take, (5-6 cut), 5-9 source from 6
    const ctx = { sourceDuration: 10, cuts: [{ start: 1, end: 2 }, { start: 5, end: 6 }], inserts: [{ at: 1.5, duration: 9 }, { at: 3, duration: 0.5 }] };
    const edits = [edit("a", 4, 5, 2, 3.5)];
    expect(validateReplacements(edits, ctx).ok).toBe(true);
    expect(renderedDuration(edits, ctx)).toBe(9);
    expect([0.5, 1, 1.5, 2, 3, 4, 4.5, 5, 5.5, 6, 10].map((t) => mapSourceToRendered(t, edits, ctx))).toEqual([0.5, 1, null, 1, 2.5, 3.5, null, 5, null, 5, 9]);
    expect([1, 2, 2.25, 2.5, 3.5, 4.5, 5, 9].map((t) => mapRenderedToSource(t, edits, ctx)))
      .toEqual([source(2), insert(3, 0), insert(3, 0.25), source(3), take("a", 2), take("a", 3), source(6), source(10)]);
  });
  it("plays a pause at the start of a replaced interval before the take and one at its end after it", () => {
    // 0-2 source, 2-2.5 pause, 2.5-5.5 take, 5.5-5.75 pause, then source from 4
    const ctx = { sourceDuration: 10, inserts: [{ at: 2, duration: 0.5 }, { at: 4, duration: 0.25 }] };
    const edits = [edit("a", 2, 4, 0, 3)];
    expect(renderedDuration(edits, ctx)).toBe(11.75);
    expect([2.25, 2.5, 5.5, 5.75].map((t) => mapRenderedToSource(t, edits, ctx))).toEqual([insert(2, 0.25), take("a", 0), insert(4, 0), source(4)]);
    // The interval's edges are the take's, so the pause after the take starts where the interval ends.
    expect([mapSourceToRendered(2, edits, ctx), mapSourceToRendered(4, edits, ctx)]).toEqual([2.5, 5.5]);
    expect([mapTakeToRendered("a", 0, edits, ctx), mapTakeToRendered("a", 3, edits, ctx)]).toEqual([2.5, 5.5]);
    expect(mapSourceToRendered(4.5, edits, ctx)).toBe(6.25);
    // Between adjacent ones the shared edge is the start of the second, after the pause.
    expect(mapSourceToRendered(4, [...edits, edit("b", 4, 5, 0, 1)], ctx)).toBe(5.75);
  });
  it("reaches both ends of the recording, even when all of it is replaced", () => {
    const ctx = { sourceDuration: 10 };
    const ends = [edit("a", 0, 1, 0, 2), edit("b", 9, 10, 0, 3)];
    expect(renderedDuration(ends, ctx)).toBe(13);
    expect([0, 1, 9, 10].map((t) => mapSourceToRendered(t, ends, ctx))).toEqual([0, 2, 10, 13]);
    expect([0, 12.999, 13].map((t) => mapRenderedToSource(t, ends, ctx))).toEqual([take("a", 0), take("b", 2.999), source(10)]);
    const all = [edit("a", 0, 10, 5, 6)];
    expect(renderedDuration(all, ctx)).toBe(1);
    expect([0, 0.5, 1].map((t) => mapRenderedToSource(t, all, ctx))).toEqual([take("a", 5), take("a", 5.5), source(10)]);
  });
  it("is null outside the recording, the edited audio, the trim of a take and the replacements there are", () => {
    const ctx = { sourceDuration: 10 };
    const edits = [edit("a", 2, 4, 1, 4)];
    for (const t of [-0.001, 10.001, NaN, Infinity]) expect(mapSourceToRendered(t, edits, ctx)).toBeNull();
    for (const t of [-0.001, 11.001, NaN, Infinity]) expect(mapRenderedToSource(t, edits, ctx)).toBeNull();
    for (const t of [0.999, 4.001, NaN]) expect(mapTakeToRendered("a", t, edits, ctx)).toBeNull();
    expect(mapTakeToRendered("b", 2, edits, ctx)).toBeNull();
  });
  it("keeps to the edges through float error and rounding", () => {
    const ctx = { sourceDuration: 10 };
    const edits = [edit("a", 0.3, 1.1, 0.1, 0.3)];
    expect(mapSourceToRendered(0.1 + 0.2, edits, ctx)).toBe(0.3); // 0.30000000000000004 is not inside
    expect(mapSourceToRendered(1.1, edits, ctx)).toBe(0.5);
    expect(mapSourceToRendered(3.3, edits, ctx)).toBe(2.7);
    expect(mapRenderedToSource(0.1 + 0.2, edits, ctx)).toEqual(take("a", 0.1));
    expect(mapRenderedToSource(2.7, edits, ctx)).toEqual(source(3.3));
    // A cut and a pause that touch the replacement once rounded are valid beside it, so its end is not inside the cut.
    const touching = { sourceDuration: 10, cuts: [{ start: 1.0996, end: 2 }], inserts: [{ at: 0.3004, duration: 0.5 }] };
    expect(validateReplacements(edits, touching).ok).toBe(true);
    expect([0.3, 1.1, 2].map((t) => mapSourceToRendered(t, edits, touching))).toEqual([0.8, 1, 1]);
    expect([0.3, 0.8, 1].map((t) => mapRenderedToSource(t, edits, touching))).toEqual([insert(0.3, 0), take("a", 0.1), source(2)]);
    // Edits that were not rounded yet map as the rounded ones validation returns.
    const raw = [edit("a", 0.3004, 1.0996, 0.0996, 0.3004)];
    expect([0.3, 0.5, 1.1, 2].map((t) => mapSourceToRendered(t, raw, ctx))).toEqual([0.3, null, 0.5, 1.4]);
    expect([0.3, 0.499, 0.5].map((t) => mapRenderedToSource(t, raw, ctx))).toEqual([take("a", 0.1), take("a", 0.299), source(1.1)]);
    // 0.028 less its two cuts is -3e-18, which must not round to -0 (toBe tells them apart).
    expect(mapSourceToRendered(0.028, [], { sourceDuration: 10, cuts: [{ start: 0, end: 0.009 }, { start: 0.009, end: 0.028 }] })).toBe(0);
  });
  it("ends where the recording does, whose length is rarely whole milliseconds", () => {
    // What is made to run to the end is rounded to just past it (9.99963), just short of it (9.99931) or within a sample of it.
    for (const sourceDuration of [9.99963, 9.99931, 441_001 / 44_100]) {
      const made = createReplacement({ id: "a", takeId: "take-a", source: { start: 8, end: sourceDuration }, take: { start: 0, end: 1 } });
      const edits = made.ok ? [made.edit] : [];
      for (const pause of [0, 0.5]) {
        const ctx = { sourceDuration, inserts: pause ? [{ at: sourceDuration, duration: pause }] : [] };
        expect(validateReplacements(edits, ctx)).toEqual({ ok: true, edits });
        const duration = renderedDuration(edits, ctx);
        expect(duration).toBeCloseTo(9 + pause, 3);
        expect(mapRenderedToSource(8.999, edits, ctx)).toEqual(take("a", 0.999));
        expect(mapRenderedToSource(duration, edits, ctx)).toEqual(source(sourceDuration));
        expect(mapRenderedToSource(duration + 0.001, edits, ctx)).toBeNull();
        expect(mapSourceToRendered(edits[0]!.source.end, edits, ctx)).toBe(9);
        if (!pause) expect(mapSourceToRendered(sourceDuration, edits, ctx)).toBe(duration);
        expect(mapSourceToRendered(sourceDuration + 0.001, edits, ctx)).toBeNull();
      }
    }
  });
  it("agrees with the cuts and pauses there already are when nothing is replaced", () => {
    const cuts: Cut[] = [{ start: 1, end: 2 }, { start: 2, end: 2.5 }, { start: 6, end: 7.25 }, { start: 9, end: 12 }];
    const inserts: Insert[] = [{ at: 0.5, duration: 0.5 }, { at: 1.5, duration: 5 }, { at: 2, duration: 0.25 }, { at: 6, duration: 1 }, { at: 7.25, duration: 0.5 }, { at: 11, duration: 3 }];
    for (const ctx of [{ sourceDuration: 10 }, { sourceDuration: 10, cuts }, { sourceDuration: 10, inserts }, { sourceDuration: 10, cuts, inserts }]) {
      const [c, i] = [ctx.cuts ?? [], ctx.inserts ?? []];
      expect(renderedDuration([], ctx)).toBeCloseTo(toEditedTime(c, 10, i), 9);
      for (let t = 0; t <= 10; t += 0.0625) {
        const rendered = mapSourceToRendered(t, [], ctx);
        if (c.some((cut) => t > cut.start && t < Math.min(cut.end, 10))) expect(rendered).toBeNull(); // a cut past the end stops there
        else expect(rendered).toBeCloseTo(toEditedTime(c, t, i), 9);
      }
      for (let t = 0; t < renderedDuration([], ctx); t += 0.0625) {
        const point = mapRenderedToSource(t, [], ctx)!;
        // Both sides of a cut are the same point of the edited audio. toOriginalTime gives the near one at the
        // instant a pause before the cut ends, and this the far one, which plays next; so compare the far ones.
        const far = (time: number) => nextPlayableTime(c, time);
        expect(far(point.kind === "insert" ? point.at : point.kind === "source" ? point.time : NaN)).toBeCloseTo(far(toOriginalTime(c, t, i)), 9);
      }
    }
  });

  it("matches the edited audio laid out a millisecond at a time, for random valid sets", () => {
    let seed = 7;
    const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const upTo = (n: number) => Math.floor(random() * (n + 1));
    const shuffled = <T,>(items: T[]) => items.map((item) => ({ item, key: random() })).sort((a, b) => a.key - b.key).map(({ item }) => item);
    for (let n = 0; n < 150; n++) {
      // Spans between random points are kept, cut or replaced, so all of them come up side by side and at the ends.
      const length = 40 + upTo(80);
      const points = [...new Set([0, length, ...Array.from({ length: upTo(8) }, () => upTo(length))])].sort((a, b) => a - b);
      const cuts: Cut[] = [];
      const edits: ReplacementEdit[] = [];
      for (let k = 0; k + 1 < points.length; k++) {
        const [start, end] = [points[k]! / 1000, points[k + 1]! / 1000];
        const kind = random();
        const from = upTo(500);
        if (kind < 0.25) cuts.push({ start, end });
        else if (kind < 0.65) edits.push(edit(`e${k}`, start, end, from / 1000, (from + 1 + upTo(40)) / 1000));
      }
      const pauseAt = new Set([...points.filter(() => random() < 0.4), upTo(length), upTo(length)]
        .filter((at) => !edits.some((e) => at > e.source.start * 1000 && at < e.source.end * 1000)));
      const inserts = [...pauseAt].map((at) => ({ at: at / 1000, duration: (1 + upTo(20)) / 1000 }));
      const ctx = { sourceDuration: length / 1000, cuts: shuffled(cuts), inserts: shuffled(inserts) };
      const set = shuffled(edits);
      expect(problems(validateReplacements(set, ctx))).toEqual([]);

      const { plays, lands } = layOut(edits, ctx);
      expect(renderedDuration(set, ctx)).toBe(plays.length / 1000);
      expect(plays.map((_, k) => mapRenderedToSource(k / 1000, set, ctx))).toEqual(plays);
      expect(mapRenderedToSource(plays.length / 1000, set, ctx)).toEqual(source(ctx.sourceDuration));
      expect(lands.map((_, t) => mapSourceToRendered(t / 1000, set, ctx))).toEqual(lands);
      plays.forEach((point, k) => { if (point.kind === "take") expect(mapTakeToRendered(point.editId, point.takeTime, set, ctx)).toBe(k / 1000); });
    }
  });
});

describe("migrateLegacySave", () => {
  const cuts = [{ start: 1, end: 2 }, { start: 2, end: 2.5 }];
  const inserts = [{ at: 1.5, duration: 0.5 }, { at: 3, duration: 1 }];
  const old = (from: number, to: number, takeStart: number, takeEnd: number, id?: string) => ({ ...(id === undefined ? {} : { id }), takeId: "t", from, to, takeStart, takeEnd });

  it("loads saves from before replacements, and from before added pauses, with no edits", () => {
    expect(migrateLegacySave(frozen({ cuts, inserts }))).toEqual({ ok: true, save: { version: 1, edits: [], cuts, inserts } });
    expect(migrateLegacySave({ cuts })).toEqual({ ok: true, save: { version: 1, edits: [], cuts, inserts: [] } });
    expect(migrateLegacySave({ cuts: [], inserts: [] })).toEqual({ ok: true, save: { version: 1, edits: [], cuts: [], inserts: [] } });
  });
  it("turns replacements from before versions into version 1 edits", () => {
    const save = frozen({ replacements: [old(6, 7, 0, 2, "b"), old(4.0004, 5.0006, 0.5, 1.25, "a")], cuts, inserts });
    expect(migrateLegacySave(save)).toEqual({ ok: true, save: { version: 1, cuts, inserts, edits: [
      { version: 1, id: "a", takeId: "t", source: { start: 4, end: 5.001 }, take: { start: 0.5, end: 1.25 } },
      { version: 1, id: "b", takeId: "t", source: { start: 6, end: 7 }, take: { start: 0, end: 2 } },
    ] } });
    expect(migrateLegacySave({ replacements: [] })).toEqual({ ok: true, save: { version: 1, edits: [], cuts: [], inserts: [] } });
  });
  it("gives one without an id the same id on every load, whatever else is in the save, and never one that is taken", () => {
    const ids = (replacements: unknown[]) => {
      const result = migrateLegacySave({ replacements });
      return result.ok ? result.save.edits.map((e) => e.id) : problems(result);
    };
    const [first, second] = ids([old(1, 2, 0, 1), old(3, 4, 0, 1)]) as string[];
    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    expect(first).not.toBe(second);
    expect(ids([old(3, 4, 0, 1, ""), old(1, 2, 0, 1)])).toEqual([first, second]);
    expect(ids([old(3, 4, 0, 1)])).toEqual([second]);
    const clash = ids([old(1, 2, 0, 1), old(3, 4, 0, 1, first)]);
    expect(clash[1]).toBe(first);
    expect(clash[0]).toBeTruthy();
    expect(clash[0]).not.toBe(first);
  });
  it("passes a version 1 save through rounded and in order, so loading it again changes nothing", () => {
    const save = frozen({ version: 1, edits: [edit("b", 7, 8.0004, 0, 1), edit("a", 5, 6, 0.0006, 1)],
      cuts: [{ start: 3.0004, end: 4 }, { start: 1, end: 2.0006 }], inserts: [{ at: 9, duration: 0.5004 }, { at: 0.5, duration: 1 }] });
    const result = migrateLegacySave(save);
    expect(result).toEqual({ ok: true, save: { version: 1, edits: [edit("a", 5, 6, 0.001, 1), edit("b", 7, 8, 0, 1)],
      cuts: [{ start: 1, end: 2.001 }, { start: 3, end: 4 }], inserts: [{ at: 0.5, duration: 1 }, { at: 9, duration: 0.5 }] } });
    expect(result.ok && migrateLegacySave(JSON.parse(JSON.stringify(result.save)))).toEqual(result);
  });
  it("merges cuts that overlap and drops one too short to be left after rounding, as neither changes what plays", () => {
    const result = migrateLegacySave({ cuts: [{ start: 3, end: 5 }, { start: 1, end: 3.5 }, { start: 7.0001, end: 7.0004 }] });
    expect(result).toEqual({ ok: true, save: { version: 1, edits: [], cuts: [{ start: 1, end: 5 }], inserts: [] } });
  });
  it("rejects anything else, with a reason", () => {
    const cases: [string, unknown, string][] = [
      ["nothing", undefined, "invalid-save"], ["null", null, "invalid-save"], ["a number", 3, "invalid-save"], ["text", "{}", "invalid-save"],
      ["a list", [], "invalid-save"], ["an empty object", {}, "invalid-save"], ["another object", { trackId: "x" }, "invalid-save"],
      ["a newer version", { version: 2, edits: [], cuts, inserts }, "unsupported-version"], ["a newer version without edits", { version: 2, cuts }, "unsupported-version"],
      ["edits without a version", { edits: [edit("a", 4, 5, 0, 1)], cuts, inserts }, "unsupported-version"],
      ["a newer edit", { version: 1, edits: [{ ...edit("a", 4, 5, 0, 1), version: 2 }], cuts, inserts }, "unsupported-version"],
      ["version 1 without edits", { version: 1, cuts, inserts }, "invalid-save"],
      ["replacements that are no list", { replacements: { 0: old(4, 5, 0, 1) } }, "invalid-save"],
      ["cuts that are no list", { cuts: "none" }, "invalid-save"], ["pauses that are no list", { cuts, inserts: null }, "invalid-save"],
      ["no take", { replacements: [{ ...old(4, 5, 0, 1), takeId: undefined }] }, "invalid-id"],
      ["a replacement that is no object", { replacements: [null] }, "invalid-id"],
      ["an empty interval", { replacements: [old(5, 5, 0, 1)] }, "invalid-interval"], ["no trim", { replacements: [{ takeId: "t", from: 4, to: 5 }] }, "invalid-interval"],
      ["a reversed cut", { cuts: [{ start: 2, end: 1 }] }, "invalid-interval"], ["a cut without an end", { cuts: [{ start: 2 }] }, "invalid-interval"],
      ["a pause of no length", { cuts, inserts: [{ at: 1, duration: 0 }] }, "invalid-insert"], ["a pause without a place", { cuts, inserts: [{ duration: 1 }] }, "invalid-insert"],
    ];
    for (const [name, save, code] of cases) {
      const result = migrateLegacySave(save);
      expect(codes(result), name).toEqual([code]);
      expect(problems(result)[0]!.message, name).not.toBe("");
    }
  });
  it("opens a save whose edits do not fit together, and leaves saying so to validateReplacements", () => {
    const check = (saved: unknown) => {
      const result = migrateLegacySave(saved);
      return result.ok ? codes(validateReplacements(result.save.edits, { ...result.save, sourceDuration: 10 })) : ["not loaded"];
    };
    expect(check({ replacements: [old(4, 6, 0, 1), old(7, 8, 0, 1)], cuts, inserts })).toEqual([]);
    expect(check({ replacements: [old(4, 6, 0, 1), old(4, 6, 0, 1)] })).toEqual(["overlap"]);
    expect(check({ replacements: [old(1.5, 12, 0, 1)], cuts: [{ start: 1, end: 2 }], inserts: [{ at: 3, duration: 1 }] }))
      .toEqual(["out-of-bounds", "cut-intersection", "insert-intersection"]);
    expect(check({ version: 1, edits: [edit("a", 4, 5, 0, 1), edit("a", 6, 7, 0, 1)], cuts, inserts })).toEqual(["duplicate-id"]);
  });
});
