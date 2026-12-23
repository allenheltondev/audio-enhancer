import { describe, expect, it } from "vitest";
import {
  createReplacement, mapRenderedToSource, mapSourceToRendered, mapTakeToRendered, migrateLegacySave,
  renderedDuration, validateReplacements, type ReplacementEdit,
} from "./replacement";

const edit = (id: string, s: [number, number], t: [number, number], takeId = "take1"): ReplacementEdit => {
  const r = createReplacement({ id, takeId, source: { start: s[0], end: s[1] }, take: { start: t[0], end: t[1] } });
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.edit;
};
const codes = (r: { ok: boolean; errors?: { code: string }[] }) => (r.ok ? [] : r.errors!.map((e) => e.code));

describe("createReplacement", () => {
  it("rounds to milliseconds", () => {
    const e = edit("a", [1.00049, 2.0005], [0.0004, 1.2346]);
    expect(e).toEqual({ version: 1, id: "a", takeId: "take1", source: { start: 1, end: 2.001 }, take: { start: 0, end: 1.235 } });
  });
  it("rejects bad intervals with messages", () => {
    for (const [s, t] of [[[2, 1], [0, 1]], [[1, 1], [0, 1]], [[-1, 1], [0, 1]], [[0, NaN], [0, 1]], [[0, 1], [3, 2]], [[0, 1], [0, Infinity]]] as const) {
      const r = createReplacement({ id: "a", takeId: "t", source: { start: s[0], end: s[1] }, take: { start: t[0], end: t[1] } });
      expect(codes(r)).toContain("invalid-interval");
      if (!r.ok) expect(r.errors[0]!.message.length).toBeGreaterThan(5);
    }
  });
  it("treats intervals that collapse when rounded as invalid", () => {
    expect(codes(createReplacement({ id: "a", takeId: "t", source: { start: 1.0001, end: 1.0004 }, take: { start: 0, end: 1 } }))).toEqual(["invalid-interval"]);
  });
});

describe("validateReplacements", () => {
  const ctx = { sourceDuration: 10 };
  it("sorts, leaves input alone and allows adjacent spans", () => {
    const input = [edit("b", [3, 4], [0, 1]), edit("a", [2, 3], [0, 1])];
    const copy = JSON.parse(JSON.stringify(input));
    const r = validateReplacements(input, ctx);
    expect(r.ok && r.edits.map((e) => e.id)).toEqual(["a", "b"]);
    expect(input).toEqual(copy);
  });
  it("rejects overlap, duplicate ids and out of bounds", () => {
    expect(codes(validateReplacements([edit("a", [1, 3], [0, 1]), edit("b", [2, 4], [0, 1])], ctx))).toEqual(["overlap"]);
    expect(codes(validateReplacements([edit("a", [1, 2], [0, 1]), edit("a", [3, 4], [0, 1])], ctx))).toEqual(["duplicate-id"]);
    expect(codes(validateReplacements([edit("a", [9, 10.5], [0, 1])], ctx))).toEqual(["out-of-bounds"]);
    expect(validateReplacements([edit("a", [9, 10], [0, 1])], ctx).ok).toBe(true);
  });
  it("rejects unsupported versions without throwing", () => {
    const bad = { ...edit("a", [1, 2], [0, 1]), version: 2 } as unknown as ReplacementEdit;
    expect(codes(validateReplacements([bad], ctx))).toEqual(["unsupported-version"]);
  });
  it("handles cuts and inserts at edges versus inside", () => {
    const e = [edit("a", [2, 4], [0, 1])];
    expect(codes(validateReplacements(e, { ...ctx, cuts: [{ start: 3, end: 5 }] }))).toEqual(["cut-intersection"]);
    expect(codes(validateReplacements(e, { ...ctx, cuts: [{ start: 1, end: 2 }, { start: 4, end: 5 }] }))).toEqual([]);
    expect(codes(validateReplacements(e, { ...ctx, inserts: [{ at: 3, duration: 1 }] }))).toEqual(["insert-intersection"]);
    expect(validateReplacements(e, { ...ctx, inserts: [{ at: 2, duration: 1 }, { at: 4, duration: 1 }] }).ok).toBe(true);
  });
});

describe("mapping", () => {
  const ctx = { sourceDuration: 10 };
  it("agrees with plain cuts and inserts without replacements", () => {
    const c = { sourceDuration: 10, cuts: [{ start: 2, end: 3 }], inserts: [{ at: 5, duration: 2 }] };
    expect(renderedDuration([], c)).toBe(11);
    expect(mapSourceToRendered(1, [], c)).toBe(1);
    expect(mapSourceToRendered(2.5, [], c)).toBeNull();
    expect(mapSourceToRendered(4, [], c)).toBe(3);
    expect(mapSourceToRendered(6, [], c)).toBe(7);
    expect(mapRenderedToSource(3.5, [], c)).toEqual({ kind: "source", time: 4.5 });
    expect(mapRenderedToSource(4, [], c)).toEqual({ kind: "insert", at: 5, offset: 0 });
    expect(mapRenderedToSource(4.5, [], c)).toEqual({ kind: "insert", at: 5, offset: 0.5 });
    expect(mapRenderedToSource(11, [], c)).toEqual({ kind: "source", time: 10 });
    expect(mapRenderedToSource(11.1, [], c)).toBeNull();
    expect(mapRenderedToSource(-1, [], c)).toBeNull();
  });
  it("handles a longer take", () => {
    const e = [edit("a", [2, 3], [1, 3.5])];
    expect(renderedDuration(e, ctx)).toBe(11.5);
    expect(mapSourceToRendered(2, e, ctx)).toBe(2);
    expect(mapSourceToRendered(2.5, e, ctx)).toBeNull();
    expect(mapSourceToRendered(3, e, ctx)).toBe(4.5);
    expect(mapSourceToRendered(4, e, ctx)).toBe(5.5);
    expect(mapRenderedToSource(3, e, ctx)).toEqual({ kind: "take", editId: "a", takeId: "take1", takeTime: 2 });
    expect(mapRenderedToSource(4.5, e, ctx)).toEqual({ kind: "source", time: 3 });
    expect(mapRenderedToSource(11.5, e, ctx)).toEqual({ kind: "source", time: 10 });
    expect(mapTakeToRendered("a", 1, e, ctx)).toBe(2);
    expect(mapTakeToRendered("a", 3.5, e, ctx)).toBe(4.5);
    expect(mapTakeToRendered("a", 0.5, e, ctx)).toBeNull();
    expect(mapTakeToRendered("zzz", 1, e, ctx)).toBeNull();
  });
  it("handles a shorter take, adjacent spans, cuts and inserts together", () => {
    const e = [edit("a", [2, 4], [0, 1]), edit("b", [4, 5], [0, 0.5], "take2")];
    const c = { sourceDuration: 10, cuts: [{ start: 0, end: 1 }], inserts: [{ at: 4, duration: 1 }] };
    expect(renderedDuration(e, c)).toBe(9 - 2 + 1 + 0.5 - 1 + 1);
    expect(mapSourceToRendered(1, e, c)).toBe(0);
    expect(mapSourceToRendered(2, e, c)).toBe(1);
    expect(mapSourceToRendered(4, e, c)).toBe(3); // the pause at 4 plays before the audio that starts there
    expect(mapSourceToRendered(5, e, c)).toBe(3.5);
    expect(mapRenderedToSource(1.5, e, c)).toEqual({ kind: "take", editId: "a", takeId: "take1", takeTime: 0.5 });
    expect(mapRenderedToSource(2.5, e, c)).toEqual({ kind: "insert", at: 4, offset: 0.5 });
    expect(mapRenderedToSource(3.25, e, c)).toEqual({ kind: "take", editId: "b", takeId: "take2", takeTime: 0.25 });
  });
  it("rounds boundary input to milliseconds", () => {
    const e = [edit("a", [2, 3], [0, 1])];
    expect(mapSourceToRendered(1.0004, e, ctx)).toBe(1);
    expect(mapSourceToRendered(2.0004, e, ctx)).toBe(2);
  });
});

describe("migrateLegacySave", () => {
  it("migrates cuts and inserts only", () => {
    const r = migrateLegacySave({ cuts: [{ start: 1.0004, end: 2 }], inserts: [{ at: 3, duration: 0.5 }] });
    expect(r).toEqual({ ok: true, save: { version: 1, edits: [], cuts: [{ start: 1, end: 2 }], inserts: [{ at: 3, duration: 0.5 }] } });
  });
  it("migrates legacy replacements with deterministic ids", () => {
    const legacy = { replacements: [{ takeId: "t", from: 1, to: 2, takeStart: 0, takeEnd: 1.5 }, { id: "keep", takeId: "t", from: 3, to: 4, takeStart: 0, takeEnd: 1 }] };
    const a = migrateLegacySave(legacy);
    const b = migrateLegacySave(legacy);
    expect(a).toEqual(b);
    if (!a.ok) throw new Error("fail");
    expect(a.save.edits[0]!.id).not.toBe("");
    expect(a.save.edits[1]!.id).toBe("keep");
    expect(a.save.edits[0]!.source).toEqual({ start: 1, end: 2 });
    expect(a.save.edits[0]!.take).toEqual({ start: 0, end: 1.5 });
    expect(a.save.cuts).toEqual([]);
  });
  it("passes version 1 through normalized and rejects the rest", () => {
    const e = edit("a", [1, 2], [0, 1]);
    const r = migrateLegacySave({ version: 1, edits: [{ ...e, source: { start: 1.0001, end: 2 } }], cuts: [], inserts: [] });
    expect(r.ok && r.save.edits[0]).toEqual(e);
    expect(migrateLegacySave({ version: 2, edits: [] }).ok).toBe(false);
    for (const bad of [null, 5, "x", [], {}, { replacements: [{ takeId: "t", from: 2, to: 1, takeStart: 0, takeEnd: 1 }] }]) {
      expect(migrateLegacySave(bad).ok).toBe(false);
    }
  });
});
