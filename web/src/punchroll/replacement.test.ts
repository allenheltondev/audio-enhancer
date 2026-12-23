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
import type { ReplacementContext, ReplacementEdit, ReplacementError } from "./replacement";

type CreateInput = Parameters<typeof createReplacement>[0];

function edit(
  id: string,
  sourceStart: number,
  sourceEnd: number,
  takeStart = 0,
  takeEnd = 1,
  takeId = `take-${id}`,
): ReplacementEdit {
  return {
    version: 1,
    id,
    takeId,
    source: { start: sourceStart, end: sourceEnd },
    take: { start: takeStart, end: takeEnd },
  };
}

const codes = (errors: readonly ReplacementError[]): string[] => errors.map((error) => error.code);

function deepFreeze(value: unknown): void {
  if (typeof value === "object" && value !== null) {
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
    Object.freeze(value);
  }
}

describe("createReplacement", () => {
  it("builds a version-1 edit rounded to the nearest millisecond", () => {
    const result = createReplacement({
      id: "r1",
      takeId: "t1",
      source: { start: 1.0004, end: 2.0006 },
      take: { start: 0.0004, end: 1.2346 },
    });
    if (!result.ok) throw new Error("expected ok");
    expect(result.edit).toEqual({
      version: 1,
      id: "r1",
      takeId: "t1",
      source: { start: 1, end: 2.001 },
      take: { start: 0, end: 1.235 },
    });
  });

  it("rounds boundary intervals before checking them", () => {
    // 0.0004 rounds to 0, so the interval is empty once rounded
    expect(
      createReplacement({ id: "r", takeId: "t", source: { start: 0, end: 0.0004 }, take: { start: 0, end: 1 } }).ok,
    ).toBe(false);
    const ok = createReplacement({
      id: "r",
      takeId: "t",
      source: { start: 0, end: 0.0006 },
      take: { start: 0, end: 1 },
    });
    if (!ok.ok) throw new Error("expected ok");
    expect(ok.edit.source).toEqual({ start: 0, end: 0.001 });
    // a tiny negative start rounds up to 0
    expect(
      createReplacement({ id: "r", takeId: "t", source: { start: -0.0004, end: 1 }, take: { start: 0, end: 1 } }).ok,
    ).toBe(true);
    expect(
      createReplacement({ id: "r", takeId: "t", source: { start: -0.0006, end: 1 }, take: { start: 0, end: 1 } }).ok,
    ).toBe(false);
  });

  it("rejects non-finite, negative and empty intervals", () => {
    const base = { id: "r", takeId: "t", take: { start: 0, end: 1 } };
    const cases: unknown[] = [
      { ...base, source: { start: NaN, end: 1 } },
      { ...base, source: { start: 0, end: Infinity } },
      { ...base, source: { start: -1, end: 1 } },
      { ...base, source: { start: 1, end: 1 } },
      { ...base, source: { start: 2, end: 1 } },
      { ...base, source: undefined },
      { ...base, source: { start: 0, end: 1 }, take: { start: 0, end: 0 } },
    ];
    for (const input of cases) {
      expect(createReplacement(input as CreateInput).ok).toBe(false);
    }
  });

  it("rejects a missing, empty or non-string id or takeId", () => {
    const valid = { source: { start: 0, end: 1 }, take: { start: 0, end: 1 } };
    const cases: unknown[] = [
      { ...valid, id: "", takeId: "t" },
      { ...valid, takeId: "t" },
      { ...valid, id: 7, takeId: "t" },
      { ...valid, id: "r", takeId: "" },
      { ...valid, id: "r" },
    ];
    for (const input of cases) {
      expect(createReplacement(input as CreateInput).ok).toBe(false);
    }
  });

  it("never throws on garbage input and gives every error a message", () => {
    for (const input of [null, undefined, 42, "x", [], {}]) {
      const result = createReplacement(input as CreateInput);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected ok:false");
      expect(result.errors.length).toBeGreaterThan(0);
      for (const error of result.errors) {
        expect(error.code.length).toBeGreaterThan(0);
        expect(error.message.length).toBeGreaterThan(0);
      }
    }
  });
});

describe("validateReplacements", () => {
  const ctx = { sourceDuration: 10 };

  it("returns edits sorted by source start, rounded, as fresh copies", () => {
    const input = [edit("b", 3, 4), edit("a", 1.0004, 2.0006)];
    const snapshot = JSON.stringify(input);
    const result = validateReplacements(input, ctx);
    if (!result.ok) throw new Error("expected ok");
    expect(result.edits.map((e) => e.id)).toEqual(["a", "b"]);
    expect(result.edits[0]!.source).toEqual({ start: 1, end: 2.001 });
    expect(result.edits[0]).not.toBe(input[1]);
    expect(result.edits[0]!.source).not.toBe(input[1]!.source);
    expect(JSON.stringify(input)).toBe(snapshot); // input untouched, still unsorted
  });

  it("rounds take intervals too", () => {
    const result = validateReplacements([edit("a", 1, 2, 0.0004, 1.2346)], ctx);
    if (!result.ok) throw new Error("expected ok");
    expect(result.edits[0]!.take).toEqual({ start: 0, end: 1.235 });
  });

  it("allows adjacent spans sharing an endpoint", () => {
    expect(validateReplacements([edit("a", 1, 2), edit("b", 2, 3)], ctx).ok).toBe(true);
  });

  it("rejects overlapping source intervals", () => {
    const result = validateReplacements([edit("a", 1, 2.5), edit("b", 2, 3)], ctx);
    if (result.ok) throw new Error("expected ok:false");
    expect(codes(result.errors)).toEqual(["overlap"]);
    expect(result.errors[0]!.editId).toBe("b");
  });

  it("reports every overlapping pair", () => {
    const result = validateReplacements([edit("a", 1, 5), edit("b", 2, 3), edit("c", 4, 6)], ctx);
    if (result.ok) throw new Error("expected ok:false");
    expect(codes(result.errors)).toEqual(["overlap", "overlap"]);
  });

  it("rounds before comparing, so a sub-millisecond gap can close", () => {
    const overlapping = validateReplacements([edit("a", 1, 2.0006), edit("b", 2.0004, 3)], ctx);
    if (overlapping.ok) throw new Error("expected ok:false");
    expect(codes(overlapping.errors)).toEqual(["overlap"]);
    expect(validateReplacements([edit("a", 1, 2.0004), edit("b", 2.0004, 3)], ctx).ok).toBe(true);
  });

  it("rejects unsupported versions", () => {
    const result = validateReplacements([{ ...edit("a", 1, 2), version: 2 } as unknown as ReplacementEdit], ctx);
    if (result.ok) throw new Error("expected ok:false");
    expect(codes(result.errors)).toEqual(["unsupported-version"]);
  });

  it("rejects invalid intervals", () => {
    const cases: unknown[] = [
      [edit("a", 1, 1)], // end === start
      [edit("a", NaN, 2)],
      [edit("a", -1, 2)],
      [{ ...edit("a", 1, 2), take: { start: 0, end: 0 } }],
      [{ ...edit("a", 1, 2), source: undefined }],
    ];
    for (const edits of cases) {
      const result = validateReplacements(edits as readonly ReplacementEdit[], ctx);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected ok:false");
      expect(codes(result.errors)).toContain("invalid-interval");
    }
  });

  it("rejects source intervals past the source duration", () => {
    const out = validateReplacements([edit("a", 8, 12)], ctx);
    if (out.ok) throw new Error("expected ok:false");
    expect(codes(out.errors)).toEqual(["out-of-bounds"]);
    expect(out.errors[0]!.editId).toBe("a");
    expect(validateReplacements([edit("a", 8, 10)], ctx).ok).toBe(true);
  });

  it("skips bounds checks when the source duration is not a finite number", () => {
    expect(validateReplacements([edit("a", 8, 12)], { sourceDuration: NaN }).ok).toBe(true);
  });

  it("rejects duplicate ids", () => {
    const result = validateReplacements([edit("a", 1, 2), edit("a", 3, 4)], ctx);
    if (result.ok) throw new Error("expected ok:false");
    expect(codes(result.errors)).toEqual(["duplicate-id"]);
  });

  it("rejects replacements crossing a cut, but allows touching its edge", () => {
    const crossing = validateReplacements([edit("a", 1, 2)], {
      sourceDuration: 10,
      cuts: [{ start: 1.5, end: 2.5 }],
    });
    if (crossing.ok) throw new Error("expected ok:false");
    expect(codes(crossing.errors)).toEqual(["cut-intersection"]);
    expect(
      validateReplacements([edit("a", 1, 2)], { sourceDuration: 10, cuts: [{ start: 2, end: 3 }] }).ok,
    ).toBe(true);
    expect(
      validateReplacements([edit("a", 1, 2)], { sourceDuration: 10, cuts: [{ start: 0, end: 1 }] }).ok,
    ).toBe(true);
  });

  it("rounds cuts before comparing", () => {
    expect(
      validateReplacements([edit("a", 1, 2)], { sourceDuration: 10, cuts: [{ start: 1.9996, end: 3 }] }).ok,
    ).toBe(true);
    const result = validateReplacements([edit("a", 1, 2)], {
      sourceDuration: 10,
      cuts: [{ start: 1.9994, end: 3 }],
    });
    if (result.ok) throw new Error("expected ok:false");
    expect(codes(result.errors)).toEqual(["cut-intersection"]);
  });

  it("rejects an inserted pause strictly inside a replacement, but allows either edge", () => {
    const inside = validateReplacements([edit("a", 1, 2)], {
      sourceDuration: 10,
      inserts: [{ at: 1.5, duration: 0.5 }],
    });
    if (inside.ok) throw new Error("expected ok:false");
    expect(codes(inside.errors)).toEqual(["insert-intersection"]);
    expect(
      validateReplacements([edit("a", 1, 2)], { sourceDuration: 10, inserts: [{ at: 1, duration: 0.5 }] }).ok,
    ).toBe(true);
    expect(
      validateReplacements([edit("a", 1, 2)], { sourceDuration: 10, inserts: [{ at: 2, duration: 0.5 }] }).ok,
    ).toBe(true);
  });

  it("rounds insert points before comparing", () => {
    expect(
      validateReplacements([edit("a", 1, 2)], { sourceDuration: 10, inserts: [{ at: 1.9996, duration: 0.5 }] }).ok,
    ).toBe(true);
    const result = validateReplacements([edit("a", 1, 2)], {
      sourceDuration: 10,
      inserts: [{ at: 1.9994, duration: 0.5 }],
    });
    if (result.ok) throw new Error("expected ok:false");
    expect(codes(result.errors)).toEqual(["insert-intersection"]);
  });

  it("collects several problems at once", () => {
    const result = validateReplacements([edit("a", 1, 12), edit("a", 2, 3)], ctx);
    if (result.ok) throw new Error("expected ok:false");
    expect(codes(result.errors)).toEqual(["out-of-bounds", "duplicate-id", "overlap"]);
  });

  it("does not mutate or throw on frozen input", () => {
    const input = [edit("b", 3, 4), edit("a", 1, 2)];
    deepFreeze(input);
    const result = validateReplacements(input, ctx);
    if (!result.ok) throw new Error("expected ok");
    expect(result.edits.map((e) => e.id)).toEqual(["a", "b"]);
    expect(input[0]!.id).toBe("b");
  });

  it("never throws on garbage", () => {
    const result = validateReplacements(null as unknown as readonly ReplacementEdit[], ctx);
    if (result.ok) throw new Error("expected ok:false");
    expect(result.errors.length).toBe(1);

    const mixed = validateReplacements(
      [null, 42, "x", {}, { version: 1 }] as unknown as readonly ReplacementEdit[],
      ctx,
    );
    if (mixed.ok) throw new Error("expected ok:false");
    expect(mixed.errors.length).toBe(8);
    for (const error of mixed.errors) expect(error.message.length).toBeGreaterThan(0);

    expect(validateReplacements([edit("a", 1, 2)], null as unknown as ReplacementContext).ok).toBe(true);
    expect(
      validateReplacements([edit("a", 1, 2)], {
        sourceDuration: 10,
        cuts: "x",
        inserts: 42,
      } as unknown as ReplacementContext).ok,
    ).toBe(true);
  });
});

describe("rendered timeline mappings", () => {
  // Source of 10s with a cut [1,2], an inserted pause at 4 of 0.5s, and one
  // replacement: source [5,6] swapped for take "take-A" trimmed to [20,21.5].
  const ctx = {
    sourceDuration: 10,
    cuts: [{ start: 1, end: 2 }],
    inserts: [{ at: 4, duration: 0.5 }],
  };
  const edits = [edit("e1", 5, 6, 20, 21.5, "take-A")];

  it("computes the rendered duration", () => {
    expect(renderedDuration(edits, ctx)).toBe(10);
  });

  it("maps source times to rendered times", () => {
    expect(mapSourceToRendered(5, edits, ctx)).toBe(4.5); // replacement start -> take start
    expect(mapSourceToRendered(6, edits, ctx)).toBe(6); // replacement end -> take end
    expect(mapSourceToRendered(5.5, edits, ctx)).toBeNull(); // inside the replaced interval
    expect(mapSourceToRendered(4, edits, ctx)).toBe(3.5);
    expect(mapSourceToRendered(3, edits, ctx)).toBe(2);
    expect(mapSourceToRendered(2, edits, ctx)).toBe(1);
    expect(mapSourceToRendered(1, edits, ctx)).toBe(1); // cut start
    expect(mapSourceToRendered(1.5, edits, ctx)).toBeNull(); // inside the cut
    expect(mapSourceToRendered(10, edits, ctx)).toBe(10); // source end -> rendered end
    expect(mapSourceToRendered(0, edits, ctx)).toBe(0);
    expect(mapSourceToRendered(11, edits, ctx)).toBeNull();
    expect(mapSourceToRendered(-1, edits, ctx)).toBeNull();
    expect(mapSourceToRendered(NaN, edits, ctx)).toBeNull();
  });

  it("maps rendered times back to source, take or insert", () => {
    expect(mapRenderedToSource(4.5, edits, ctx)).toEqual({
      kind: "take",
      editId: "e1",
      takeId: "take-A",
      takeTime: 20,
    });
    expect(mapRenderedToSource(5.25, edits, ctx)).toEqual({
      kind: "take",
      editId: "e1",
      takeId: "take-A",
      takeTime: 20.75,
    });
    expect(mapRenderedToSource(6, edits, ctx)).toEqual({ kind: "source", time: 6 });
    expect(mapRenderedToSource(10, edits, ctx)).toEqual({ kind: "source", time: 10 });
    expect(mapRenderedToSource(3.25, edits, ctx)).toEqual({ kind: "insert", at: 4, offset: 0.25 });
    expect(mapRenderedToSource(1, edits, ctx)).toEqual({ kind: "source", time: 2 });
    expect(mapRenderedToSource(0, edits, ctx)).toEqual({ kind: "source", time: 0 });
    expect(mapRenderedToSource(11, edits, ctx)).toBeNull();
    expect(mapRenderedToSource(-1, edits, ctx)).toBeNull();
    expect(mapRenderedToSource(NaN, edits, ctx)).toBeNull();
  });

  it("maps take times to rendered times", () => {
    expect(mapTakeToRendered("e1", 20, edits, ctx)).toBe(4.5);
    expect(mapTakeToRendered("e1", 20.75, edits, ctx)).toBe(5.25);
    expect(mapTakeToRendered("e1", 21.5, edits, ctx)).toBe(6);
    expect(mapTakeToRendered("e1", 19.9, edits, ctx)).toBeNull(); // before the trim
    expect(mapTakeToRendered("e1", 21.6, edits, ctx)).toBeNull(); // after the trim
    expect(mapTakeToRendered("nope", 20, edits, ctx)).toBeNull(); // unknown edit
    expect(mapTakeToRendered("e1", NaN, edits, ctx)).toBeNull();
  });
});

describe("mapping edge cases", () => {
  it("plays an insert at a replacement's start before the take", () => {
    const ctx = { sourceDuration: 10, inserts: [{ at: 5, duration: 0.5 }] };
    const edits = [edit("e1", 5, 6, 20, 21)];
    expect(renderedDuration(edits, ctx)).toBe(10.5);
    expect(mapSourceToRendered(5, edits, ctx)).toBe(5.5);
    expect(mapTakeToRendered("e1", 20, edits, ctx)).toBe(5.5);
    expect(mapTakeToRendered("e1", 21, edits, ctx)).toBe(6.5);
    expect(mapRenderedToSource(5, edits, ctx)).toEqual({ kind: "insert", at: 5, offset: 0 });
    expect(mapRenderedToSource(5.5, edits, ctx)).toEqual({
      kind: "take",
      editId: "e1",
      takeId: "take-e1",
      takeTime: 20,
    });
    expect(mapRenderedToSource(6.5, edits, ctx)).toEqual({ kind: "source", time: 6 });
  });

  it("plays an insert at a replacement's end after the take", () => {
    const ctx = { sourceDuration: 10, inserts: [{ at: 6, duration: 0.5 }] };
    const edits = [edit("e1", 5, 6, 20, 21)];
    expect(renderedDuration(edits, ctx)).toBe(10.5);
    expect(mapSourceToRendered(6, edits, ctx)).toBe(6); // the take's rendered end, before the insert
    expect(mapRenderedToSource(6, edits, ctx)).toEqual({ kind: "insert", at: 6, offset: 0 });
    expect(mapRenderedToSource(6.5, edits, ctx)).toEqual({ kind: "source", time: 6 });
  });

  it("handles adjacent replacements sharing an endpoint", () => {
    const ctx = { sourceDuration: 10 };
    const edits = [edit("e1", 1, 2, 10, 11), edit("e2", 2, 3, 20, 21.5)];
    expect(validateReplacements(edits, ctx).ok).toBe(true);
    expect(renderedDuration(edits, ctx)).toBe(10.5);
    expect(mapSourceToRendered(2, edits, ctx)).toBe(2); // shared edge: the second take's start wins
    expect(mapTakeToRendered("e1", 11, edits, ctx)).toBe(2);
    expect(mapTakeToRendered("e2", 20, edits, ctx)).toBe(2);
    expect(mapRenderedToSource(2, edits, ctx)).toEqual({
      kind: "take",
      editId: "e2",
      takeId: "take-e2",
      takeTime: 20,
    });
  });

  it("handles takes longer and shorter than the interval they replace", () => {
    const ctx = { sourceDuration: 10 };
    const longer = [edit("e1", 5, 6, 20, 22)];
    expect(renderedDuration(longer, ctx)).toBe(11);
    expect(mapSourceToRendered(6, longer, ctx)).toBe(7);
    expect(mapRenderedToSource(7, longer, ctx)).toEqual({ kind: "source", time: 6 });

    const shorter = [edit("e1", 5, 6, 20, 20.25)];
    expect(renderedDuration(shorter, ctx)).toBe(9.25);
    expect(mapSourceToRendered(6, shorter, ctx)).toBe(5.25);
    expect(mapRenderedToSource(5.25, shorter, ctx)).toEqual({ kind: "source", time: 6 });
  });
});

describe("agreement with cuts.ts when there are no replacements", () => {
  const cuts = [
    { start: 1, end: 2 },
    { start: 5, end: 6.5 },
  ];
  const inserts = [
    { at: 3, duration: 0.5 },
    { at: 8, duration: 0.25 },
  ];
  const ctx = { sourceDuration: 10, cuts, inserts };

  it("computes the same rendered duration as editedDuration", () => {
    expect(renderedDuration([], ctx)).toBe(editedDuration(cuts, 10, inserts));
    expect(renderedDuration([], ctx)).toBe(8.25);
  });

  it("maps source times the same way as toEditedTime outside cuts", () => {
    for (const point of [0, 0.5, 1, 2, 2.5, 3, 4, 5, 6.5, 7, 8, 9, 10]) {
      expect(mapSourceToRendered(point, [], ctx)).toBe(toEditedTime(cuts, point, inserts));
    }
  });

  it("returns null strictly inside a cut, where toEditedTime clamps to the cut start", () => {
    expect(mapSourceToRendered(1.5, [], ctx)).toBeNull();
    expect(toEditedTime(cuts, 1.5, inserts)).toBe(1);
  });

  it("maps rendered times back the same way as toOriginalTime outside inserts", () => {
    for (const point of [0.5, 1.5, 3.5, 4.5, 5.5, 7, 7.5, 8.25]) {
      expect(mapRenderedToSource(point, [], ctx)).toEqual({
        kind: "source",
        time: toOriginalTime(cuts, point, inserts),
      });
    }
  });

  it("reports inserted pauses as inserts", () => {
    expect(mapRenderedToSource(2.25, [], ctx)).toEqual({ kind: "insert", at: 3, offset: 0.25 });
    expect(toOriginalTime(cuts, 2.25, inserts)).toBe(3); // cuts.ts reports the pause's point
  });

  it("round-trips source points outside cuts", () => {
    for (const point of [0, 0.5, 2, 2.5, 3, 4, 6.5, 7, 8, 9]) {
      const rendered = mapSourceToRendered(point, [], ctx);
      expect(rendered).not.toBeNull();
      expect(mapRenderedToSource(rendered!, [], ctx)).toEqual({ kind: "source", time: point });
    }
  });

  it("agrees on inserts at cut edges, inside cuts and at the same point", () => {
    // an insert strictly inside a cut does not play, in both
    const insideCut = {
      sourceDuration: 10,
      cuts: [{ start: 1, end: 3 }],
      inserts: [{ at: 2, duration: 0.5 }],
    };
    expect(renderedDuration([], insideCut)).toBe(8);
    expect(renderedDuration([], insideCut)).toBe(editedDuration(insideCut.cuts, 10, insideCut.inserts));

    // inserts at a cut's edges play, in both
    const atEdges = {
      sourceDuration: 10,
      cuts: [{ start: 1, end: 2 }],
      inserts: [
        { at: 1, duration: 0.5 },
        { at: 2, duration: 0.25 },
      ],
    };
    expect(renderedDuration([], atEdges)).toBe(9.75);
    expect(renderedDuration([], atEdges)).toBe(editedDuration(atEdges.cuts, 10, atEdges.inserts));

    // two inserts at the same point add up, in both
    const samePoint = {
      sourceDuration: 10,
      inserts: [
        { at: 4, duration: 0.25 },
        { at: 4, duration: 0.25 },
      ],
    };
    expect(renderedDuration([], samePoint)).toBe(10.5);
    expect(renderedDuration([], samePoint)).toBe(editedDuration([], 10, samePoint.inserts));
  });
});

describe("migrateLegacySave", () => {
  it("migrates a save of cuts and inserts to version 1 with no edits", () => {
    const result = migrateLegacySave({
      cuts: [{ start: 1, end: 2 }],
      inserts: [{ at: 3, duration: 0.5 }],
    });
    if (!result.ok) throw new Error("expected ok");
    expect(result.save).toEqual({
      version: 1,
      edits: [],
      cuts: [{ start: 1, end: 2 }],
      inserts: [{ at: 3, duration: 0.5 }],
    });
    expect(migrateLegacySave({ cuts: [], inserts: [] }).ok).toBe(true);
  });

  it("rounds cuts and inserts to milliseconds", () => {
    const result = migrateLegacySave({
      cuts: [{ start: 1.0004, end: 2.0006 }],
      inserts: [{ at: 3.0006, duration: 0.5004 }],
    });
    if (!result.ok) throw new Error("expected ok");
    expect(result.save.cuts).toEqual([{ start: 1, end: 2.001 }]);
    expect(result.save.inserts).toEqual([{ at: 3.001, duration: 0.5 }]);
  });

  it("migrates legacy replacements, giving missing ids deterministic ones", () => {
    const legacy = {
      replacements: [
        { takeId: "t1", from: 1, to: 2, takeStart: 10, takeEnd: 11 },
        { id: "keep", takeId: "t2", from: 3, to: 4, takeStart: 0, takeEnd: 0.5 },
      ],
    };
    const first = migrateLegacySave(legacy);
    const second = migrateLegacySave(legacy);
    if (!first.ok || !second.ok) throw new Error("expected ok");
    expect(first.save.edits).toEqual([
      {
        version: 1,
        id: "legacy-replacement-1",
        takeId: "t1",
        source: { start: 1, end: 2 },
        take: { start: 10, end: 11 },
      },
      {
        version: 1,
        id: "keep",
        takeId: "t2",
        source: { start: 3, end: 4 },
        take: { start: 0, end: 0.5 },
      },
    ]);
    expect(JSON.stringify(second.save)).toBe(JSON.stringify(first.save));
    expect(first.save.cuts).toEqual([]);
    expect(first.save.inserts).toEqual([]);
  });

  it("ids legacy replacements by input index and sorts the output by source", () => {
    const result = migrateLegacySave({
      replacements: [
        { takeId: "t2", from: 5, to: 6, takeStart: 0, takeEnd: 1 },
        { takeId: "t1", from: 1, to: 2, takeStart: 0, takeEnd: 1 },
      ],
    });
    if (!result.ok) throw new Error("expected ok");
    expect(result.save.edits.map((e) => e.id)).toEqual(["legacy-replacement-2", "legacy-replacement-1"]);
    expect(result.save.edits.map((e) => e.source.start)).toEqual([1, 5]);
  });

  it("rounds legacy replacement intervals", () => {
    const result = migrateLegacySave({
      replacements: [{ takeId: "t1", from: 1.0004, to: 2.0006, takeStart: 0.0004, takeEnd: 1.2346 }],
    });
    if (!result.ok) throw new Error("expected ok");
    expect(result.save.edits[0]).toEqual({
      version: 1,
      id: "legacy-replacement-1",
      takeId: "t1",
      source: { start: 1, end: 2.001 },
      take: { start: 0, end: 1.235 },
    });
  });

  it("passes a version-1 save through normalized", () => {
    const result = migrateLegacySave({
      version: 1,
      edits: [edit("b", 3, 4), edit("a", 1.0004, 2.0006)],
      cuts: [{ start: 1.0004, end: 2.0006 }],
      inserts: [{ at: 3.0006, duration: 0.5004 }],
    });
    if (!result.ok) throw new Error("expected ok");
    expect(result.save.edits.map((e) => e.id)).toEqual(["a", "b"]);
    expect(result.save.edits[0]!.source).toEqual({ start: 1, end: 2.001 });
    expect(result.save.cuts).toEqual([{ start: 1, end: 2.001 }]);
    expect(result.save.inserts).toEqual([{ at: 3.001, duration: 0.5 }]);
  });

  it("accepts a version-1 edit that omits its version field", () => {
    const result = migrateLegacySave({
      version: 1,
      edits: [{ id: "x", takeId: "t", source: { start: 1, end: 2 }, take: { start: 0, end: 1 } }],
    });
    if (!result.ok) throw new Error("expected ok");
    expect(result.save.edits[0]!.version).toBe(1);
    expect(result.save.edits[0]!.id).toBe("x");
  });

  it("rejects unsupported save versions", () => {
    const result = migrateLegacySave({ version: 2, edits: [] });
    if (result.ok) throw new Error("expected ok:false");
    expect(codes(result.errors)).toEqual(["unsupported-version"]);
  });

  it("rejects garbage saves without throwing", () => {
    const garbage: unknown[] = [
      null,
      undefined,
      42,
      "x",
      [],
      {},
      { foo: 1 },
      { replacements: "x" },
      { replacements: [{ from: 1, to: 2, takeStart: 0, takeEnd: 1 }] }, // no takeId
      { replacements: [{ takeId: "t", from: 2, to: 1, takeStart: 0, takeEnd: 1 }] }, // from > to
      { replacements: [{ takeId: "t", from: 1, to: 2, takeStart: 0, takeEnd: 0 }] }, // empty take
      { cuts: "x" },
      { version: 1, edits: "x" },
    ];
    for (const value of garbage) {
      const result = migrateLegacySave(value);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected ok:false");
      expect(result.errors.length).toBeGreaterThan(0);
      for (const error of result.errors) {
        expect(error.code.length).toBeGreaterThan(0);
        expect(error.message.length).toBeGreaterThan(0);
      }
    }
  });
});
