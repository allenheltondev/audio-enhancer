import { describe, expect, it } from "vitest";
import { RetakeWorkflow } from "./retakeWorkflow";

const words = [
  { text: "a", start: 0, end: 1 },
  { text: "b", start: 2, end: 3 },
  { text: "c", start: 5, end: 6 },
];
const setup = () => {
  const w = new RetakeWorkflow(10, words);
  w.select(2, 4);
  w.addTake({ id: "t1", durationSeconds: 3, words: [{ text: "x", start: 0.5, end: 1 }, { text: "y", start: 2, end: 3 }] });
  w.addTake({ id: "t2", durationSeconds: 1 });
  return w;
};

describe("RetakeWorkflow", () => {
  it("runs the full journey", () => {
    const w = setup();
    expect(w.trimTake("t1", 0, 2.5).ok).toBe(true);
    expect(w.compare("t1")).toEqual({ originalDurationSeconds: 2, takeDurationSeconds: 2.5, deltaSeconds: 0.5 });
    w.commit("t1");
    let s = w.snapshot();
    expect(s.outputDurationSeconds).toBe(10.5);
    expect(s.captionWords.map((x) => [x.text, x.start, x.end])).toEqual([
      ["a", 0, 1], ["x", 2.5, 3], ["y", 4, 4.5], ["c", 5.5, 6.5],
    ]);
    const r = RetakeWorkflow.restore(w.serialize());
    expect(r.snapshot()).toEqual(s);
    expect(r.exportPlan("wav").durationSeconds).toBe(10.5);
    w.commit("t2");
    expect(w.snapshot().outputDurationSeconds).toBe(9);
    expect(w.revert().ok).toBe(true);
    s = w.snapshot();
    expect(s.outputDurationSeconds).toBe(10);
    expect(s.captionWords).toEqual(words);
    expect(w.exportPlan("mp3").captionWords).toEqual(words);
  });

  it("rejects invalid operations without throwing", () => {
    const w = new RetakeWorkflow(10, words);
    expect(w.addTake({ id: "a", durationSeconds: 1 })).toMatchObject({ ok: false, reason: "no-selection" });
    expect(w.select(4, 2).ok).toBe(false);
    expect(w.select(0, 11).ok).toBe(false);
    w.select(1, 2);
    expect(w.addTake({ id: "a", durationSeconds: 0 }).ok).toBe(false);
    w.addTake({ id: "a", durationSeconds: 1 });
    expect(w.addTake({ id: "a", durationSeconds: 1 }).ok).toBe(false);
    expect(w.trimTake("a", 0.5, 0.5).ok).toBe(false);
    expect(w.trimTake("a", 0, 2).ok).toBe(false);
    expect(w.trimTake("zz", 0, 1).ok).toBe(false);
    expect(w.commit("zz").ok).toBe(false);
    expect(w.revert().ok).toBe(false);
    expect(w.compare("zz")).toBeNull();
  });

  it("keeps takes on permission denial and clears it on a new take", () => {
    const w = setup();
    w.commit("t1");
    w.permissionDenied("no mic");
    let s = w.snapshot();
    expect(s.problem).toEqual({ kind: "permission-denied", message: "no mic" });
    expect(s.takes).toHaveLength(2);
    expect(s.committedTakeId).toBe("t1");
    w.addTake({ id: "t3", durationSeconds: 1 });
    s = w.snapshot();
    expect(s.problem).toBeNull();
  });

  it("returns snapshot copies", () => {
    const w = setup();
    const s = w.snapshot();
    s.takes[0]!.words.push({ text: "z", start: 0, end: 1 });
    s.takes.pop();
    expect(w.snapshot().takes).toHaveLength(2);
    expect(w.snapshot().takes[0]!.words).toHaveLength(2);
  });
});
