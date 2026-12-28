import { describe, expect, it } from "vitest";
import { RetakeWorkflow, type RetakeRefusal } from "./retakeWorkflow";

/** Ten seconds of recording. The passage to replace is "three four", 3 to 5 s. */
const WORDS = [
  { text: "one", start: 0.5, end: 1 }, { text: "two", start: 1.5, end: 2.5 },
  { text: "three", start: 3, end: 3.75 }, { text: "four", start: 4, end: 5 },
  { text: "five", start: 6, end: 6.5 }, { text: "six", start: 8, end: 9 },
];
/** Three seconds, with half a second of silence at either end. */
const LONG = { id: "long", durationSeconds: 3, words: [{ text: "drei", start: 0.5, end: 1.25 }, { text: "vier", start: 1.5, end: 2.5 }] };
/** One and a half seconds. */
const SHORT = { id: "short", durationSeconds: 1.5, words: [{ text: "trois", start: 0.25, end: 0.75 }, { text: "quatre", start: 0.75, end: 1.25 }] };

const OK = { ok: true };
const refused = (reason: RetakeRefusal) => ({ ok: false, reason, message: expect.stringMatching(/\w/) });
const timed = ({ captionWords }: { captionWords: { text: string; start: number; end: number }[] }) => captionWords.map((w) => `${w.text} ${w.start}-${w.end}`);

function withTakes() {
  const workflow = new RetakeWorkflow(10, WORDS);
  expect(workflow.select(3, 5)).toEqual(OK);
  expect(workflow.addTake(LONG)).toEqual(OK);
  expect(workflow.addTake(SHORT)).toEqual(OK);
  return workflow;
}

describe("a new workflow", () => {
  it("is the original recording", () => {
    expect(new RetakeWorkflow(10, WORDS).snapshot()).toEqual({
      durationSeconds: 10, selection: null, takes: [], committedTakeId: null, problem: null, outputDurationSeconds: 10, captionWords: WORDS,
    });
  });

  it("has nothing to select while the recording's length is not known", () => {
    const workflow = new RetakeWorkflow(NaN);
    expect(workflow.select(0, 1)).toEqual(refused("invalid-selection"));
    expect(workflow.snapshot()).toMatchObject({ durationSeconds: 0, outputDurationSeconds: 0, captionWords: [] });
  });
});

describe("select", () => {
  it("takes any passage inside the recording, and stops at its end when rounding puts the passage past it", () => {
    const workflow = new RetakeWorkflow(10, WORDS);
    for (const [start, end] of [[0, 10], [9.9, 10], [3, 5]] as const) {
      expect(workflow.select(start, end)).toEqual(OK);
      expect(workflow.snapshot().selection).toEqual({ start, end });
    }
    expect(workflow.select(9, 10.0004)).toEqual(OK);
    expect(workflow.snapshot().selection).toEqual({ start: 9, end: 10 });
  });

  it("refuses anything else and keeps the selection there was", () => {
    const workflow = new RetakeWorkflow(10, WORDS);
    workflow.select(3, 5);
    for (const [start, end] of [[5, 3], [4, 4], [-1, 2], [9, 10.1], [10, 10.0004], [NaN, 2], [1, NaN], [0, Infinity], ["1", "2"]] as [number, number][]) {
      expect(workflow.select(start, end), `${start} to ${end}`).toEqual(refused("invalid-selection"));
    }
    expect(workflow.snapshot().selection).toEqual({ start: 3, end: 5 });
  });

  it("moves the punch points under a committed take", () => {
    const workflow = withTakes();
    workflow.commit("long");
    expect(workflow.select(2.75, 5)).toEqual(OK);
    expect(workflow.snapshot()).toMatchObject({ committedTakeId: "long", outputDurationSeconds: 10.75 }); // 10 - 2.25 + 3
    expect(workflow.snapshot().takes).toHaveLength(2);
  });
});

describe("takes", () => {
  it("keeps two distinct takes side by side, untrimmed and not committed", () => {
    const { takes, committedTakeId, outputDurationSeconds } = withTakes().snapshot();
    expect(takes).toEqual([{ ...LONG, trim: { start: 0, end: 3 } }, { ...SHORT, trim: { start: 0, end: 1.5 } }]);
    expect(committedTakeId).toBeNull();
    expect(outputDurationSeconds).toBe(10);
  });

  it("refuses a take before a selection, an empty one, a duplicate and a malformed one", () => {
    expect(new RetakeWorkflow(10, WORDS).addTake(LONG)).toEqual(refused("no-selection"));
    const workflow = withTakes();
    const before = workflow.snapshot();
    for (const durationSeconds of [0, -1, NaN, undefined as never]) expect(workflow.addTake({ id: "empty", durationSeconds })).toEqual(refused("empty-take"));
    expect(workflow.addTake({ ...SHORT, id: "long" })).toEqual(refused("duplicate-take"));
    expect(workflow.addTake({ ...SHORT, id: "" })).toEqual(refused("invalid-take"));
    expect(workflow.addTake({ id: "words", durationSeconds: 1, words: [{ text: "x", start: 1, end: 0 }] })).toEqual(refused("invalid-take"));
    expect(workflow.addTake({ id: "words", durationSeconds: 1, words: [null as never] })).toEqual(refused("invalid-take"));
    expect(workflow.addTake(undefined as never)).toEqual(refused("invalid-take"));
    expect(workflow.snapshot()).toEqual(before);
  });

  it("compares the trimmed take with the passage", () => {
    const workflow = withTakes();
    expect(workflow.compare("long")).toEqual({ originalDurationSeconds: 2, takeDurationSeconds: 3, deltaSeconds: 1 });
    expect(workflow.compare("short")).toEqual({ originalDurationSeconds: 2, takeDurationSeconds: 1.5, deltaSeconds: -0.5 });
    expect(workflow.trimTake("long", 0.5, 2.75)).toEqual(OK);
    expect(workflow.compare("long")).toEqual({ originalDurationSeconds: 2, takeDurationSeconds: 2.25, deltaSeconds: 0.25 });
    expect(workflow.compare("short")).toMatchObject({ takeDurationSeconds: 1.5 });
    expect(workflow.compare("other")).toBeNull();
    expect(new RetakeWorkflow(10, WORDS).compare("long")).toBeNull();
  });

  it("refuses a trim outside the take and keeps the one there was, which can be widened again", () => {
    const workflow = withTakes();
    workflow.trimTake("long", 1, 2);
    for (const [start, end] of [[2, 1], [1, 1], [-0.1, 1], [0, 3.1], [NaN, 1], [0, Infinity]] as const) {
      expect(workflow.trimTake("long", start, end), `${start} to ${end}`).toEqual(refused("invalid-trim"));
    }
    expect(workflow.trimTake("other", 0, 1)).toEqual(refused("unknown-take"));
    expect(workflow.snapshot().takes[0]!.trim).toEqual({ start: 1, end: 2 });
    expect(workflow.trimTake("long", 0, 3)).toEqual(OK);
    expect(workflow.compare("long")!.takeDurationSeconds).toBe(3);
  });
});

describe("commit", () => {
  it("puts a longer take in place of the passage and moves later words by the difference", () => {
    const workflow = withTakes();
    expect(workflow.commit("long")).toEqual(OK);
    const after = workflow.snapshot();
    expect(after).toMatchObject({ durationSeconds: 10, committedTakeId: "long", outputDurationSeconds: 11 });
    expect(timed(after)).toEqual(["one 0.5-1", "two 1.5-2.5", "drei 3.5-4.25", "vier 4.5-5.5", "five 7-7.5", "six 9-10"]);
  });

  it("clips the take's words to its trim", () => {
    const workflow = withTakes();
    workflow.trimTake("long", 1, 2.25); // 1.25 s for the 2 s passage: everything later is 0.75 s earlier
    workflow.commit("long");
    expect(workflow.snapshot().outputDurationSeconds).toBe(9.25);
    expect(timed(workflow.snapshot())).toEqual(["one 0.5-1", "two 1.5-2.5", "drei 3-3.25", "vier 3.5-4.25", "five 5.25-5.75", "six 7.25-8.25"]);
    workflow.trimTake("long", 1.5, 2.5); // "drei" ended before this
    expect(timed(workflow.snapshot()).slice(2, 4)).toEqual(["vier 3-4", "five 5-5.5"]);
  });

  it("recomputes everything when another take is committed instead, or the committed one is trimmed", () => {
    const workflow = withTakes();
    workflow.commit("long");
    expect(workflow.commit("short")).toEqual(OK);
    expect(workflow.snapshot().outputDurationSeconds).toBe(9.5);
    expect(timed(workflow.snapshot())).toEqual(["one 0.5-1", "two 1.5-2.5", "trois 3.25-3.75", "quatre 3.75-4.25", "five 5.5-6", "six 7.5-8.5"]);
    workflow.trimTake("short", 0.25, 1.25);
    expect(workflow.snapshot().outputDurationSeconds).toBe(9);
    expect(timed(workflow.snapshot()).slice(2)).toEqual(["trois 3-3.5", "quatre 3.5-4", "five 5-5.5", "six 7-8"]);
  });

  it("keeps the part of a word that a selection through the middle of it leaves playing", () => {
    const workflow = new RetakeWorkflow(10, WORDS);
    workflow.select(2, 4.5); // half of "two" plays before it, half of "four" after it
    workflow.addTake({ id: "quiet", durationSeconds: 1 });
    workflow.commit("quiet");
    expect(timed(workflow.snapshot())).toEqual(["one 0.5-1", "two 1.5-2", "four 3-3.5", "five 4.5-5", "six 6.5-7.5"]);
  });

  it("leaves no sliver of a replaced word when times differ only by rounding", () => {
    const workflow = new RetakeWorkflow(10, WORDS);
    workflow.select(3.0003, 4.9997);
    workflow.addTake({ id: "quiet", durationSeconds: 1 });
    workflow.commit("quiet");
    expect(workflow.snapshot().captionWords.map((w) => w.text)).toEqual(["one", "two", "five", "six"]);
  });

  it("works at either end of the recording and over all of it", () => {
    const words = (start: number, end: number) => {
      const workflow = new RetakeWorkflow(10, WORDS);
      workflow.select(start, end);
      workflow.addTake({ id: "t", durationSeconds: 0.5, words: [{ text: "new", start: 0, end: 0.5 }] });
      workflow.commit("t");
      return [workflow.snapshot().outputDurationSeconds, ...timed(workflow.snapshot())];
    };
    expect(words(0, 7)).toEqual([3.5, "new 0-0.5", "six 1.5-2.5"]);
    expect(words(2.5, 10)).toEqual([3, "one 0.5-1", "two 1.5-2.5", "new 2.5-3"]);
    expect(words(0, 10)).toEqual([0.5, "new 0-0.5"]);
  });

  it("refuses a take there is not", () => {
    const workflow = withTakes();
    workflow.commit("short");
    expect(workflow.commit("other")).toEqual(refused("unknown-take"));
    expect(workflow.snapshot().committedTakeId).toBe("short");
  });
});

describe("revert", () => {
  it("restores the original exactly and keeps the takes", () => {
    const workflow = withTakes();
    workflow.trimTake("long", 0.1, 2.3);
    workflow.commit("long");
    expect(workflow.revert()).toEqual(OK);
    expect(workflow.snapshot()).toMatchObject({ committedTakeId: null, outputDurationSeconds: 10 });
    expect(workflow.snapshot().captionWords).toEqual(WORDS);
    expect(workflow.snapshot().takes[0]!.trim).toEqual({ start: 0.1, end: 2.3 });
    expect(workflow.commit("long")).toEqual(OK);
  });

  it("refuses when nothing is committed", () => {
    const workflow = withTakes();
    expect(workflow.revert()).toEqual(refused("nothing-committed"));
    workflow.commit("long");
    workflow.revert();
    expect(workflow.revert()).toEqual(refused("nothing-committed"));
  });
});

describe("exportPlan", () => {
  it("is the original until a take is committed, in either format", () => {
    const workflow = withTakes();
    expect(workflow.exportPlan("wav")).toEqual({ format: "wav", durationSeconds: 10, captionWords: WORDS });
    expect(workflow.exportPlan("mp3")).toEqual({ format: "mp3", durationSeconds: 10, captionWords: WORDS });
    workflow.commit("short");
    const { outputDurationSeconds: durationSeconds, captionWords } = workflow.snapshot();
    expect(workflow.exportPlan("wav")).toEqual({ format: "wav", durationSeconds, captionWords });
    expect(workflow.exportPlan("mp3")).toEqual({ format: "mp3", durationSeconds, captionWords });
    expect(durationSeconds).toBe(9.5);
  });
});

describe("a denied microphone", () => {
  it("is reported without losing anything, until a take is recorded", () => {
    const workflow = withTakes();
    workflow.trimTake("short", 0.25, 1.25);
    workflow.commit("short");
    const before = workflow.snapshot();
    expect(workflow.permissionDenied("Microphone blocked.")).toEqual(OK);
    expect(workflow.snapshot()).toEqual({ ...before, problem: { kind: "permission-denied", message: "Microphone blocked." } });
    expect(workflow.addTake({ id: "empty", durationSeconds: 0 }).ok).toBe(false);
    expect(workflow.snapshot().problem).not.toBeNull(); // only a take that worked clears it
    expect(workflow.addTake({ id: "third", durationSeconds: 1 })).toEqual(OK);
    expect(workflow.snapshot()).toMatchObject({ problem: null, committedTakeId: "short" });
    expect(workflow.snapshot().takes.map((take) => take.id)).toEqual(["long", "short", "third"]);
  });

  it("explains itself when the caller does not", () => {
    const workflow = new RetakeWorkflow(10, WORDS);
    workflow.permissionDenied();
    expect(workflow.snapshot().problem).toEqual({ kind: "permission-denied", message: expect.stringContaining("blocking the microphone") });
  });
});

describe("serialize and restore", () => {
  it("carries on after a reload with the selection, takes, trims and commit", () => {
    const workflow = withTakes();
    workflow.trimTake("long", 0.1, 2.3);
    workflow.commit("long");
    const restored = RetakeWorkflow.restore(workflow.serialize());
    expect(restored.snapshot()).toEqual(workflow.snapshot());
    expect(restored.exportPlan("wav")).toEqual(workflow.exportPlan("wav"));
    expect(restored.addTake(LONG)).toEqual(refused("duplicate-take"));
    restored.revert();
    expect(restored.snapshot().captionWords).toEqual(WORDS);
    expect(workflow.snapshot().committedTakeId).toBe("long");
  });

  it("restores a workflow with nothing in it yet, and does not carry a denied microphone over", () => {
    const workflow = new RetakeWorkflow(10, WORDS);
    const empty = workflow.snapshot();
    workflow.permissionDenied();
    expect(RetakeWorkflow.restore(workflow.serialize()).snapshot()).toEqual(empty);
  });

  it("can take a transcript that was corrected since", () => {
    const workflow = withTakes();
    workflow.commit("long");
    const corrected = WORDS.map((word) => (word.text === "five" ? { ...word, text: "Five!" } : word));
    expect(timed(RetakeWorkflow.restore(workflow.serialize(), corrected).snapshot())[4]).toBe("Five! 7-7.5");
  });

  it("throws on text that is not a saved workflow", () => {
    const saved = JSON.parse(withTakes().serialize());
    for (const damaged of [null, {}, { ...saved, version: 2 }, { ...saved, selection: null }, { ...saved, committedTakeId: "gone" }, { ...saved, takes: undefined },
      { ...saved, takes: [{ ...saved.takes[0], trim: { start: 0, end: 99 } }] }]) {
      expect(() => RetakeWorkflow.restore(JSON.stringify(damaged)), JSON.stringify(damaged)).toThrow();
    }
    expect(() => RetakeWorkflow.restore("not json")).toThrow();
  });
});

describe("copies", () => {
  it("shares nothing with what it was given or gives out", () => {
    const words = structuredClone(WORDS);
    const take = structuredClone(LONG);
    const workflow = new RetakeWorkflow(10, words);
    workflow.select(3, 5);
    workflow.addTake(take);
    workflow.commit("long");
    workflow.permissionDenied("No.");
    const before = structuredClone(workflow.snapshot());
    words[0]!.text = take.words[0]!.text = "changed";
    const snapshot = workflow.snapshot();
    snapshot.selection!.start = 0;
    snapshot.takes[0]!.trim.end = snapshot.takes[0]!.words[0]!.end = 0;
    snapshot.takes.pop();
    snapshot.captionWords[0]!.text = "changed";
    snapshot.problem!.message = "changed";
    workflow.exportPlan("wav").captionWords[0]!.text = "changed";
    expect(workflow.snapshot()).toEqual(before);

    // The original's own words too, which is what is given out while nothing is committed.
    workflow.revert();
    workflow.snapshot().captionWords[0]!.text = workflow.exportPlan("wav").captionWords[1]!.text = "changed";
    expect(workflow.snapshot().captionWords).toEqual(WORDS);
  });

  it("carries a word's speaker along", () => {
    const workflow = new RetakeWorkflow(10, WORDS.map((word) => ({ ...word, speaker: "spk_0" })));
    workflow.select(3, 5);
    workflow.addTake({ ...SHORT, words: SHORT.words.map((word) => ({ ...word, speaker: "spk_0" })) });
    workflow.commit("short");
    expect(new Set(workflow.snapshot().captionWords.map((word) => word.speaker))).toEqual(new Set(["spk_0"]));
  });
});
