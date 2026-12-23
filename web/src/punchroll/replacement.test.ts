import { describe, expect, it } from "vitest";
import { editedDuration, toEditedTime, toOriginalTime } from "../transcript/cuts";
import type { ReplacementEdit, ReplacementError } from "./replacement";
import {
  createReplacement,
  mapRenderedToSource,
  mapSourceToRendered,
  mapTakeToRendered,
  migrateLegacySave,
  renderedDuration,
  validateReplacements,
} from "./replacement";

const edit = (
  id: string,
  source: { start: number; end: number },
  take = { start: 0, end: 1 },
  takeId = "take",
): ReplacementEdit => ({ version: 1, id, takeId, source, take });

const codes = (errors: readonly ReplacementError[]) => errors.map((e) => e.code);

describe("createReplacement", () => {
  it("builds a version-1 edit rounded to the nearest millisecond", () => {
    const result = createReplacement({
      id: "a",
      takeId: "t",
      source: { start: 0.0004, end: 1.0004 },
      take: { start: 0.0004, end: 0.5004 },
    });
    expect(result).toEqual({
      ok: true,
      edit: { version: 1, id: "a", takeId: "t", source: { start: 0, end: 1 }, take: { start: 0, end: 0.5 } },
    });
  });

  it("rejects unusable intervals with invalid-interval", () => {
    for (const source of [
      { start: 1, end: 1 },
      { start: 2, end: 1 },
      { start: -1, end: 2 },
      { start: Number.NaN, end: 2 },
      { start: 0, end: Number.POSITIVE_INFINITY },
    ]) {
      const result = createReplacement({ id: "a", takeId: "t", source, take: { start: 0, end: 1 } });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(codes(result.errors)).toContain("invalid-interval");
    }
    const badTake = createReplacement({ id: "a", takeId: "t", source: { start: 0, end: 1 }, take: { start: 0, end: 0 } });
    expect(badTake.ok).toBe(false);
    if (!badTake.ok) expect(codes(badTake.errors)).toContain("invalid-interval");
  });

  it("checks the interval after rounding, so a sub-millisecond interval can collapse", () => {
    const collapsed = createReplacement({
      id: "a",
      takeId: "t",
      source: { start: 0.0014, end: 0.00149 },
      take: { start: 0, end: 1 },
    });
    expect(collapsed.ok).toBe(false);
    if (!collapsed.ok) expect(codes(collapsed.errors)).toContain("invalid-interval");
    const survives = createReplacement({
      id: "a",
      takeId: "t",
      source: { start: 0.0004, end: 0.0006 },
      take: { start: 0, end: 1 },
    });
    expect(survives).toEqual({
      ok: true,
      edit: { version: 1, id: "a", takeId: "t", source: { start: 0, end: 0.001 }, take: { start: 0, end: 1 } },
    });
  });

  it("rejects a missing id and never throws on garbage", () => {
    const noId = createReplacement({ id: "", takeId: "t", source: { start: 0, end: 1 }, take: { start: 0, end: 1 } });
    expect(noId.ok).toBe(false);
    if (!noId.ok) expect(codes(noId.errors)).toContain("invalid-edit");
    expect(() => createReplacement(null as never)).not.toThrow();
    expect(createReplacement(null as never).ok).toBe(false);
  });
});

describe("validateReplacements", () => {
  const ctx = { sourceDuration: 10 };

  it("accepts a valid set, sorted by source start and rounded, without mutating the input", () => {
    const edits = [edit("b", { start: 2.0004, end: 3 }), edit("a", { start: 0, end: 1 })];
    const before = JSON.stringify(edits);
    const result = validateReplacements(edits, ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.edits.map((e) => e.id)).toEqual(["a", "b"]);
      expect(result.edits[1]).toEqual({
        version: 1,
        id: "b",
        takeId: "take",
        source: { start: 2, end: 3 },
        take: { start: 0, end: 1 },
      });
    }
    expect(JSON.stringify(edits)).toBe(before);
    expect(validateReplacements([], ctx)).toEqual({ ok: true, edits: [] });
  });

  it("rejects unsupported versions", () => {
    const v2 = { ...edit("a", { start: 0, end: 1 }), version: 2 };
    const result = validateReplacements([v2 as ReplacementEdit], ctx);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(codes(result.errors)).toContain("unsupported-version");
      expect(result.errors[0]?.editId).toBe("a");
    }
    const noVersion = { id: "a", takeId: "take", source: { start: 0, end: 1 }, take: { start: 0, end: 1 } };
    const r2 = validateReplacements([noVersion as unknown as ReplacementEdit], ctx);
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(codes(r2.errors)).toContain("unsupported-version");
  });

  it("rejects invalid intervals in source and take, with messages", () => {
    const result = validateReplacements(
      [edit("a", { start: 1, end: 1 }), edit("b", { start: 0, end: 1 }, { start: 0, end: 0 })],
      ctx,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(codes(result.errors).filter((c) => c === "invalid-interval")).toHaveLength(2);
      expect(result.errors.every((e) => e.message.length > 0)).toBe(true);
    }
  });

  it("rejects source intervals past the source duration but allows ending exactly at it", () => {
    const over = validateReplacements([edit("a", { start: 8, end: 10.5 })], ctx);
    expect(over.ok).toBe(false);
    if (!over.ok) expect(codes(over.errors)).toContain("out-of-bounds");
    expect(validateReplacements([edit("a", { start: 8, end: 10 })], ctx).ok).toBe(true);
  });

  it("rejects duplicate ids", () => {
    const result = validateReplacements([edit("a", { start: 0, end: 1 }), edit("a", { start: 2, end: 3 })], ctx);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(codes(result.errors)).toContain("duplicate-id");
  });

  it("rejects overlapping replacements but allows adjacent spans sharing an endpoint", () => {
    const overlap = validateReplacements([edit("a", { start: 0, end: 2 }), edit("b", { start: 1, end: 3 })], ctx);
    expect(overlap.ok).toBe(false);
    if (!overlap.ok) expect(codes(overlap.errors)).toContain("overlap");
    const adjacent = validateReplacements([edit("a", { start: 0, end: 1 }), edit("b", { start: 1, end: 2 })], ctx);
    expect(adjacent.ok).toBe(true);
  });

  it("rejects cuts overlapping a replacement but allows touching", () => {
    const base = { sourceDuration: 10, cuts: [{ start: 2, end: 4 }] };
    const hit = validateReplacements([edit("a", { start: 1, end: 3 })], base);
    expect(hit.ok).toBe(false);
    if (!hit.ok) expect(codes(hit.errors)).toContain("cut-intersection");
    expect(validateReplacements([edit("a", { start: 1, end: 2 })], base).ok).toBe(true); // touches at 2
    expect(validateReplacements([edit("a", { start: 4, end: 5 })], base).ok).toBe(true); // touches at 4
  });

  it("rejects inserted pauses strictly inside a replacement but allows them at the edges", () => {
    const base = { sourceDuration: 10, inserts: [{ at: 2, duration: 0.5 }] };
    const hit = validateReplacements([edit("a", { start: 1, end: 3 })], base);
    expect(hit.ok).toBe(false);
    if (!hit.ok) expect(codes(hit.errors)).toContain("insert-intersection");
    expect(validateReplacements([edit("a", { start: 2, end: 3 })], base).ok).toBe(true); // at the start edge
    expect(validateReplacements([edit("a", { start: 1, end: 2 })], base).ok).toBe(true); // at the end edge
  });

  it("rounds the context to milliseconds before checking intersections", () => {
    // The cut rounds to [2, 3) and the insert to 2: both touch the edit's end edge.
    const touching = { sourceDuration: 10, cuts: [{ start: 2.0004, end: 3 }], inserts: [{ at: 1.9996, duration: 0.5 }] };
    expect(validateReplacements([edit("a", { start: 1, end: 2 })], touching).ok).toBe(true);
    // This cut rounds to [1.5, 2), which overlaps the edit.
    const overlapping = { sourceDuration: 10, cuts: [{ start: 1.5, end: 2.0004 }] };
    const result = validateReplacements([edit("a", { start: 1, end: 2 })], overlapping);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(codes(result.errors)).toContain("cut-intersection");
  });

  it("never throws on garbage", () => {
    expect(() => validateReplacements(null as never, null as never)).not.toThrow();
    expect(validateReplacements(null as never, null as never).ok).toBe(false);
    expect(validateReplacements([], null as never)).toEqual({ ok: true, edits: [] });
    const result = validateReplacements([null, 42, "x"] as never, ctx);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(codes(result.errors)).toEqual(["invalid-edit", "invalid-edit", "invalid-edit"]);
  });
});

describe("renderedDuration", () => {
  it("agrees with editedDuration when there are no replacements", () => {
    const combos: { cuts: { start: number; end: number }[]; inserts: { at: number; duration: number }[]; duration: number }[] = [
      { cuts: [], inserts: [], duration: 10 },
      { cuts: [{ start: 1, end: 2 }, { start: 5, end: 6 }], inserts: [], duration: 10 },
      { cuts: [], inserts: [{ at: 0, duration: 0.5 }, { at: 10, duration: 1 }], duration: 10 },
      {
        cuts: [{ start: 1, end: 2 }, { start: 5, end: 6 }],
        inserts: [{ at: 3, duration: 0.25 }, { at: 6, duration: 1 }],
        duration: 10,
      },
      { cuts: [{ start: 9, end: 12 }], inserts: [], duration: 10 }, // clipped at the end
    ];
    for (const { cuts, inserts, duration } of combos) {
      const c = { sourceDuration: duration, cuts, inserts };
      expect(renderedDuration([], c)).toBeCloseTo(editedDuration(cuts, duration, inserts), 9);
    }
  });

  it("substitutes take trims whose length differs from the source interval", () => {
    const shorter = [edit("a", { start: 2, end: 4 }, { start: 1, end: 2 })]; // 2s -> 1s
    expect(renderedDuration(shorter, { sourceDuration: 10 })).toBe(9);
    const longer = [edit("a", { start: 2, end: 3 }, { start: 0, end: 2 })]; // 1s -> 2s
    expect(renderedDuration(longer, { sourceDuration: 10 })).toBe(11);
  });

  it("combines replacements with cuts and inserts", () => {
    const edits = [edit("e", { start: 2, end: 4 }, { start: 0, end: 1 }, "t")];
    const c = { sourceDuration: 10, cuts: [{ start: 7, end: 8 }], inserts: [{ at: 9, duration: 0.5 }] };
    expect(renderedDuration(edits, c)).toBe(8.5);
  });
});

describe("mapSourceToRendered", () => {
  it("maps source times through replacements, cuts and inserts", () => {
    const edits = [edit("e", { start: 2, end: 4 }, { start: 0, end: 1 }, "t")];
    const c = { sourceDuration: 10, cuts: [{ start: 7, end: 8 }], inserts: [{ at: 9, duration: 0.5 }] };
    expect(mapSourceToRendered(1, edits, c)).toBe(1);
    expect(mapSourceToRendered(2, edits, c)).toBe(2); // replacement start -> take rendered start
    expect(mapSourceToRendered(3, edits, c)).toBeNull(); // inside the replaced interval
    expect(mapSourceToRendered(4, edits, c)).toBe(3); // replacement end -> take rendered end
    expect(mapSourceToRendered(5, edits, c)).toBe(4);
    expect(mapSourceToRendered(7, edits, c)).toBe(6); // cut start
    expect(mapSourceToRendered(7.5, edits, c)).toBeNull(); // inside the cut
    expect(mapSourceToRendered(8, edits, c)).toBe(6); // cut end
    expect(mapSourceToRendered(9, edits, c)).toBe(7.5); // after the insert at 9
    expect(mapSourceToRendered(10, edits, c)).toBe(8.5); // source end -> rendered end
  });

  it("returns null outside the source", () => {
    const c = { sourceDuration: 10 };
    expect(mapSourceToRendered(-0.5, [], c)).toBeNull();
    expect(mapSourceToRendered(10.5, [], c)).toBeNull();
    expect(mapSourceToRendered(Number.NaN, [], c)).toBeNull();
  });

  it("shares the boundary point between adjacent replacements", () => {
    const edits = [
      edit("a", { start: 0, end: 1 }, { start: 0, end: 1 }, "ta"),
      edit("b", { start: 1, end: 2 }, { start: 0, end: 2 }, "tb"),
    ];
    const c = { sourceDuration: 3 };
    expect(renderedDuration(edits, c)).toBe(4);
    expect(mapSourceToRendered(1, edits, c)).toBe(1);
  });

  it("agrees with toEditedTime when there are no replacements", () => {
    const cuts = [
      { start: 1, end: 2 },
      { start: 5, end: 6 },
    ];
    const inserts = [
      { at: 3, duration: 0.25 },
      { at: 6, duration: 1 },
    ];
    const c = { sourceDuration: 10, cuts, inserts };
    for (let i = 0; i <= 80; i++) {
      const t = i * 0.125;
      const inside = cuts.some((cut) => t > cut.start && t < cut.end);
      const mapped = mapSourceToRendered(t, [], c);
      if (inside) expect(mapped).toBeNull();
      else expect(mapped).toBeCloseTo(toEditedTime(cuts, t, inserts), 9);
    }
  });
});

describe("mapRenderedToSource", () => {
  it("reports where a rendered time comes from", () => {
    const edits = [edit("e", { start: 2, end: 4 }, { start: 0, end: 1 }, "t")];
    const c = { sourceDuration: 10, cuts: [{ start: 7, end: 8 }], inserts: [{ at: 9, duration: 0.5 }] };
    expect(mapRenderedToSource(1, edits, c)).toEqual({ kind: "source", time: 1 });
    expect(mapRenderedToSource(2, edits, c)).toEqual({ kind: "take", editId: "e", takeId: "t", takeTime: 0 });
    expect(mapRenderedToSource(2.5, edits, c)).toEqual({ kind: "take", editId: "e", takeId: "t", takeTime: 0.5 });
    expect(mapRenderedToSource(3, edits, c)).toEqual({ kind: "source", time: 4 });
    expect(mapRenderedToSource(6, edits, c)).toEqual({ kind: "source", time: 8 });
    expect(mapRenderedToSource(7, edits, c)).toEqual({ kind: "insert", at: 9, offset: 0 });
    expect(mapRenderedToSource(7.25, edits, c)).toEqual({ kind: "insert", at: 9, offset: 0.25 });
    expect(mapRenderedToSource(7.5, edits, c)).toEqual({ kind: "source", time: 9 });
    expect(mapRenderedToSource(8.5, edits, c)).toEqual({ kind: "source", time: 10 }); // exact duration -> source end
    expect(mapRenderedToSource(9, edits, c)).toBeNull();
    expect(mapRenderedToSource(-1, edits, c)).toBeNull();
  });

  it("inverts mapSourceToRendered and mapTakeToRendered", () => {
    const edits = [edit("e", { start: 2, end: 4 }, { start: 0, end: 1 }, "t")];
    const c = { sourceDuration: 10 };
    for (const t of [0, 1, 5, 9.5]) {
      const r = mapSourceToRendered(t, edits, c);
      expect(r).not.toBeNull();
      expect(mapRenderedToSource(r!, edits, c)).toEqual({ kind: "source", time: t });
    }
    // The replacement start inverts to the take start; the replacement end to the source point after it.
    expect(mapRenderedToSource(mapSourceToRendered(2, edits, c)!, edits, c)).toEqual({
      kind: "take",
      editId: "e",
      takeId: "t",
      takeTime: 0,
    });
    expect(mapRenderedToSource(mapSourceToRendered(4, edits, c)!, edits, c)).toEqual({ kind: "source", time: 4 });
    for (const tt of [0, 0.25, 0.5]) {
      const r = mapTakeToRendered("e", tt, edits, c);
      expect(r).not.toBeNull();
      expect(mapRenderedToSource(r!, edits, c)).toEqual({ kind: "take", editId: "e", takeId: "t", takeTime: tt });
    }
    // The trim is closed for mapTakeToRendered, but the boundary belongs to the later segment here.
    expect(mapTakeToRendered("e", 1, edits, c)).toBe(3);
    expect(mapRenderedToSource(3, edits, c)).toEqual({ kind: "source", time: 4 });
  });

  it("agrees with toOriginalTime when there are no replacements", () => {
    const cuts = [
      { start: 1, end: 2 },
      { start: 5, end: 6 },
    ];
    const inserts = [
      { at: 3, duration: 0.25 },
      { at: 6, duration: 1 },
    ];
    const c = { sourceDuration: 10, cuts, inserts };
    // Rendered spans of the two inserts: [2, 2.25) and [4.25, 5.25).
    const insertSpans = [
      { from: 2, to: 2.25, at: 3 },
      { from: 4.25, to: 5.25, at: 6 },
    ];
    for (let i = 0; i <= 74; i++) {
      const r = i * 0.125;
      const span = insertSpans.find((s) => r >= s.from && r < s.to);
      const mapped = mapRenderedToSource(r, [], c);
      if (span) {
        expect(mapped?.kind).toBe("insert");
        if (mapped?.kind === "insert") {
          expect(mapped.at).toBe(span.at);
          expect(mapped.offset).toBeCloseTo(r - span.from, 9);
        }
      } else {
        expect(mapped?.kind).toBe("source");
        if (mapped?.kind === "source") expect(mapped.time).toBeCloseTo(toOriginalTime(cuts, r, inserts), 9);
      }
    }
  });

  it("documents the one boundary where toOriginalTime differs", () => {
    // An insert exactly at a cut's start plays first; at the rendered point exactly at that
    // insert's end, toOriginalTime returns the insert point while this module returns the
    // source segment after the cut.
    const cuts = [{ start: 1, end: 2 }];
    const inserts = [{ at: 1, duration: 0.5 }];
    const c = { sourceDuration: 8, cuts, inserts };
    expect(toOriginalTime(cuts, 1.5, inserts)).toBe(1);
    expect(mapRenderedToSource(1.5, [], c)).toEqual({ kind: "source", time: 2 });
    // Everywhere else they agree, including the cut's own rendered point:
    expect(mapRenderedToSource(1, [], c)).toEqual({ kind: "insert", at: 1, offset: 0 });
    expect(toOriginalTime(cuts, 1, inserts)).toBe(1);
  });
});

describe("mapTakeToRendered", () => {
  it("maps take times inside the trim, closed at both ends, and null outside or unknown", () => {
    const edits = [edit("e", { start: 2, end: 4 }, { start: 1, end: 2 }, "t")];
    const c = { sourceDuration: 10 };
    expect(mapTakeToRendered("e", 1, edits, c)).toBe(2);
    expect(mapTakeToRendered("e", 1.5, edits, c)).toBe(2.5);
    expect(mapTakeToRendered("e", 2, edits, c)).toBe(3); // the trim is closed at the end
    expect(mapTakeToRendered("e", 0.5, edits, c)).toBeNull();
    expect(mapTakeToRendered("e", 2.5, edits, c)).toBeNull();
    expect(mapTakeToRendered("nope", 1.5, edits, c)).toBeNull();
    expect(mapTakeToRendered("e", Number.NaN, edits, c)).toBeNull();
  });

  it("maps adjacent replacements' shared boundary consistently", () => {
    const edits = [
      edit("a", { start: 0, end: 1 }, { start: 0, end: 1 }, "ta"),
      edit("b", { start: 1, end: 2 }, { start: 0, end: 2 }, "tb"),
    ];
    const c = { sourceDuration: 3 };
    expect(mapTakeToRendered("a", 1, edits, c)).toBe(1);
    expect(mapTakeToRendered("b", 0, edits, c)).toBe(1);
    expect(mapRenderedToSource(1, edits, c)).toEqual({ kind: "take", editId: "b", takeId: "tb", takeTime: 0 });
  });
});

describe("migrateLegacySave", () => {
  it("migrates a plain cuts/inserts save to version 1 with no edits", () => {
    const result = migrateLegacySave({ cuts: [{ start: 1, end: 2 }], inserts: [{ at: 3, duration: 0.5 }] });
    expect(result).toEqual({
      ok: true,
      save: { version: 1, edits: [], cuts: [{ start: 1, end: 2 }], inserts: [{ at: 3, duration: 0.5 }] },
    });
  });

  it("migrates legacy replacements, giving missing ids a deterministic non-empty id", () => {
    const legacy = { replacements: [{ takeId: "t", from: 1, to: 2, takeStart: 0, takeEnd: 1 }] };
    const first = migrateLegacySave(legacy);
    const second = migrateLegacySave(legacy);
    expect(first).toEqual(second);
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.save.edits).toEqual([
        { version: 1, id: "legacy-0", takeId: "t", source: { start: 1, end: 2 }, take: { start: 0, end: 1 } },
      ]);
      expect(first.save.edits[0]!.id.length).toBeGreaterThan(0);
    }
  });

  it("keeps explicit ids and carries cuts and inserts over", () => {
    const result = migrateLegacySave({
      replacements: [{ id: "x", takeId: "t", from: 1, to: 2, takeStart: 0, takeEnd: 1 }],
      cuts: [{ start: 5, end: 6 }],
      inserts: [{ at: 7, duration: 0.5 }],
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.save.edits[0]?.id).toBe("x");
      expect(result.save.cuts).toEqual([{ start: 5, end: 6 }]);
      expect(result.save.inserts).toEqual([{ at: 7, duration: 0.5 }]);
    }
  });

  it("passes a version-1 save through normalized (rounded and sorted)", () => {
    const result = migrateLegacySave({
      version: 1,
      edits: [
        { version: 1, id: "b", takeId: "t", source: { start: 2.0004, end: 3 }, take: { start: 0, end: 1 } },
        { version: 1, id: "a", takeId: "t", source: { start: 1, end: 1.5 }, take: { start: 0, end: 1 } },
      ],
      cuts: [{ start: 6.0004, end: 7 }],
      inserts: [{ at: 8.0004, duration: 0.5 }],
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.save.edits.map((e) => e.id)).toEqual(["a", "b"]);
      expect(result.save.edits[1]?.source).toEqual({ start: 2, end: 3 });
      expect(result.save.cuts).toEqual([{ start: 6, end: 7 }]);
      expect(result.save.inserts).toEqual([{ at: 8, duration: 0.5 }]);
    }
  });

  it("rejects unrecognized shapes", () => {
    for (const garbage of [
      null,
      42,
      "x",
      [],
      {},
      { version: 2 },
      { version: 1, edits: "no" },
      { replacements: "no" },
      { cuts: "no" },
    ]) {
      expect(migrateLegacySave(garbage).ok).toBe(false);
    }
    const v2 = migrateLegacySave({ version: 2, cuts: [] });
    expect(v2.ok).toBe(false);
    if (!v2.ok) expect(codes(v2.errors)).toContain("unsupported-version");
  });

  it("rejects invalid content with the usual codes", () => {
    const badInterval = migrateLegacySave({ replacements: [{ takeId: "t", from: 2, to: 1, takeStart: 0, takeEnd: 1 }] });
    expect(badInterval.ok).toBe(false);
    if (!badInterval.ok) expect(codes(badInterval.errors)).toContain("invalid-interval");
    const overlap = migrateLegacySave({
      replacements: [
        { takeId: "t", from: 0, to: 2, takeStart: 0, takeEnd: 1 },
        { takeId: "t", from: 1, to: 3, takeStart: 0, takeEnd: 1 },
      ],
    });
    expect(overlap.ok).toBe(false);
    if (!overlap.ok) expect(codes(overlap.errors)).toContain("overlap");
    const cutHit = migrateLegacySave({
      replacements: [{ takeId: "t", from: 1, to: 3, takeStart: 0, takeEnd: 1 }],
      cuts: [{ start: 2, end: 4 }],
    });
    expect(cutHit.ok).toBe(false);
    if (!cutHit.ok) expect(codes(cutHit.errors)).toContain("cut-intersection");
  });
});
