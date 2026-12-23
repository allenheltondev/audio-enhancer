import { describe, expect, it } from "vitest";
import {
  createReplacement, mapRenderedToSource, mapSourceToRendered, mapTakeToRendered,
  migrateLegacySave, renderedDuration, validateReplacements, type ReplacementEdit,
} from "./replacement";

const mk = (id: string, s: number, e: number, ts = 0, te = e - s): ReplacementEdit => {
  const r = createReplacement({ id, takeId: "t-" + id, source: { start: s, end: e }, take: { start: ts, end: te } });
  if (!r.ok) throw new Error("bad");
  return r.edit;
};
const ctx = { sourceDuration: 10 };
const codes = (r: { ok: boolean; errors?: { code: string }[] }) => (r.ok ? [] : r.errors!.map((e) => e.code));

describe("createReplacement / validate", () => {
  it("rounds to milliseconds", () => {
    expect(mk("a", 1.0004, 2.0006).source).toEqual({ start: 1, end: 2.001 });
  });
  it("rejects bad intervals", () => {
    for (const [s, e] of [[2, 2], [3, 1], [-1, 1], [NaN, 1], [0, Infinity], [1.0001, 1.0002]]) {
      const r = createReplacement({ id: "a", takeId: "t", source: { start: s!, end: e! }, take: { start: 0, end: 1 } });
      expect(codes(r)).toEqual(["invalid-interval"]);
      if (!r.ok) expect(r.errors[0]!.message).toBeTruthy();
    }
  });
  it("allows adjacent spans, sorts, and does not mutate", () => {
    const input = [mk("b", 3, 5), mk("a", 1, 3)];
    const r = validateReplacements(input, ctx);
    expect(r.ok && r.edits.map((e) => e.id)).toEqual(["a", "b"]);
    expect(input.map((e) => e.id)).toEqual(["b", "a"]);
  });
  it("reports overlap, duplicates, bounds, version", () => {
    expect(codes(validateReplacements([mk("a", 1, 3), mk("b", 2.999, 4)], ctx))).toEqual(["overlap"]);
    expect(codes(validateReplacements([mk("a", 1, 2), mk("a", 3, 4)], ctx))).toEqual(["duplicate-id"]);
    expect(codes(validateReplacements([mk("a", 9, 11)], ctx))).toEqual(["out-of-bounds"]);
    expect(codes(validateReplacements([{ ...mk("a", 1, 2), version: 2 } as never], ctx))).toEqual(["unsupported-version"]);
  });
  it("handles cuts and inserts", () => {
    const e = [mk("a", 2, 4)];
    expect(codes(validateReplacements(e, { ...ctx, cuts: [{ start: 3, end: 5 }] }))).toEqual(["cut-intersection"]);
    expect(validateReplacements(e, { ...ctx, cuts: [{ start: 4, end: 5 }, { start: 1, end: 2 }] }).ok).toBe(true);
    expect(codes(validateReplacements(e, { ...ctx, inserts: [{ at: 3, duration: 1 }] }))).toEqual(["insert-intersection"]);
    expect(validateReplacements(e, { ...ctx, inserts: [{ at: 2, duration: 1 }, { at: 4, duration: 1 }] }).ok).toBe(true);
  });
});

describe("mapping", () => {
  const edits = [mk("a", 2, 4, 1, 4), mk("b", 4, 5, 0, 0.5)]; // 2s->3s, 1s->0.5s
  it("computes rendered duration", () => {
    expect(renderedDuration([], ctx)).toBe(10);
    expect(renderedDuration(edits, ctx)).toBe(10 + 1 - 0.5);
    expect(renderedDuration(edits, { ...ctx, cuts: [{ start: 0, end: 1 }], inserts: [{ at: 6, duration: 2 }] })).toBe(11.5);
  });
  it("maps source to rendered", () => {
    expect(mapSourceToRendered(1, edits, ctx)).toBe(1);
    expect(mapSourceToRendered(2, edits, ctx)).toBe(2);
    expect(mapSourceToRendered(3, edits, ctx)).toBeNull();
    expect(mapSourceToRendered(4, edits, ctx)).toBe(5);
    expect(mapSourceToRendered(5, edits, ctx)).toBe(5.5);
    expect(mapSourceToRendered(7, edits, ctx)).toBe(7.5);
    expect(mapSourceToRendered(10, edits, ctx)).toBe(10.5);
    expect(mapSourceToRendered(11, edits, ctx)).toBeNull();
  });
  it("matches cut/insert semantics without replacements", () => {
    const c = { sourceDuration: 10, cuts: [{ start: 2, end: 4 }], inserts: [{ at: 6, duration: 1 }] };
    expect(mapSourceToRendered(1, [], c)).toBe(1);
    expect(mapSourceToRendered(3, [], c)).toBeNull();
    expect(mapSourceToRendered(4, [], c)).toBe(2);
    expect(mapSourceToRendered(7, [], c)).toBe(6);
    expect(renderedDuration([], c)).toBe(9);
    expect(mapRenderedToSource(4.5, [], c)).toEqual({ kind: "insert", at: 6, offset: 0.5 });
    expect(mapRenderedToSource(3, [], c)).toEqual({ kind: "source", time: 5 });
    expect(mapRenderedToSource(9, [], c)).toEqual({ kind: "source", time: 10 });
  });
  it("maps rendered to source/take", () => {
    expect(mapRenderedToSource(1, edits, ctx)).toEqual({ kind: "source", time: 1 });
    expect(mapRenderedToSource(2.5, edits, ctx)).toEqual({ kind: "take", editId: "a", takeId: "t-a", takeTime: 1.5 });
    expect(mapRenderedToSource(5, edits, ctx)).toEqual({ kind: "take", editId: "b", takeId: "t-b", takeTime: 0 });
    expect(mapRenderedToSource(5.5, edits, ctx)).toEqual({ kind: "source", time: 5 });
    expect(mapRenderedToSource(10.5, edits, ctx)).toEqual({ kind: "source", time: 10 });
    expect(mapRenderedToSource(-1, edits, ctx)).toBeNull();
    expect(mapRenderedToSource(10.6, edits, ctx)).toBeNull();
  });
  it("maps take times", () => {
    expect(mapTakeToRendered("a", 1, edits, ctx)).toBe(2);
    expect(mapTakeToRendered("a", 4, edits, ctx)).toBe(5);
    expect(mapTakeToRendered("a", 4.1, edits, ctx)).toBeNull();
    expect(mapTakeToRendered("a", 0.9, edits, ctx)).toBeNull();
    expect(mapTakeToRendered("zzz", 1, edits, ctx)).toBeNull();
  });
  it("places inserts at replacement edges", () => {
    const c = { sourceDuration: 10, inserts: [{ at: 2, duration: 1 }, { at: 4, duration: 1 }] };
    const e = [mk("a", 2, 4)];
    expect(mapRenderedToSource(2.5, e, c)).toEqual({ kind: "insert", at: 2, offset: 0.5 });
    expect(mapRenderedToSource(3.5, e, c)).toMatchObject({ kind: "take" });
    expect(mapRenderedToSource(5.5, e, c)).toEqual({ kind: "insert", at: 4, offset: 0.5 });
  });
});

describe("migrateLegacySave", () => {
  it("migrates cuts/inserts only", () => {
    expect(migrateLegacySave({ cuts: [{ start: 1.0004, end: 2 }], inserts: [{ at: 3, duration: 1 }] })).toEqual({
      ok: true, save: { version: 1, edits: [], cuts: [{ start: 1, end: 2 }], inserts: [{ at: 3, duration: 1 }] },
    });
  });
  it("migrates replacements with deterministic ids", () => {
    const legacy = { replacements: [{ takeId: "t", from: 1, to: 2, takeStart: 0, takeEnd: 1.5 }, { id: "x", takeId: "u", from: 3, to: 4, takeStart: 1, takeEnd: 2 }] };
    const a = migrateLegacySave(legacy), b = migrateLegacySave(legacy);
    expect(a).toEqual(b);
    if (!a.ok) throw new Error();
    expect(a.save.edits[0]!.id).toBeTruthy();
    expect(a.save.edits[1]).toMatchObject({ id: "x", source: { start: 3, end: 4 }, take: { start: 1, end: 2 } });
    expect(a.save.cuts).toEqual([]);
  });
  it("passes version 1 through and rejects junk", () => {
    const v1 = { version: 1, edits: [mk("a", 1.0001, 2)], cuts: [], inserts: [] };
    expect(migrateLegacySave(v1)).toMatchObject({ ok: true, save: { edits: [{ id: "a", source: { start: 1, end: 2 } }] } });
    for (const j of [null, 5, "x", [], {}, { version: 2, edits: [] }, { replacements: [{ takeId: "t", from: 2, to: 1, takeStart: 0, takeEnd: 1 }] }]) {
      expect(migrateLegacySave(j).ok).toBe(false);
    }
  });
});
