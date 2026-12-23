import { describe, expect, it } from "vitest";
import { RetakeWorkflow } from "./retakeWorkflow";

const words = [
  { text: "a", start: 0, end: 1 },
  { text: "b", start: 2, end: 3 },
  { text: "c", start: 4, end: 5 },
  { text: "d", start: 6, end: 7 },
];
const make = () => new RetakeWorkflow(8, words);

describe("RetakeWorkflow", () => {
  it("runs the whole journey", () => {
    const w = make();
    expect(w.select(2, 5)).toEqual({ ok: true });
    w.addTake({ id: "t1", durationSeconds: 4, words: [{ text: "x", start: 0.5, end: 1.5 }, { text: "y", start: 3, end: 4 }] });
    w.addTake({ id: "t2", durationSeconds: 2 });
    expect(w.snapshot().takes).toHaveLength(2);
    expect(w.trimTake("t1", 0, 3)).toEqual({ ok: true });
    expect(w.compare("t1")).toEqual({ originalDurationSeconds: 3, takeDurationSeconds: 3, deltaSeconds: 0 });
    w.trimTake("t1", 0.5, 2);
    expect(w.compare("t1")?.deltaSeconds).toBeCloseTo(-1.5);
    w.commit("t1");
    const s = w.snapshot();
    expect(s.outputDurationSeconds).toBeCloseTo(6.5);
    expect(s.captionWords.map((x) => x.text)).toEqual(["a", "x", "d"]);
    expect(s.captionWords[1]).toEqual({ text: "x", start: 2, end: 3 });
    expect(s.captionWords[2]!.start).toBeCloseTo(4.5);
    const r = RetakeWorkflow.restore(w.serialize());
    expect(r.snapshot()).toEqual(s);
    expect(w.exportPlan("wav").durationSeconds).toBeCloseTo(6.5);
    w.commit("t2");
    expect(w.snapshot().outputDurationSeconds).toBeCloseTo(7);
    expect(w.revert()).toEqual({ ok: true });
    const o = w.snapshot();
    expect(o.outputDurationSeconds).toBe(8);
    expect(o.captionWords).toEqual(words);
    expect(w.exportPlan("mp3")).toEqual({ format: "mp3", durationSeconds: 8, captionWords: words });
  });

  it("rejects invalid operations without throwing", () => {
    const w = make();
    expect(w.select(3, 3)).toMatchObject({ ok: false, reason: "invalid-selection" });
    expect(w.select(-1, 3)).toMatchObject({ ok: false });
    expect(w.addTake({ id: "t", durationSeconds: 1 })).toMatchObject({ ok: false, reason: "no-selection" });
    w.select(1, 2);
    expect(w.addTake({ id: "t", durationSeconds: 0 })).toMatchObject({ ok: false, reason: "invalid-take" });
    w.addTake({ id: "t", durationSeconds: 1 });
    expect(w.addTake({ id: "t", durationSeconds: 1 })).toMatchObject({ ok: false, reason: "duplicate-take" });
    expect(w.trimTake("t", 0.5, 0.5)).toMatchObject({ ok: false, reason: "invalid-trim" });
    expect(w.trimTake("t", 0, 2)).toMatchObject({ ok: false, reason: "invalid-trim" });
    expect(w.trimTake("zz", 0, 1)).toMatchObject({ ok: false, reason: "unknown-take" });
    expect(w.commit("zz")).toMatchObject({ ok: false, reason: "unknown-take" });
    expect(w.revert()).toMatchObject({ ok: false, reason: "nothing-committed" });
  });

  it("keeps takes on permission denial and clears it on a new take", () => {
    const w = make();
    w.select(1, 2);
    w.addTake({ id: "t", durationSeconds: 1 });
    w.commit("t");
    w.permissionDenied("no mic");
    let s = w.snapshot();
    expect(s.problem).toEqual({ kind: "permission-denied", message: "no mic" });
    expect(s.takes).toHaveLength(1);
    expect(s.committedTakeId).toBe("t");
    w.addTake({ id: "u", durationSeconds: 1 });
    s = w.snapshot();
    expect(s.problem).toBeNull();
  });

  it("returns snapshot copies", () => {
    const w = make();
    w.select(1, 2);
    const s = w.snapshot();
    s.selection!.start = 5;
    s.captionWords[0]!.text = "zzz";
    expect(w.snapshot().selection).toEqual({ start: 1, end: 2 });
    expect(w.snapshot().captionWords[0]!.text).toBe("a");
  });
});
