import { describe, expect, it } from "vitest";
import { editedDuration, toEditedTime, toOriginalTime } from "../transcript/cuts";
import {
  createReplacement,
  mapRenderedToSource,
  mapSourceToRendered,
  mapTakeToRendered,
  migrateLegacySave,
  renderedDuration,
  validateReplacements,
} from "./replacement";
import type { RenderedPoint, ReplacementEdit, ReplacementError } from "./replacement";

const edit = (id: string, start: number, end: number, takeStart: number, takeEnd: number, takeId = `take-${id}`): ReplacementEdit => ({
  version: 1,
  id,
  takeId,
  source: { start, end },
  take: { start: takeStart, end: takeEnd },
});

const codes = (errors: readonly ReplacementError[]): string[] => errors.map((e) => e.code);

/** The source position a rendered point reports, for comparison with toOriginalTime. */
const position = (p: RenderedPoint): number => (p.kind === "insert" ? p.at : p.kind === "take" ? p.takeTime : p.time);

const deepFreeze = <T,>(value: T): T => {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const nested of Object.values(value)) deepFreeze(nested);
  }
  return value;
};

describe("createReplacement", () => {
  it("builds a version-1 edit rounded to the nearest millisecond", () => {
    const res = createReplacement({
      id: "a",
      takeId: "t",
      source: { start: 1.0004, end: 2.0006 },
      take: { start: 0.0004, end: 1.0006 },
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.edit).toEqual({
        version: 1,
        id: "a",
        takeId: "t",
        source: { start: 1, end: 2.001 },
        take: { start: 0, end: 1.001 },
      });
    }
  });

  it("rejects non-finite, negative and empty intervals in source and take", () => {
    const cases = [
      { source: { start: Number.NaN, end: 2 }, take: { start: 0, end: 1 } },
      { source: { start: 0, end: Number.POSITIVE_INFINITY }, take: { start: 0, end: 1 } },
      { source: { start: -1, end: 2 }, take: { start: 0, end: 1 } },
      { source: { start: 2, end: 2 }, take: { start: 0, end: 1 } },
      { source: { start: 3, end: 2 }, take: { start: 0, end: 1 } },
      { source: { start: 0, end: 1 }, take: { start: 0, end: 0 } },
      { source: { start: 0, end: 1 }, take: { start: -0.5, end: 1 } },
    ];
    for (const c of cases) {
      const res = createReplacement({ id: "a", takeId: "t", ...c });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(codes(res.errors)).toContain("invalid-interval");
        for (const e of res.errors) expect(e.message.length).toBeGreaterThan(0);
      }
    }
  });

  it("rounds first, so an interval that collapses at millisecond precision is rejected", () => {
    const res = createReplacement({ id: "a", takeId: "t", source: { start: 1.0001, end: 1.0002 }, take: { start: 0, end: 1 } });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(codes(res.errors)).toEqual(["invalid-interval"]);
  });

  it("collects an error per bad interval", () => {
    const res = createReplacement({ id: "a", takeId: "t", source: { start: 2, end: 1 }, take: { start: 1, end: 1 } });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.errors).toHaveLength(2);
  });

  it("never throws on junk input", () => {
    for (const junk of [null, 42, "x", [], {}]) {
      const res = createReplacement(junk as any);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.errors.length).toBeGreaterThan(0);
    }
  });
});

describe("validateReplacements", () => {
  it("returns valid edits sorted by source start, rounded, as fresh objects", () => {
    const input = [edit("b", 5, 6, 0, 1), edit("a", 1.0004, 2.0006, 0, 1)];
    const res = validateReplacements(input, { sourceDuration: 10 });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.edits.map((e) => e.id)).toEqual(["a", "b"]);
      expect(res.edits[0]?.source).toEqual({ start: 1, end: 2.001 });
      expect(res.edits[0]?.take).toEqual({ start: 0, end: 1 });
      expect(res.edits[0]).not.toBe(input[1]);
      expect(res.edits.every((e) => e.version === 1)).toBe(true);
    }
  });

  it("does not mutate its input", () => {
    const input = deepFreeze([edit("b", 5, 6, 0, 1), edit("a", 1, 2, 0, 1)]);
    const res = validateReplacements(input, { sourceDuration: 10 });
    expect(res.ok).toBe(true);
  });

  it("rejects a version other than 1", () => {
    const res = validateReplacements([{ ...edit("a", 1, 2, 0, 1), version: 2 as 1 }], { sourceDuration: 10 });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(codes(res.errors)).toContain("unsupported-version");
      expect(res.errors[0]?.editId).toBe("a");
    }
    const missing = validateReplacements([{ id: "a" } as any], { sourceDuration: 10 });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(codes(missing.errors)).toContain("unsupported-version");
  });

  it("rejects invalid intervals in source and take", () => {
    const res = validateReplacements(
      [edit("a", -1, 2, 0, 1), edit("b", 1, 2, 0, 0), edit("c", 1, Number.NaN, 0, 1)],
      { sourceDuration: 10 },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(codes(res.errors).filter((c) => c === "invalid-interval")).toHaveLength(3);
      expect(res.errors.every((e) => typeof e.message === "string" && e.message.length > 0)).toBe(true);
    }
  });

  it("rejects a source interval past the source duration, but allows one ending exactly at it", () => {
    const over = validateReplacements([edit("a", 9, 11, 0, 1)], { sourceDuration: 10 });
    expect(over.ok).toBe(false);
    if (!over.ok) expect(codes(over.errors)).toContain("out-of-bounds");
    const edge = validateReplacements([edit("a", 9, 10, 0, 1)], { sourceDuration: 10 });
    expect(edge.ok).toBe(true);
    // Rounding slack: an end a sub-millisecond past the duration rounds back onto it.
    const rounded = validateReplacements([edit("a", 9, 10.0004, 0, 1)], { sourceDuration: 10 });
    expect(rounded.ok).toBe(true);
  });

  it("rejects duplicate ids", () => {
    const res = validateReplacements([edit("a", 1, 2, 0, 1), edit("a", 5, 6, 0, 1)], { sourceDuration: 10 });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(codes(res.errors)).toEqual(["duplicate-id"]);
      expect(res.errors[0]?.editId).toBe("a");
    }
  });

  it("rejects overlapping source intervals but allows adjacent spans sharing an endpoint", () => {
    const overlap = validateReplacements([edit("a", 1, 3, 0, 1), edit("b", 2, 4, 0, 1)], { sourceDuration: 10 });
    expect(overlap.ok).toBe(false);
    if (!overlap.ok) {
      expect(codes(overlap.errors)).toContain("overlap");
      expect(overlap.errors[0]?.editId).toBe("b");
    }
    const adjacent = validateReplacements([edit("a", 1, 2, 0, 1), edit("b", 2, 3, 0, 2)], { sourceDuration: 10 });
    expect(adjacent.ok).toBe(true);
  });

  it("decides overlap after millisecond rounding", () => {
    // 2.0004 rounds to 2, so these become adjacent and are allowed.
    const touching = validateReplacements([edit("a", 1, 2.0004, 0, 1), edit("b", 2.0004, 3, 0, 1)], { sourceDuration: 10 });
    expect(touching.ok).toBe(true);
    // 2.0006 rounds to 2.001, so these overlap by a millisecond.
    const overlapping = validateReplacements([edit("a", 1, 2.0006, 0, 1), edit("b", 2.0004, 3, 0, 1)], { sourceDuration: 10 });
    expect(overlapping.ok).toBe(false);
    if (!overlapping.ok) expect(codes(overlapping.errors)).toContain("overlap");
  });

  it("rejects a cut crossing a source interval but allows one touching its edge", () => {
    const ctx = { sourceDuration: 10, cuts: [{ start: 1.5, end: 2.5 }] };
    const crossing = validateReplacements([edit("a", 1, 3, 0, 1)], ctx);
    expect(crossing.ok).toBe(false);
    if (!crossing.ok) expect(codes(crossing.errors)).toContain("cut-intersection");
    for (const cut of [{ start: 0, end: 1 }, { start: 3, end: 4 }]) {
      const touching = validateReplacements([edit("a", 1, 3, 0, 1)], { sourceDuration: 10, cuts: [cut] });
      expect(touching.ok).toBe(true);
    }
  });

  it("rejects an inserted pause strictly inside a source interval but allows one at either edge", () => {
    const inside = validateReplacements([edit("a", 1, 3, 0, 1)], { sourceDuration: 10, inserts: [{ at: 2, duration: 0.5 }] });
    expect(inside.ok).toBe(false);
    if (!inside.ok) expect(codes(inside.errors)).toContain("insert-intersection");
    for (const at of [1, 3]) {
      const edge = validateReplacements([edit("a", 1, 3, 0, 1)], { sourceDuration: 10, inserts: [{ at, duration: 0.5 }] });
      expect(edge.ok).toBe(true);
    }
  });

  it("collects every problem instead of stopping at the first", () => {
    const res = validateReplacements(
      [
        { ...edit("v", 1, 2, 0, 1), version: 2 as 1 },
        edit("w", 5, 99, 0, 1),
        edit("x", 20, 21, 0, 1),
      ],
      { sourceDuration: 10 },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(codes(res.errors)).toContain("unsupported-version");
      expect(codes(res.errors).filter((c) => c === "out-of-bounds")).toHaveLength(2);
    }
  });

  it("never throws on junk", () => {
    const res = validateReplacements([null, 42, {}] as any, { sourceDuration: 10 });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(codes(res.errors)).toContain("unsupported-version");
      expect(codes(res.errors)).toContain("invalid-interval");
    }
    expect(() => validateReplacements(null as any, { sourceDuration: 10 })).not.toThrow();
    expect(() => validateReplacements([edit("a", 1, 2, 0, 1)], null as any)).not.toThrow();
  });
});

describe("renderedDuration", () => {
  it("agrees with editedDuration when there are no replacements", () => {
    const cuts = [{ start: 1, end: 2 }, { start: 4, end: 5 }];
    // Sorted, as cuts.ts requires of both lists. The insert at 1.5 sits strictly inside a cut,
    // so both drop it.
    const inserts = [{ at: 1.5, duration: 1 }, { at: 3, duration: 0.5 }];
    const ctx = { sourceDuration: 10, cuts, inserts };
    expect(renderedDuration([], ctx)).toBe(editedDuration(cuts, 10, inserts));
    expect(renderedDuration([], ctx)).toBe(8.5);
  });

  it("substitutes the take trim for the source interval, whatever their lengths", () => {
    expect(renderedDuration([edit("e", 2, 4, 0, 5)], { sourceDuration: 10 })).toBe(13);
    expect(renderedDuration([edit("e", 2, 4, 0, 1)], { sourceDuration: 10 })).toBe(9);
  });

  it("combines cuts, inserts and replacements", () => {
    const ctx = { sourceDuration: 10, cuts: [{ start: 1, end: 2 }], inserts: [{ at: 3, duration: 0.5 }] };
    expect(renderedDuration([edit("e", 4, 6, 0, 1)], ctx)).toBe(8.5);
  });

  it("handles adjacent spans", () => {
    const edits = [edit("a", 1, 2, 0, 1), edit("b", 2, 3, 0, 2)];
    expect(renderedDuration(edits, { sourceDuration: 10 })).toBe(11);
  });
});

describe("mapSourceToRendered", () => {
  const ctx = { sourceDuration: 10 };

  it("maps source times around a replacement with a longer take", () => {
    const edits = [edit("e", 2, 4, 0, 5)];
    expect(mapSourceToRendered(0, edits, ctx)).toBe(0);
    expect(mapSourceToRendered(1, edits, ctx)).toBe(1);
    expect(mapSourceToRendered(2, edits, ctx)).toBe(2); // start edge -> rendered start of the take
    expect(mapSourceToRendered(4, edits, ctx)).toBe(7); // end edge -> rendered end of the take
    expect(mapSourceToRendered(5, edits, ctx)).toBe(8);
    expect(mapSourceToRendered(10, edits, ctx)).toBe(13);
  });

  it("maps source times around a replacement with a shorter take", () => {
    const edits = [edit("e", 2, 4, 0, 1)];
    expect(mapSourceToRendered(4, edits, ctx)).toBe(3);
    expect(mapSourceToRendered(5, edits, ctx)).toBe(4);
    expect(mapSourceToRendered(10, edits, ctx)).toBe(9);
  });

  it("returns null inside a replaced interval, inside a cut, and out of range", () => {
    const edits = [edit("e", 2, 4, 0, 5)];
    expect(mapSourceToRendered(3, edits, ctx)).toBeNull();
    expect(mapSourceToRendered(1.5, [], { sourceDuration: 10, cuts: [{ start: 1, end: 2 }] })).toBeNull();
    expect(mapSourceToRendered(-1, edits, ctx)).toBeNull();
    expect(mapSourceToRendered(11, edits, ctx)).toBeNull();
    expect(mapSourceToRendered(Number.NaN, edits, ctx)).toBeNull();
  });

  it("treats times within rounding slack of an edge as the edge", () => {
    const edits = [edit("e", 2, 4, 0, 5)];
    expect(mapSourceToRendered(2.0004, edits, ctx)).toBe(2);
    expect(mapSourceToRendered(3.9996, edits, ctx)).toBe(7);
  });

  it("maps a shared endpoint of adjacent spans to the later take's start", () => {
    const edits = [edit("a", 1, 2, 0, 1), edit("b", 2, 3, 0, 2)];
    expect(mapSourceToRendered(1, edits, ctx)).toBe(1);
    expect(mapSourceToRendered(2, edits, ctx)).toBe(2);
    expect(mapSourceToRendered(3, edits, ctx)).toBe(4);
    expect(mapSourceToRendered(10, edits, ctx)).toBe(11);
  });

  it("plays an insert at a replacement's start before its take and one at its end after it", () => {
    const edits = [edit("e", 2, 4, 0, 3)];
    const withStart = { sourceDuration: 10, inserts: [{ at: 2, duration: 1 }] };
    expect(renderedDuration(edits, withStart)).toBe(12);
    expect(mapSourceToRendered(2, edits, withStart)).toBe(3);
    expect(mapSourceToRendered(4, edits, withStart)).toBe(6);
    const withBoth = { sourceDuration: 10, inserts: [{ at: 2, duration: 1 }, { at: 4, duration: 0.5 }] };
    expect(renderedDuration(edits, withBoth)).toBe(12.5);
    // The end edge maps to the take's rendered end, before the insert at that point.
    expect(mapSourceToRendered(4, edits, withBoth)).toBe(6);
  });

  it("maps through cuts and inserts like the existing semantics", () => {
    const ctx2 = { sourceDuration: 10, cuts: [{ start: 1, end: 2 }], inserts: [{ at: 3, duration: 0.5 }] };
    const edits = [edit("e", 4, 6, 0, 1)];
    expect(mapSourceToRendered(1, edits, ctx2)).toBe(1);
    expect(mapSourceToRendered(2, edits, ctx2)).toBe(1);
    expect(mapSourceToRendered(2.5, edits, ctx2)).toBe(1.5);
    expect(mapSourceToRendered(3, edits, ctx2)).toBe(2.5);
    expect(mapSourceToRendered(4, edits, ctx2)).toBe(3.5);
    expect(mapSourceToRendered(5, edits, ctx2)).toBeNull();
    expect(mapSourceToRendered(6, edits, ctx2)).toBe(4.5);
    expect(mapSourceToRendered(10, edits, ctx2)).toBe(8.5);
  });

  it("agrees with toEditedTime when there are no replacements", () => {
    const cuts = [{ start: 1, end: 2 }, { start: 4, end: 5 }];
    const inserts = [{ at: 3, duration: 0.5 }];
    const ctx2 = { sourceDuration: 10, cuts, inserts };
    // Points strictly inside a cut have no rendered counterpart here, so they are skipped.
    for (const t of [0, 0.5, 1, 2, 2.5, 3, 3.5, 4, 5, 6, 10]) {
      expect(mapSourceToRendered(t, [], ctx2)).toBe(toEditedTime(cuts, t, inserts));
    }
  });
});

describe("mapRenderedToSource", () => {
  const ctx = { sourceDuration: 10 };

  it("reports source, take and insert points", () => {
    const edits = [edit("e", 2, 4, 0, 5)];
    expect(mapRenderedToSource(0, edits, ctx)).toEqual({ kind: "source", time: 0 });
    expect(mapRenderedToSource(1, edits, ctx)).toEqual({ kind: "source", time: 1 });
    expect(mapRenderedToSource(2, edits, ctx)).toEqual({ kind: "take", editId: "e", takeId: "take-e", takeTime: 0 });
    expect(mapRenderedToSource(5, edits, ctx)).toEqual({ kind: "take", editId: "e", takeId: "take-e", takeTime: 3 });
    expect(mapRenderedToSource(7, edits, ctx)).toEqual({ kind: "source", time: 4 });
    expect(mapRenderedToSource(8, edits, ctx)).toEqual({ kind: "source", time: 5 });
    const withInsert = { sourceDuration: 10, inserts: [{ at: 3, duration: 0.5 }] };
    const inInsert = mapRenderedToSource(3.2, [], withInsert);
    expect(inInsert?.kind).toBe("insert");
    if (inInsert?.kind === "insert") {
      expect(inInsert.at).toBe(3);
      expect(inInsert.offset).toBeCloseTo(0.2, 10);
    }
  });

  it("maps the exact rendered duration to the source end, even after a trailing take or insert", () => {
    const edits = [edit("e", 2, 4, 0, 5)];
    expect(mapRenderedToSource(13, edits, ctx)).toEqual({ kind: "source", time: 10 });
    const trailingTake = [edit("e", 8, 10, 0, 3)];
    expect(renderedDuration(trailingTake, ctx)).toBe(11);
    expect(mapRenderedToSource(11, trailingTake, ctx)).toEqual({ kind: "source", time: 10 });
    const trailingInsert = { sourceDuration: 10, inserts: [{ at: 10, duration: 1 }] };
    expect(renderedDuration([], trailingInsert)).toBe(11);
    expect(mapRenderedToSource(11, [], trailingInsert)).toEqual({ kind: "source", time: 10 });
  });

  it("returns null out of range", () => {
    const edits = [edit("e", 2, 4, 0, 5)];
    expect(mapRenderedToSource(-1, edits, ctx)).toBeNull();
    expect(mapRenderedToSource(14, edits, ctx)).toBeNull();
    expect(mapRenderedToSource(Number.NaN, edits, ctx)).toBeNull();
  });

  it("round-trips source times through the rendered timeline", () => {
    const ctx2 = { sourceDuration: 10, cuts: [{ start: 1, end: 2 }], inserts: [{ at: 3, duration: 0.5 }] };
    const edits = [edit("e", 4, 6, 0, 1)];
    for (const t of [0, 0.5, 2, 2.5, 3, 3.5, 6, 7, 9.5]) {
      const rendered = mapSourceToRendered(t, edits, ctx2);
      expect(rendered).not.toBeNull();
      const back = mapRenderedToSource(rendered as number, edits, ctx2);
      expect(back).toEqual({ kind: "source", time: t });
    }
  });

  it("round-trips take times through mapTakeToRendered", () => {
    const ctx2 = { sourceDuration: 10, cuts: [{ start: 1, end: 2 }], inserts: [{ at: 3, duration: 0.5 }] };
    const edits = [edit("e", 4, 6, 0, 1)];
    for (const takeTime of [0, 0.5]) {
      const rendered = mapTakeToRendered("e", takeTime, edits, ctx2);
      expect(rendered).not.toBeNull();
      expect(mapRenderedToSource(rendered as number, edits, ctx2)).toEqual({
        kind: "take",
        editId: "e",
        takeId: "take-e",
        takeTime,
      });
    }
  });

  it("agrees positionally with toOriginalTime when there are no replacements", () => {
    const cuts = [{ start: 1, end: 2 }, { start: 4, end: 5 }];
    const inserts = [{ at: 3, duration: 0.5 }];
    const ctx2 = { sourceDuration: 10, cuts, inserts };
    for (const r of [0, 0.5, 1, 1.5, 2, 2.2, 2.5, 3, 3.2, 3.5, 4, 5, 8, 8.5]) {
      const mine = mapRenderedToSource(r, [], ctx2);
      expect(mine).not.toBeNull();
      expect(position(mine as RenderedPoint)).toBeCloseTo(toOriginalTime(cuts, r, inserts), 10);
    }
  });

  it("maps the end of an insert sitting at a cut's start to just after the cut", () => {
    // toOriginalTime reports the insert point here; this module follows cuts.ts's documented
    // rule that a point where a cut was maps to just after the cut.
    const cuts = [{ start: 2, end: 3 }];
    const inserts = [{ at: 2, duration: 1 }];
    const ctx2 = { sourceDuration: 10, cuts, inserts };
    expect(toOriginalTime(cuts, 3, inserts)).toBe(2);
    expect(mapRenderedToSource(3, [], ctx2)).toEqual({ kind: "source", time: 3 });
  });
});

describe("mapTakeToRendered", () => {
  const ctx = { sourceDuration: 10 };

  it("maps take times into the rendered timeline, edges included", () => {
    const edits = [edit("e", 2, 4, 0, 5)];
    expect(mapTakeToRendered("e", 0, edits, ctx)).toBe(2);
    expect(mapTakeToRendered("e", 2.5, edits, ctx)).toBe(4.5);
    expect(mapTakeToRendered("e", 5, edits, ctx)).toBe(7);
    expect(mapTakeToRendered("e", 5.0004, edits, ctx)).toBe(7); // within rounding slack, clamped
  });

  it("returns null for an unknown edit or a take time outside the trim", () => {
    const edits = [edit("e", 2, 4, 0, 5)];
    expect(mapTakeToRendered("x", 0, edits, ctx)).toBeNull();
    expect(mapTakeToRendered("e", 5.001, edits, ctx)).toBeNull();
    expect(mapTakeToRendered("e", -0.001, edits, ctx)).toBeNull();
    expect(mapTakeToRendered("e", Number.NaN, edits, ctx)).toBeNull();
  });

  it("places the take after an insert at the replacement's start", () => {
    const edits = [edit("e", 2, 4, 0, 3)];
    const ctx2 = { sourceDuration: 10, inserts: [{ at: 2, duration: 1 }] };
    expect(mapTakeToRendered("e", 0, edits, ctx2)).toBe(3);
    expect(mapTakeToRendered("e", 3, edits, ctx2)).toBe(6);
  });
});

describe("migrateLegacySave", () => {
  it("migrates a cuts/inserts save to version 1 with no edits, sorted and rounded", () => {
    const res = migrateLegacySave({
      cuts: [{ start: 5.0004, end: 6 }, { start: 1, end: 2.0006 }],
      inserts: [{ at: 3, duration: 0.5 }],
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.save).toEqual({
        version: 1,
        edits: [],
        cuts: [{ start: 1, end: 2.001 }, { start: 5, end: 6 }],
        inserts: [{ at: 3, duration: 0.5 }],
      });
    }
  });

  it("migrates legacy replacements, generating deterministic ids for missing ones", () => {
    const legacy = {
      replacements: [
        { takeId: "t1", from: 1.0004, to: 2, takeStart: 0, takeEnd: 1.5 },
        { id: "kept", takeId: "t2", from: 3, to: 4, takeStart: 0.5, takeEnd: 1 },
        { takeId: "t3", from: 5, to: 6, takeStart: 0, takeEnd: 1 },
      ],
      cuts: [{ start: 8, end: 9 }],
      inserts: [{ at: 7, duration: 0.25 }],
    };
    const res = migrateLegacySave(legacy);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.save.version).toBe(1);
      expect(res.save.edits).toEqual([
        { version: 1, id: "legacy-replacement-1", takeId: "t1", source: { start: 1, end: 2 }, take: { start: 0, end: 1.5 } },
        { version: 1, id: "kept", takeId: "t2", source: { start: 3, end: 4 }, take: { start: 0.5, end: 1 } },
        { version: 1, id: "legacy-replacement-3", takeId: "t3", source: { start: 5, end: 6 }, take: { start: 0, end: 1 } },
      ]);
      expect(res.save.cuts).toEqual([{ start: 8, end: 9 }]);
      expect(res.save.inserts).toEqual([{ at: 7, duration: 0.25 }]);
    }
    // Deterministic: migrating the same save again gives the same result.
    expect(migrateLegacySave(legacy)).toEqual(res);
  });

  it("passes an already-version-1 save through, normalized", () => {
    const res = migrateLegacySave({
      version: 1,
      edits: [
        { version: 1, id: "b", takeId: "tb", source: { start: 5.0004, end: 6 }, take: { start: 0, end: 1 } },
        { version: 1, id: "a", takeId: "ta", source: { start: 1, end: 2 }, take: { start: 0, end: 1 } },
      ],
      cuts: [{ start: 8, end: 9 }],
      inserts: [],
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.save.edits.map((e) => e.id)).toEqual(["b", "a"]);
      expect(res.save.edits[0]?.source).toEqual({ start: 5, end: 6 });
      expect(res.save.cuts).toEqual([{ start: 8, end: 9 }]);
    }
  });

  it("rejects a save version other than 1", () => {
    const res = migrateLegacySave({ version: 2 });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(codes(res.errors)).toContain("unsupported-version");
  });

  it("rejects unrecognized or malformed saves without throwing", () => {
    const junk = [
      null,
      42,
      "x",
      true,
      [],
      {},
      { foo: 1 },
      { version: 1, edits: "x" },
      { replacements: "x" },
      { replacements: [{ from: 0, to: 1, takeStart: 0, takeEnd: 1 }] }, // no takeId
      { replacements: [{ takeId: "t", from: 2, to: 1, takeStart: 0, takeEnd: 1 }] }, // bad interval
      { version: 1, edits: [{ version: 1, id: "a", takeId: "t", source: { start: 2, end: 1 }, take: { start: 0, end: 1 } }] },
      { cuts: "x" },
      { cuts: [{ start: "a", end: 2 }] },
      { inserts: [{ at: 1 }] },
    ];
    for (const j of junk) {
      const res = migrateLegacySave(j);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.errors.length).toBeGreaterThan(0);
        for (const e of res.errors) {
          expect(typeof e.code).toBe("string");
          expect(e.message.length).toBeGreaterThan(0);
        }
      }
    }
    const badInterval = migrateLegacySave({ replacements: [{ takeId: "t", from: 2, to: 1, takeStart: 0, takeEnd: 1 }] });
    if (!badInterval.ok) expect(codes(badInterval.errors)).toContain("invalid-interval");
  });

  it("produces edits that validate against the migrated cuts and inserts", () => {
    const migrated = migrateLegacySave({
      replacements: [{ takeId: "t1", from: 1, to: 2, takeStart: 0, takeEnd: 1 }],
      cuts: [{ start: 5, end: 6 }],
    });
    expect(migrated.ok).toBe(true);
    if (migrated.ok) {
      const res = validateReplacements(migrated.save.edits, {
        sourceDuration: 10,
        cuts: migrated.save.cuts,
        inserts: migrated.save.inserts,
      });
      expect(res.ok).toBe(true);
    }
  });
});
