import { describe, expect, it } from "vitest";
import {
  createReplacement,
  mapRenderedToSource,
  mapSourceToRendered,
  mapTakeToRendered,
  migrateLegacySave,
  renderedDuration,
  validateReplacements,
  type ReplacementEdit,
} from "./replacement";

const mk = (id: string, s0: number, s1: number, t0 = 0, t1 = 1, takeId = "take-1"): ReplacementEdit => {
  const r = createReplacement({ id, takeId, source: { start: s0, end: s1 }, take: { start: t0, end: t1 } });
  if (!r.ok) throw new Error("bad fixture");
  return r.edit;
};
const codes = (r: { ok: boolean; errors?: { code: string }[] }) => (r.ok ? [] : r.errors!.map((e) => e.code));
const ctx = { sourceDuration: 10 };

describe("createReplacement", () => {
  it("rounds to milliseconds", () => {
    const e = mk("a", 1.0004, 2.0006, 0.0004, 0.9996);
    expect(e).toEqual({ version: 1, id: "a", takeId: "take-1", source: { start: 1, end: 2.001 }, take: { start: 0, end: 1 } });
  });
  it("rejects bad intervals", () => {
    for (const [s, t] of [
      [{ start: 2, end: 2 }, { start: 0, end: 1 }],
      [{ start: -1, end: 2 }, { start: 0, end: 1 }],
      [{ start: 1, end: 2 }, { start: 0, end: NaN }],
      [{ start: 1, end: 2 }, { start: 1, end: 0.5 }],
      [{ start: 1, end: 1.0001 }, { start: 0, end: 1 }],
    ] as const) {
      const r = createReplacement({ id: "a", takeId: "t", source: s, take: t });
      expect(codes(r)).toEqual(["invalid-interval"]);
    }
  });
});

describe("validateReplacements", () => {
  it("sorts without mutating", () => {
    const input = [mk("b", 5, 6), mk("a", 1, 2)];
    const r = validateReplacements(input, ctx);
    expect(r.ok && r.edits.map((e) => e.id)).toEqual(["a", "b"]);
    expect(input.map((e) => e.id)).toEqual(["b", "a"]);
  });
  it("allows adjacent spans and edge touching cuts and inserts", () => {
    const r = validateReplacements([mk("a", 1, 2), mk("b", 2, 3)], {
      sourceDuration: 10,
      cuts: [{ start: 0, end: 1 }, { start: 3, end: 4 }],
      inserts: [{ at: 1, duration: 1 }, { at: 3, duration: 1 }],
    });
    expect(r.ok).toBe(true);
  });
  it("rejects overlap, with a message", () => {
    const r = validateReplacements([mk("a", 1, 3), mk("b", 2, 4)], ctx);
    expect(codes(r)).toEqual(["overlap"]);
    expect(!r.ok && r.errors[0]!.message.length).toBeGreaterThan(10);
  });
  it("rounding makes spans adjacent", () => {
    expect(validateReplacements([mk("a", 1, 2.0004), mk("b", 2, 3)], ctx).ok).toBe(true);
  });
  it("rejects cut and insert intersections", () => {
    const r = validateReplacements([mk("a", 1, 3)], {
      sourceDuration: 10,
      cuts: [{ start: 2.5, end: 4 }],
      inserts: [{ at: 2, duration: 1 }],
    });
    expect(codes(r).sort()).toEqual(["cut-intersection", "insert-intersection"]);
  });
  it("rejects duplicates, bounds and versions without throwing", () => {
    expect(codes(validateReplacements([mk("a", 1, 2), mk("a", 3, 4)], ctx))).toEqual(["duplicate-id"]);
    expect(codes(validateReplacements([mk("a", 9, 11)], ctx))).toEqual(["out-of-bounds"]);
    const v2 = { ...mk("a", 1, 2), version: 2 } as unknown as ReplacementEdit;
    expect(codes(validateReplacements([v2], ctx))).toEqual(["unsupported-version"]);
    expect(validateReplacements([null as never], ctx).ok).toBe(false);
  });
});

describe("mapping", () => {
  // source 0-10; a: 2-4 replaced by 3s take (trim 1-4); cut 6-7; insert 8 for 0.5s
  const edits = [mk("a", 2, 4, 1, 4)];
  const c = { sourceDuration: 10, cuts: [{ start: 6, end: 7 }], inserts: [{ at: 8, duration: 0.5 }] };
  it("computes duration", () => {
    expect(renderedDuration(edits, c)).toBe(10 - 2 + 3 - 1 + 0.5);
    expect(renderedDuration([], { sourceDuration: 10 })).toBe(10);
  });
  it("maps source to rendered", () => {
    expect(mapSourceToRendered(1, edits, c)).toBe(1);
    expect(mapSourceToRendered(2, edits, c)).toBe(2);
    expect(mapSourceToRendered(3, edits, c)).toBeNull();
    expect(mapSourceToRendered(4, edits, c)).toBe(5);
    expect(mapSourceToRendered(5, edits, c)).toBe(6);
    expect(mapSourceToRendered(6.5, edits, c)).toBeNull();
    expect(mapSourceToRendered(7, edits, c)).toBe(7);
    expect(mapSourceToRendered(9, edits, c)).toBe(8.5 + 1);
    expect(mapSourceToRendered(11, edits, c)).toBeNull();
  });
  it("maps rendered to source", () => {
    expect(mapRenderedToSource(1, edits, c)).toEqual({ kind: "source", time: 1 });
    expect(mapRenderedToSource(3, edits, c)).toEqual({ kind: "take", editId: "a", takeId: "take-1", takeTime: 2 });
    expect(mapRenderedToSource(6.5, edits, c)).toEqual({ kind: "source", time: 5.5 });
    expect(mapRenderedToSource(8.25, edits, c)).toEqual({ kind: "insert", at: 8, offset: 0.25 });
    expect(mapRenderedToSource(10.5, edits, c)).toEqual({ kind: "source", time: 10 });
    expect(mapRenderedToSource(10.6, edits, c)).toBeNull();
    expect(mapRenderedToSource(-1, edits, c)).toBeNull();
  });
  it("maps take times", () => {
    expect(mapTakeToRendered("a", 1, edits, c)).toBe(2);
    expect(mapTakeToRendered("a", 4, edits, c)).toBe(5);
    expect(mapTakeToRendered("a", 4.5, edits, c)).toBeNull();
    expect(mapTakeToRendered("zzz", 2, edits, c)).toBeNull();
  });
  it("handles adjacent spans of unequal duration", () => {
    const e = [mk("a", 1, 2, 0, 3), mk("b", 2, 3, 0, 0.5, "take-2")];
    const x = { sourceDuration: 4 };
    expect(renderedDuration(e, x)).toBe(1 + 3 + 0.5 + 1);
    expect(mapSourceToRendered(2, e, x)).toBe(4);
    expect(mapRenderedToSource(4.2, e, x)).toEqual({ kind: "take", editId: "b", takeId: "take-2", takeTime: 0.2 });
  });
  it("places a pause at a replacement edge outside the take", () => {
    const x = { sourceDuration: 4, inserts: [{ at: 1, duration: 1 }, { at: 2, duration: 1 }] };
    const e = [mk("a", 1, 2, 0, 1)];
    expect(mapRenderedToSource(1.5, e, x)).toEqual({ kind: "insert", at: 1, offset: 0.5 });
    expect(mapRenderedToSource(2.5, e, x)).toEqual({ kind: "take", editId: "a", takeId: "take-1", takeTime: 0.5 });
    expect(mapRenderedToSource(3.5, e, x)).toEqual({ kind: "insert", at: 2, offset: 0.5 });
  });
  it("agrees with cuts and inserts when there are no replacements", () => {
    const x = { sourceDuration: 5, cuts: [{ start: 1, end: 2 }], inserts: [{ at: 3, duration: 1 }] };
    expect(renderedDuration([], x)).toBe(5);
    expect(mapSourceToRendered(2.5, [], x)).toBe(1.5);
    expect(mapSourceToRendered(1.5, [], x)).toBeNull();
    expect(mapRenderedToSource(1.5, [], x)).toEqual({ kind: "source", time: 2.5 });
  });
});

describe("migrateLegacySave", () => {
  it("migrates cuts and inserts", () => {
    const r = migrateLegacySave({ cuts: [{ start: 1.0004, end: 2 }], inserts: [{ at: 3, duration: 1 }] });
    expect(r).toEqual({ ok: true, save: { version: 1, edits: [], cuts: [{ start: 1, end: 2 }], inserts: [{ at: 3, duration: 1 }] } });
  });
  it("migrates replacements with deterministic ids", () => {
    const legacy = { replacements: [{ takeId: "t", from: 1, to: 2, takeStart: 0, takeEnd: 1.5 }, { id: "keep", takeId: "t", from: 3, to: 4, takeStart: 0, takeEnd: 1 }] };
    const a = migrateLegacySave(legacy);
    const b = migrateLegacySave(legacy);
    expect(a).toEqual(b);
    expect(a.ok && a.save.edits.map((e) => e.id)).toEqual(["replacement-1", "keep"]);
    expect(a.ok && a.save.edits[0]).toEqual(mk("replacement-1", 1, 2, 0, 1.5, "t"));
    expect(a.ok && a.save.cuts).toEqual([]);
  });
  it("passes version 1 through", () => {
    const r = migrateLegacySave({ version: 1, edits: [mk("a", 1.0004, 2)], cuts: [], inserts: [] });
    expect(r.ok && r.save.edits[0]!.source.start).toBe(1);
  });
  it("rejects anything else", () => {
    for (const bad of [null, 5, "x", [], {}, { version: 2, edits: [] }, { replacements: [{ takeId: "t", from: 2, to: 1, takeStart: 0, takeEnd: 1 }] }]) {
      expect(migrateLegacySave(bad).ok).toBe(false);
    }
  });
});
