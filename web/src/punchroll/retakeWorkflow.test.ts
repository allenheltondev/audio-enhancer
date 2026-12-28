import { describe, expect, it } from "vitest";
import { RetakeWorkflow, type CaptionWord } from "./retakeWorkflow";

const w = (text: string, start: number, end: number): CaptionWord => ({ text, start, end });
// Ten seconds. The passage used throughout is 4 to 6: "The trick is".
const WORDS = [w("Welcome", 0.5, 1), w("back.", 1.25, 2), w("The", 4, 4.5), w("trick", 4.5, 5.25), w("is", 5.25, 6), w("not", 6.5, 7), w("gear.", 7.25, 8)];
const A = { id: "a", durationSeconds: 3, words: [w("The", 0.5, 1), w("trick", 1, 2), w("is", 2, 2.5)] };
const B = { id: "b", durationSeconds: 1.5, words: [w("It", 0.25, 0.75), w("is", 0.75, 1.25)] };

/** A workflow with the passage chosen and both takes recorded. */
function recorded() {
  const workflow = new RetakeWorkflow(10, WORDS);
  expect(workflow.select(4, 6)).toEqual({ ok: true });
  expect(workflow.addTake(A)).toEqual({ ok: true });
  expect(workflow.addTake(B)).toEqual({ ok: true });
  return workflow;
}
const times = (words: CaptionWord[]) => words.map(({ text, start, end }) => `${text} ${start}-${end}`);
const ORIGINAL = ["Welcome 0.5-1", "back. 1.25-2", "The 4-4.5", "trick 4.5-5.25", "is 5.25-6", "not 6.5-7", "gear. 7.25-8"];

describe("RetakeWorkflow", () => {
  it("starts as the original recording", () => {
    const workflow = new RetakeWorkflow(10, WORDS);
    expect(workflow.snapshot()).toEqual({
      durationSeconds: 10, selection: null, takes: [], committedTakeId: null, problem: null, outputDurationSeconds: 10, captionWords: WORDS,
    });
    expect(workflow.exportPlan("wav")).toEqual({ format: "wav", durationSeconds: 10, captionWords: WORDS });
  });

  it("keeps two takes side by side, each compared with the passage, and changes nothing until one is committed", () => {
    const workflow = recorded();
    expect(workflow.snapshot().takes).toEqual([
      { ...A, trim: { start: 0, end: 3 } },
      { ...B, trim: { start: 0, end: 1.5 } },
    ]);
    expect(workflow.compare("a")).toEqual({ originalDurationSeconds: 2, takeDurationSeconds: 3, deltaSeconds: 1 });
    expect(workflow.compare("b")).toEqual({ originalDurationSeconds: 2, takeDurationSeconds: 1.5, deltaSeconds: -0.5 });
    expect(workflow.compare("c")).toBeNull();
    expect(workflow.exportPlan("mp3")).toEqual({ format: "mp3", durationSeconds: 10, captionWords: WORDS });
  });

  it("puts the committed take in place of the passage and moves what follows", () => {
    const workflow = recorded();
    expect(workflow.commit("a")).toEqual({ ok: true });
    const plan = workflow.exportPlan("wav");
    expect(plan.durationSeconds).toBe(11); // 3 s in place of 2 s
    expect(times(plan.captionWords)).toEqual([
      "Welcome 0.5-1", "back. 1.25-2", "The 4.5-5", "trick 5-6", "is 6-6.5", "not 7.5-8", "gear. 8.25-9",
    ]);
    expect(workflow.snapshot()).toMatchObject({ committedTakeId: "a", durationSeconds: 10, outputDurationSeconds: 11, captionWords: plan.captionWords });
  });

  it("trims the take in use: its length, the words at its edges and what follows", () => {
    const workflow = recorded();
    workflow.commit("a");
    expect(workflow.trimTake("a", 1, 2.25)).toEqual({ ok: true });
    expect(workflow.compare("a")).toEqual({ originalDurationSeconds: 2, takeDurationSeconds: 1.25, deltaSeconds: -0.75 });
    const plan = workflow.exportPlan("wav");
    expect(plan.durationSeconds).toBe(9.25);
    // "The" ends where the kept part starts, so it is gone; "is" is cut short.
    expect(times(plan.captionWords)).toEqual(["Welcome 0.5-1", "back. 1.25-2", "trick 4-5", "is 5-5.25", "not 5.75-6.25", "gear. 6.5-7.25"]);
    // Trimming is not final: the whole take is still there.
    workflow.trimTake("a", 0, 3);
    expect(workflow.exportPlan("wav").durationSeconds).toBe(11);
  });

  it("works each switch of takes out from the original", () => {
    const workflow = recorded();
    for (const id of ["a", "b", "a", "b"]) workflow.commit(id);
    const plan = workflow.exportPlan("wav");
    expect(plan.durationSeconds).toBe(9.5);
    expect(times(plan.captionWords)).toEqual(["Welcome 0.5-1", "back. 1.25-2", "It 4.25-4.75", "is 4.75-5.25", "not 6-6.5", "gear. 6.75-7.5"]);
  });

  it("reverts to exactly the original, even where the arithmetic does not come out even, and keeps the takes", () => {
    const words = [w("one", 0.1, 0.3), w("two", 0.7, 1.1), w("three", 1.3, 1.9)];
    const workflow = new RetakeWorkflow(2.3, words);
    workflow.select(0.7, 1.1);
    workflow.addTake({ id: "a", durationSeconds: 0.7 });
    workflow.trimTake("a", 0.1, 0.3);
    workflow.commit("a");
    expect(workflow.exportPlan("wav").durationSeconds).toBeCloseTo(2.1, 9);
    expect(workflow.revert()).toEqual({ ok: true });
    expect(workflow.exportPlan("wav")).toEqual({ format: "wav", durationSeconds: 2.3, captionWords: words });
    expect(workflow.snapshot().takes).toHaveLength(1);
    expect(workflow.commit("a")).toEqual({ ok: true });
  });

  it("keeps what still plays of a word that crosses the passage's edges", () => {
    const workflow = new RetakeWorkflow(10, [w("before", 1, 2), w("into", 3, 5), w("inside", 5, 6), w("out", 6, 8), w("after", 8, 9)]);
    workflow.select(4, 7);
    workflow.addTake({ id: "a", durationSeconds: 1, words: [w("new", 0, 1)] });
    workflow.commit("a");
    expect(times(workflow.exportPlan("wav").captionWords)).toEqual(["before 1-2", "into 3-4", "new 4-5", "out 5-6", "after 6-7"]);
  });

  it("replaces a passage at either end of the recording", () => {
    const workflow = recorded();
    workflow.select(0, 2);
    workflow.commit("b");
    expect(times(workflow.exportPlan("wav").captionWords).slice(0, 3)).toEqual(["It 0.25-0.75", "is 0.75-1.25", "The 3.5-4"]);
    workflow.select(6, 10); // the takes stay, and the one in use moves with the passage
    expect(workflow.snapshot().outputDurationSeconds).toBe(7.5);
    expect(times(workflow.exportPlan("wav").captionWords)).toEqual([...ORIGINAL.slice(0, 5), "It 6.25-6.75", "is 6.75-7.25"]);
  });

  it("refuses what cannot be done, says why, and changes nothing", () => {
    const empty = new RetakeWorkflow(10, WORDS);
    expect(empty.addTake(A)).toMatchObject({ ok: false, reason: "no-selection" });
    expect(empty.commit("a")).toMatchObject({ ok: false, reason: "unknown-take" });
    expect(empty.revert()).toMatchObject({ ok: false, reason: "nothing-committed" });
    expect(empty.snapshot()).toEqual(new RetakeWorkflow(10, WORDS).snapshot());

    const workflow = recorded();
    workflow.commit("a");
    const before = workflow.snapshot();
    const refusals = {
      "invalid-selection": [[6, 4], [4, 4], [-1, 2], [9, 10.5], [NaN, 2], [0, Infinity]].map(([start, end]) => workflow.select(start!, end!)),
      "empty-take": [0, -1, NaN, Infinity].map((durationSeconds) => workflow.addTake({ id: "c", durationSeconds })),
      "duplicate-take": [workflow.addTake({ ...B, id: "a" })],
      "invalid-take": [workflow.addTake({ ...B, id: "" })],
      "invalid-trim": [[2, 1], [1, 1], [-0.5, 1], [1, 3.5], [NaN, 1]].map(([start, end]) => workflow.trimTake("a", start!, end!)),
      "unknown-take": [workflow.trimTake("c", 0, 1), workflow.commit("c")],
    };
    for (const [reason, results] of Object.entries(refusals)) {
      for (const result of results) {
        expect(result).toMatchObject({ ok: false, reason });
        expect((result as { message: string }).message).toMatch(/\w.*\.$/);
      }
    }
    expect(workflow.snapshot()).toEqual(before);
  });

  it("does not throw on input of the wrong type", () => {
    const workflow = recorded();
    const before = workflow.snapshot();
    const wrong = [undefined, null, "4", {}, []] as never[];
    for (const x of wrong) {
      expect([workflow.select(x, x), workflow.addTake(x), workflow.trimTake(x, 0, 1), workflow.trimTake("a", x, x), workflow.commit(x)].map((r) => r.ok))
        .toEqual([false, false, false, false, false]);
    }
    expect(workflow.snapshot()).toEqual(before);
    // A word nobody can place is left out rather than lose the take.
    expect(workflow.addTake({ id: "c", durationSeconds: 1, words: [w("lost", NaN, 1), null as never, w("kept", 0, 1)] })).toEqual({ ok: true });
    expect(workflow.snapshot().takes[2]!.words).toEqual([w("kept", 0, 1)]);
  });

  it("comes back from a reload with the passage, takes, trims and commit", () => {
    const workflow = recorded();
    workflow.trimTake("b", 0.25, 1.25);
    workflow.commit("b");
    const reloaded = RetakeWorkflow.restore(workflow.serialize());
    expect(reloaded.snapshot()).toEqual(workflow.snapshot());
    // And goes on from there.
    expect(reloaded.addTake({ ...A, id: "b" })).toMatchObject({ reason: "duplicate-take" });
    expect(reloaded.revert()).toEqual({ ok: true });
    expect(reloaded.exportPlan("wav")).toEqual({ format: "wav", durationSeconds: 10, captionWords: WORDS });
    expect(RetakeWorkflow.restore(new RetakeWorkflow(10, WORDS).serialize()).snapshot()).toEqual(new RetakeWorkflow(10, WORDS).snapshot());
  });

  it("can be loaded onto a transcript that was corrected since", () => {
    const workflow = recorded();
    workflow.commit("a");
    const corrected = WORDS.map((word) => (word.text === "gear." ? { ...word, text: "gear!" } : word));
    expect(times(RetakeWorkflow.restore(workflow.serialize(), corrected).exportPlan("wav").captionWords).at(-1)).toBe("gear! 8.25-9");
  });

  it("does not load half of a damaged save", () => {
    const save = JSON.parse(recorded().serialize()) as Record<string, unknown>;
    const damaged = ["", "{}", "null", ...[{ version: 2 }, { durationSeconds: null }, { takes: undefined }, { selection: { start: 4, end: 60 } }, { committedTakeId: "c" }]
      .map((change) => JSON.stringify({ ...save, ...change }))];
    for (const text of damaged) expect(() => RetakeWorkflow.restore(text), text).toThrow();
  });

  it("notes a denied microphone without losing anything, until a take is recorded", () => {
    const workflow = recorded();
    workflow.commit("a");
    const before = workflow.snapshot();
    workflow.permissionDenied("Allow it from the address bar.");
    expect(workflow.snapshot()).toEqual({ ...before, problem: { kind: "permission-denied", message: "Allow it from the address bar." } });
    expect(workflow.addTake({ id: "c", durationSeconds: 0 }).ok).toBe(false);
    expect(workflow.snapshot().problem).not.toBeNull();
    // The next page load asks the browser again, so the save does not carry the problem.
    expect(RetakeWorkflow.restore(workflow.serialize()).snapshot()).toEqual(before);
    expect(workflow.addTake({ id: "c", durationSeconds: 1 })).toEqual({ ok: true });
    expect(workflow.snapshot()).toMatchObject({ problem: null, committedTakeId: "a" });
    workflow.permissionDenied();
    expect(workflow.snapshot().problem!.message).toMatch(/microphone/);
  });

  it("hands out copies and keeps its own", () => {
    const words = structuredClone(WORDS);
    const take = structuredClone(A);
    const workflow = new RetakeWorkflow(10, words);
    workflow.select(4, 6);
    workflow.addTake(take);
    workflow.commit("a");
    workflow.permissionDenied("No.");
    const expected = structuredClone(workflow.snapshot());
    words[0]!.text = take.words[0]!.text = "changed";
    const snapshot = workflow.snapshot();
    snapshot.selection!.start = snapshot.takes[0]!.trim.end = snapshot.takes[0]!.words[0]!.start = 99;
    snapshot.problem!.message = "changed";
    snapshot.captionWords.length = snapshot.takes.length = 0;
    workflow.exportPlan("wav").captionWords[0]!.text = "changed";
    expect(workflow.snapshot()).toEqual(expected);
    workflow.revert();
    workflow.snapshot().captionWords[0]!.text = "changed";
    expect(workflow.snapshot().captionWords).toEqual(WORDS);
  });
});
