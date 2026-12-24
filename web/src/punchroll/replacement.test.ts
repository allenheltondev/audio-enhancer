import { describe, expect, it } from "vitest";
import { mapRenderedToSource, mapSourceToRendered, renderedDuration, validateReplacements } from "./replacement";
const edit = { version: 1 as const, id: "e1", takeId: "t1", source: {start:10,end:12}, take: {start:1,end:4} };
describe("replacement", () => {
  it("maps unequal durations both ways", () => {
    const ctx = { sourceDuration: 20 };
    expect(validateReplacements([edit], ctx).ok).toBe(true);
    expect(renderedDuration([edit], ctx)).toBe(21);
    expect(mapSourceToRendered(13, [edit], ctx)).toBe(14);
    expect(mapRenderedToSource(11, [edit], ctx)).toEqual({kind:"take",editId:"e1",takeId:"t1",takeTime:2});
  });
});
