import { describe, expect, it } from "vitest";
import type { Word } from "../api/types";
import { RetakeWorkflow, type Outcome } from "./retakeWorkflow";

const w = (text: string, start: number, end: number): Word => ({ text, start, end });
// Ten seconds. The passage to record again is "two three", from 2 to 4.
const words = [w("One", 0.5, 1.5), w("two", 2, 2.75), w("three", 3, 4), w("four", 4.5, 5), w("five.", 8, 9.5)];
const takeA = { id: "a", durationSeconds: 5, words: [w("TWO", 0.75, 1.25), w("THREE", 1.5, 2.5), w("oops", 3.5, 4)] };
const takeB = { id: "b", durationSeconds: 1.5, words: [w("2", 0.25, 0.5), w("3", 0.75, 1.25)] };

const withTakes = () => {
  const workflow = new RetakeWorkflow(10, words);
  workflow.select(2, 4);
  workflow.addTake(takeA);
  workflow.addTake(takeB);
  return workflow;
};
/** What a change was refused for; every refusal has a message for the user. */
const reason = (outcome: Outcome) => {
  if (outcome.ok) return "ok";
  expect(outcome.message).toMatch(/\w/);
  return outcome.reason;
};

describe("a new workflow", () => {
  it("is the original recording", () => {
    expect(new RetakeWorkflow(10, words).snapshot()).toEqual({
      durationSeconds: 10, selection: null, takes: [], committedTakeId: null, problem: null, outputDurationSeconds: 10, captionWords: words,
    });
  });
});

describe("select", () => {
  it("takes any stretch of the recording, up to all of it", () => {
    const workflow = new RetakeWorkflow(10, words);
    expect(workflow.select(2, 4)).toEqual({ ok: true });
    expect(workflow.snapshot().selection).toEqual({ start: 2, end: 4 });
    expect(workflow.select(0, 10)).toEqual({ ok: true });
    expect(workflow.snapshot().selection).toEqual({ start: 0, end: 10 });
  });

  it("refuses anything else and keeps the one before", () => {
    const workflow = new RetakeWorkflow(10, words);
    workflow.select(2, 4);
    const bad = [[4, 2], [2, 2], [-0.1, 2], [8, 10.01], [Number.NaN, 2], [2, Number.NaN], [2, Infinity], [null, 2], ["2", "4"], [undefined, undefined]];
    for (const [start, end] of bad) {
      expect(reason(workflow.select(start as number, end as number)), `${start} to ${end}`).toBe("invalid-selection");
    }
    expect(workflow.snapshot().selection).toEqual({ start: 2, end: 4 });
  });
});

describe("takes", () => {
  it("need a passage first", () => {
    const workflow = new RetakeWorkflow(10, words);
    expect(reason(workflow.addTake(takeA))).toBe("no-selection");
    expect(workflow.snapshot().takes).toEqual([]);
  });

  it("stay side by side, each whole until it is trimmed", () => {
    const { takes, outputDurationSeconds } = withTakes().snapshot();
    expect(takes).toEqual([{ ...takeA, trim: { start: 0, end: 5 } }, { ...takeB, trim: { start: 0, end: 1.5 } }]);
    expect(outputDurationSeconds, "recording a take changes nothing yet").toBe(10);
  });

  it("are refused when empty or already there", () => {
    const workflow = withTakes();
    for (const durationSeconds of [0, -1, Number.NaN, Infinity]) expect(reason(workflow.addTake({ id: "c", durationSeconds })), String(durationSeconds)).toBe("empty-take");
    expect(reason(workflow.addTake({ id: "", durationSeconds: 1 }))).toBe("empty-take");
    expect(reason(workflow.addTake({ id: "a", durationSeconds: 1 }))).toBe("duplicate-take");
    expect(workflow.snapshot()).toEqual(withTakes().snapshot());
  });
});

describe("trimTake and compare", () => {
  it("measures the kept part against the passage", () => {
    const workflow = withTakes();
    expect(workflow.compare("a")).toEqual({ originalDurationSeconds: 2, takeDurationSeconds: 5, deltaSeconds: 3 });
    expect(workflow.compare("b")).toEqual({ originalDurationSeconds: 2, takeDurationSeconds: 1.5, deltaSeconds: -0.5 });
    expect(workflow.trimTake("a", 0.5, 3)).toEqual({ ok: true });
    expect(workflow.compare("a")).toEqual({ originalDurationSeconds: 2, takeDurationSeconds: 2.5, deltaSeconds: 0.5 });
    expect(workflow.compare("b"), "the other take is left alone").toMatchObject({ takeDurationSeconds: 1.5 });
  });

  it("gives decimal seconds without the dust binary sums leave", () => {
    const workflow = new RetakeWorkflow(10, [w("a", 0, 1.1), w("b", 1.1, 3.3), w("c", 3.4, 3.7)]);
    workflow.select(1.1, 3.3); // 3.3 - 1.1 is 2.1999999999999997
    workflow.addTake({ id: "t", durationSeconds: 3, words: [w("B", 0.4, 2.5)] });
    workflow.trimTake("t", 0.3, 2.6);
    workflow.commit("t");
    expect(workflow.compare("t")).toEqual({ originalDurationSeconds: 2.2, takeDurationSeconds: 2.3, deltaSeconds: 0.1 });
    expect(workflow.exportPlan("wav")).toEqual({ format: "wav", durationSeconds: 10.1, captionWords: [w("a", 0, 1.1), w("B", 1.2, 3.3), w("c", 3.5, 3.8)] });
  });

  it("can be widened again: nothing of the take is thrown away", () => {
    const workflow = withTakes();
    workflow.trimTake("a", 2, 3);
    workflow.trimTake("a", 0, 5);
    expect(workflow.snapshot()).toEqual(withTakes().snapshot());
  });

  it("refuses a trim outside the take and an unknown take, and keeps the trim before", () => {
    const workflow = withTakes();
    workflow.trimTake("a", 0.5, 3);
    for (const [start, end] of [[3, 0.5], [1, 1], [-0.1, 1], [0, 5.01], [Number.NaN, 1], [0, Number.NaN]] as const) {
      expect(reason(workflow.trimTake("a", start, end)), `${start} to ${end}`).toBe("invalid-trim");
    }
    expect(reason(workflow.trimTake("nope", 0, 1))).toBe("unknown-take");
    expect(workflow.snapshot().takes[0]!.trim).toEqual({ start: 0.5, end: 3 });
    expect(workflow.compare("nope")).toBeNull();
    expect(new RetakeWorkflow(10, words).compare("a")).toBeNull();
  });
});

describe("commit", () => {
  it("puts the kept part in the passage's place and moves what comes after by the difference", () => {
    const workflow = withTakes();
    workflow.trimTake("a", 0.5, 2); // 1.5 s in place of 2 s: everything after is half a second earlier
    expect(workflow.commit("a")).toEqual({ ok: true });
    const { outputDurationSeconds, captionWords, durationSeconds, committedTakeId } = workflow.snapshot();
    expect(committedTakeId).toBe("a");
    expect(durationSeconds, "the original's length is still there to see").toBe(10);
    expect(outputDurationSeconds).toBe(9.5);
    expect(captionWords).toEqual([
      w("One", 0.5, 1.5),
      w("TWO", 2.25, 2.75), //  0.75 to 1.25 of the take, which starts at 0.5 and lands at 2
      w("THREE", 3, 3.5), //    cut off where the trim ends; "oops" is behind it
      w("four", 4, 4.5), w("five.", 7.5, 9),
    ]);
  });

  it("starts over from the original for another take, another trim or another passage", () => {
    const workflow = withTakes();
    workflow.commit("a");
    expect(workflow.snapshot().outputDurationSeconds).toBe(13);
    workflow.commit("b");
    expect(workflow.snapshot().outputDurationSeconds).toBe(9.5);
    expect(workflow.snapshot().captionWords).toEqual([w("One", 0.5, 1.5), w("2", 2.25, 2.5), w("3", 2.75, 3.25), w("four", 4, 4.5), w("five.", 7.5, 9)]);
    workflow.trimTake("b", 0.5, 1.5);
    expect(workflow.snapshot().outputDurationSeconds).toBe(9);
    workflow.select(2, 5);
    expect(workflow.snapshot().outputDurationSeconds).toBe(8);
    expect(workflow.snapshot().captionWords.map((word) => word.text)).toEqual(["One", "3", "five."]);
  });

  it("refuses a take that is not there and keeps the one in use", () => {
    const workflow = withTakes();
    workflow.commit("b");
    expect(reason(workflow.commit("nope"))).toBe("unknown-take");
    expect(workflow.snapshot().committedTakeId).toBe("b");
  });

  it("leaves the passage without captions when the take has no words", () => {
    const workflow = new RetakeWorkflow(10, words);
    workflow.select(2, 4);
    workflow.addTake({ id: "silent", durationSeconds: 3 });
    workflow.commit("silent");
    expect(workflow.snapshot().captionWords).toEqual([w("One", 0.5, 1.5), w("four", 5.5, 6), w("five.", 9, 10.5)]);
  });

  it("keeps the side that is still heard of a word the passage cuts through, once", () => {
    const at = (start: number, end: number) => {
      const workflow = new RetakeWorkflow(10, words);
      workflow.select(start, end);
      workflow.addTake({ id: "t", durationSeconds: 1, words: [w("NEW", 0, 1)] });
      workflow.commit("t");
      return workflow.snapshot().captionWords;
    };
    expect(at(1, 3.5)).toEqual([w("One", 0.5, 1), w("NEW", 1, 2), w("three", 2, 2.5), w("four", 3, 3.5), w("five.", 6.5, 8)]);
    expect(at(8.5, 9).slice(-2), "a passage inside one word").toEqual([w("five.", 8, 8.5), w("NEW", 8.5, 9.5)]);
  });

  it("carries along what else is known about a word, such as who said it", () => {
    const workflow = new RetakeWorkflow(4, [{ ...w("a", 0, 1), speaker: "spk_0" }, { ...w("b", 1, 2), speaker: "spk_0" }, { ...w("c", 2, 3), speaker: "spk_1" }]);
    workflow.select(1, 2);
    workflow.addTake({ id: "t", durationSeconds: 1, words: [{ ...w("B", 0, 1), speaker: "spk_0" }] });
    workflow.commit("t");
    expect(workflow.exportPlan("wav").captionWords.map((word) => word.speaker)).toEqual(["spk_0", "spk_0", "spk_1"]);
  });

  it("gives captions in order that fit the file, whatever the passage and the trim", () => {
    const many = Array.from({ length: 40 }, (_, i) => w(`w${i}`, i * 0.25 + 0.03, i * 0.25 + 0.21));
    for (let start = 0; start < 9; start += 0.7) {
      for (let end = start + 0.4; end <= 10; end += 1.3) {
        for (const [from, to] of [[0, 3], [0.1, 0.2], [1.7, 2.9]] as const) {
          const workflow = new RetakeWorkflow(10, many);
          workflow.select(start, end);
          workflow.addTake({ id: "t", durationSeconds: 3, words: many.slice(0, 12) });
          workflow.trimTake("t", from, to);
          workflow.commit("t");
          const { outputDurationSeconds, captionWords } = workflow.snapshot();
          expect(outputDurationSeconds).toBeCloseTo(10 - (end - start) + (to - from), 6);
          let previous = 0;
          for (const word of captionWords) {
            expect(word.start).toBeGreaterThanOrEqual(previous - 1e-9);
            expect(word.end).toBeGreaterThanOrEqual(word.start);
            previous = word.end;
          }
          expect(previous).toBeLessThanOrEqual(outputDurationSeconds + 1e-9);
        }
      }
    }
  });
});

describe("revert", () => {
  it("gives back exactly the original and keeps the takes", () => {
    const thirds = [w("a", 0.1, 0.3), w("b", 1 / 3, 2 / 3), w("c", 7.123, 9.877)];
    const workflow = new RetakeWorkflow(10.1, thirds);
    workflow.select(0.1, 0.7);
    workflow.addTake({ id: "t", durationSeconds: 1.1 });
    workflow.commit("t");
    expect(workflow.snapshot().outputDurationSeconds).toBe(10.6);
    expect(workflow.revert()).toEqual({ ok: true });
    expect(workflow.snapshot()).toMatchObject({ outputDurationSeconds: 10.1, captionWords: thirds, committedTakeId: null, takes: [{ id: "t" }] });
    expect(workflow.commit("t"), "a take can be put back in").toEqual({ ok: true });
  });

  it("is refused when nothing is committed", () => {
    expect(reason(withTakes().revert())).toBe("nothing-committed");
    expect(reason(new RetakeWorkflow(10, words).revert())).toBe("nothing-committed");
  });
});

describe("exportPlan", () => {
  it("is the original until a take is committed, in either format", () => {
    const workflow = withTakes();
    expect(workflow.exportPlan("wav")).toEqual({ format: "wav", durationSeconds: 10, captionWords: words });
    workflow.commit("b");
    const { outputDurationSeconds, captionWords } = workflow.snapshot();
    expect(workflow.exportPlan("mp3")).toEqual({ format: "mp3", durationSeconds: outputDurationSeconds, captionWords });
    expect(outputDurationSeconds).toBe(9.5);
  });
});

describe("permissionDenied", () => {
  it("says why recording did not start and loses nothing", () => {
    const workflow = withTakes();
    workflow.trimTake("a", 1, 3);
    workflow.commit("a");
    const before = workflow.snapshot();
    expect(workflow.permissionDenied("Blocked.")).toEqual({ ok: true });
    expect(workflow.snapshot()).toEqual({ ...before, problem: { kind: "permission-denied", message: "Blocked." } });
    workflow.permissionDenied();
    expect(workflow.snapshot().problem).toEqual({ kind: "permission-denied", message: expect.stringMatching(/microphone/) });
  });

  it("is over with the next take, not with one that is refused", () => {
    const workflow = withTakes();
    workflow.permissionDenied();
    workflow.addTake({ id: "a", durationSeconds: 1 });
    workflow.addTake({ id: "c", durationSeconds: 0 });
    expect(workflow.snapshot().problem).not.toBeNull();
    workflow.addTake({ id: "c", durationSeconds: 1 });
    expect(workflow.snapshot().problem).toBeNull();
  });
});

describe("serialize and restore", () => {
  it("brings back the passage, the takes, their trims and the one in use", () => {
    const workflow = withTakes();
    workflow.trimTake("a", 0.5, 2);
    workflow.trimTake("b", 0.1, 1.3);
    workflow.commit("a");
    const restored = RetakeWorkflow.restore(workflow.serialize());
    expect(restored.snapshot()).toEqual(workflow.snapshot());
    // It goes on from there, and a second reload is no different from the first.
    restored.commit("b");
    expect(RetakeWorkflow.restore(restored.serialize()).snapshot()).toEqual(restored.snapshot());
    restored.revert();
    expect(restored.exportPlan("wav")).toEqual({ format: "wav", durationSeconds: 10, captionWords: words });
  });

  it("works at every step, from nothing selected on", () => {
    const workflow = new RetakeWorkflow(10, words);
    const same = () => expect(RetakeWorkflow.restore(workflow.serialize()).snapshot()).toEqual(workflow.snapshot());
    same();
    workflow.select(2, 4);
    same();
    workflow.addTake(takeA);
    same();
  });

  it("does not bring back a refused microphone: the browser is asked again", () => {
    const workflow = withTakes();
    workflow.permissionDenied();
    expect(RetakeWorkflow.restore(workflow.serialize()).snapshot()).toEqual({ ...workflow.snapshot(), problem: null });
  });

  it("throws on text it did not write", () => {
    expect(() => RetakeWorkflow.restore("not json")).toThrow();
    expect(() => RetakeWorkflow.restore("{}")).toThrow();
  });
});

describe("copies", () => {
  it("nothing handed in or out can change the workflow", () => {
    const input = structuredClone(words);
    const take = structuredClone(takeA);
    const workflow = new RetakeWorkflow(10, input);
    workflow.select(2, 4);
    workflow.addTake(take);
    workflow.commit("a");
    const before = structuredClone(workflow.snapshot());
    input[0]!.text = "changed";
    input.length = 0;
    take.words[0]!.start = 99;
    const out = workflow.snapshot();
    out.selection!.start = 99;
    out.takes[0]!.trim.end = 99;
    out.takes[0]!.words[0]!.text = "changed";
    out.takes.length = 0;
    out.captionWords[0]!.text = "changed";
    workflow.exportPlan("wav").captionWords[0]!.text = "changed";
    workflow.compare("a")!.deltaSeconds = 99;
    expect(workflow.snapshot()).toEqual(before);
    workflow.revert();
    workflow.snapshot().captionWords[0]!.text = "changed";
    expect(workflow.snapshot().captionWords).toEqual(words);
  });
});
