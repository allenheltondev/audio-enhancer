import { describe, expect, it } from "vitest";
import { buildSrt } from "../../../api/src/captions";
import { wavHeader } from "../recorder/wav";
import { RetakeWorkflow, type Word } from "./retakeWorkflow";

// All times are multiples of 0.25 s, so every shift below is exact in floating point and the
// expected values can be asserted with toEqual. The expectations are calculated by hand from the
// contract, not derived from the class: the original is 12 s, the selection is 4–6 s (2 s), take-a
// keeps 0.5–2.0 of its 2.5 s (1.5 s, a shift of -0.5) and take-b keeps all of its 2.25 s (a shift
// of +0.25).

const ORIGINAL_WORDS: Word[] = [
  { text: "One", start: 0, end: 0.5 },
  { text: "two", start: 0.75, end: 1.25 },
  { text: "three", start: 1.5, end: 2 },
  { text: "four", start: 2.5, end: 3 },
  { text: "five", start: 3.5, end: 4 }, // ends exactly at the selection's start: kept
  { text: "six", start: 4.25, end: 4.75 }, // inside the selection: replaced
  { text: "seven", start: 5, end: 5.5 }, // inside: replaced
  { text: "eight", start: 5.5, end: 5.75 }, // inside: replaced
  { text: "nine", start: 6, end: 6.5 }, // starts exactly at the selection's end: shifted
  { text: "ten", start: 7, end: 7.5 }, // after: shifted
];

const TAKE_A_WORDS: Word[] = [
  { text: "six", start: 0.25, end: 0.75 },
  { text: "seven", start: 1, end: 1.5 },
  { text: "eight", start: 1.75, end: 2.25 },
];

const TAKE_B_WORDS: Word[] = [
  { text: "six", start: 0, end: 0.5 },
  { text: "seven", start: 0.75, end: 1.25 },
  { text: "eight", start: 1.5, end: 2 },
];

/** take-b committed over 4–6: 12 - 2 + 2.25 = 12.25 s, words before kept, take words at 4, after shifted +0.25. */
const TAKE_B_COMMITTED_WORDS: Word[] = [
  { text: "One", start: 0, end: 0.5 },
  { text: "two", start: 0.75, end: 1.25 },
  { text: "three", start: 1.5, end: 2 },
  { text: "four", start: 2.5, end: 3 },
  { text: "five", start: 3.5, end: 4 },
  { text: "six", start: 4, end: 4.5 },
  { text: "seven", start: 4.75, end: 5.25 },
  { text: "eight", start: 5.5, end: 6 },
  { text: "nine", start: 6.25, end: 6.75 },
  { text: "ten", start: 7.25, end: 7.75 },
];

/** take-a trimmed to 0.5–2.0 and committed: 12 - 2 + 1.5 = 11.5 s; its words clipped to the trim, after shifted -0.5. */
const TAKE_A_COMMITTED_WORDS: Word[] = [
  { text: "One", start: 0, end: 0.5 },
  { text: "two", start: 0.75, end: 1.25 },
  { text: "three", start: 1.5, end: 2 },
  { text: "four", start: 2.5, end: 3 },
  { text: "five", start: 3.5, end: 4 },
  { text: "six", start: 4, end: 4.25 }, // clipped from 0.25–0.75 to 0.5–0.75, placed at 4
  { text: "seven", start: 4.5, end: 5 },
  { text: "eight", start: 5.25, end: 5.5 }, // clipped from 1.75–2.25 to 1.75–2.0
  { text: "nine", start: 5.5, end: 6 },
  { text: "ten", start: 6.5, end: 7 },
];

function workflowWithTakes(): RetakeWorkflow {
  const workflow = new RetakeWorkflow(12, ORIGINAL_WORDS);
  workflow.select(4, 6);
  workflow.addTake({ id: "take-a", durationSeconds: 2.5, words: TAKE_A_WORDS });
  workflow.addTake({ id: "take-b", durationSeconds: 2.25, words: TAKE_B_WORDS });
  return workflow;
}

describe("snapshot", () => {
  it("starts as the original recording", () => {
    const snapshot = new RetakeWorkflow(12, ORIGINAL_WORDS).snapshot();
    expect(snapshot).toEqual({
      durationSeconds: 12,
      selection: null,
      takes: [],
      committedTakeId: null,
      problem: null,
      outputDurationSeconds: 12,
      captionWords: ORIGINAL_WORDS,
    });
  });

  it("returns copies that cannot mutate the workflow", () => {
    const workflow = workflowWithTakes();
    workflow.trimTake("take-a", 0.5, 2);
    workflow.commit("take-a");
    workflow.permissionDenied("No microphone.");
    const snapshot = workflow.snapshot();
    snapshot.captionWords.push({ text: "extra", start: 0, end: 1 });
    snapshot.captionWords[0]!.text = "changed";
    snapshot.takes[0]!.words[0]!.text = "changed";
    snapshot.takes[0]!.trim!.start = 99;
    snapshot.selection!.start = 99;
    snapshot.problem!.message = "changed";
    const plan = workflow.exportPlan("wav");
    plan.captionWords[0]!.text = "changed";

    const fresh = workflow.snapshot();
    expect(fresh.captionWords).toEqual(TAKE_A_COMMITTED_WORDS);
    expect(fresh.takes[0]!.words).toEqual(TAKE_A_WORDS);
    expect(fresh.takes[0]!.trim).toEqual({ start: 0.5, end: 2 });
    expect(fresh.selection).toEqual({ start: 4, end: 6 });
    expect(fresh.problem).toEqual({ kind: "permission-denied", message: "No microphone." });
    expect(workflow.exportPlan("wav").captionWords).toEqual(TAKE_A_COMMITTED_WORDS);
  });

  it("copies the constructor's words", () => {
    const words = ORIGINAL_WORDS.map((word) => ({ ...word }));
    const workflow = new RetakeWorkflow(12, words);
    words[0]!.text = "changed";
    expect(workflow.snapshot().captionWords).toEqual(ORIGINAL_WORDS);
  });
});

describe("select", () => {
  it("selects a range of the original", () => {
    const workflow = new RetakeWorkflow(12, ORIGINAL_WORDS);
    expect(workflow.select(4, 6)).toEqual({ ok: true });
    expect(workflow.snapshot().selection).toEqual({ start: 4, end: 6 });
    expect(workflow.select(0, 12), "up to the very end").toEqual({ ok: true });
  });

  it("rejects an invalid selection without changing state", () => {
    const workflow = new RetakeWorkflow(12, ORIGINAL_WORDS);
    for (const [start, end] of [[-1, 2], [3, 3], [5, 4], [0, 13], [Number.NaN, 2], [0, Number.POSITIVE_INFINITY]]) {
      const result = workflow.select(start!, end!);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe("invalid-selection");
        expect(result.message.length).toBeGreaterThan(0);
      }
    }
    expect(workflow.snapshot().selection).toBeNull();
  });
});

describe("addTake", () => {
  it("refuses a take before a selection", () => {
    const workflow = new RetakeWorkflow(12, ORIGINAL_WORDS);
    const result = workflow.addTake({ id: "take-a", durationSeconds: 2.5 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("no-selection");
    expect(workflow.snapshot().takes).toEqual([]);
  });

  it("keeps two distinct takes side by side", () => {
    const workflow = workflowWithTakes();
    expect(workflow.snapshot().takes.map((take) => take.id)).toEqual(["take-a", "take-b"]);
    expect(workflow.snapshot().takes[0]).toEqual({ id: "take-a", durationSeconds: 2.5, words: TAKE_A_WORDS, trim: null });
  });

  it("rejects an empty or duplicate take", () => {
    const workflow = new RetakeWorkflow(12, ORIGINAL_WORDS);
    workflow.select(4, 6);
    const empty: Array<[string, number, string]> = [
      ["", 2.5, "empty-take"],
      ["   ", 2.5, "empty-take"],
      ["take-a", 0, "empty-take"],
      ["take-a", -1, "empty-take"],
      ["take-a", Number.NaN, "empty-take"],
    ];
    for (const [id, durationSeconds, reason] of empty) {
      const result = workflow.addTake({ id, durationSeconds });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe(reason);
    }
    expect(workflow.addTake({ id: "take-a", durationSeconds: 2.5 })).toEqual({ ok: true });
    const duplicate = workflow.addTake({ id: "take-a", durationSeconds: 3 });
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) expect(duplicate.reason).toBe("duplicate-take");
    expect(workflow.snapshot().takes).toHaveLength(1);
    expect(workflow.snapshot().takes[0]!.durationSeconds).toBe(2.5);
  });

  it("takes words optionally and copies them", () => {
    const workflow = new RetakeWorkflow(12, ORIGINAL_WORDS);
    workflow.select(4, 6);
    workflow.addTake({ id: "take-a", durationSeconds: 2.5 });
    expect(workflow.snapshot().takes[0]!.words).toEqual([]);
    const words = TAKE_A_WORDS.map((word) => ({ ...word }));
    workflow.addTake({ id: "take-b", durationSeconds: 2.25, words });
    words[0]!.text = "changed";
    expect(workflow.snapshot().takes[1]!.words).toEqual(TAKE_A_WORDS);
  });

  it("never throws on bad input", () => {
    const workflow = new RetakeWorkflow(12, ORIGINAL_WORDS);
    workflow.select(4, 6);
    expect(workflow.addTake(undefined as unknown as { id: string; durationSeconds: number }).ok).toBe(false);
    expect(workflow.trimTake("take-a", Number.NaN, 1).ok).toBe(false);
    expect(workflow.commit(undefined as unknown as string).ok).toBe(false);
  });
});

describe("trimTake", () => {
  it("rejects an unknown take and an invalid trim", () => {
    const workflow = workflowWithTakes();
    const unknown = workflow.trimTake("take-z", 0, 1);
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.reason).toBe("unknown-take");
    for (const [start, end] of [[-0.5, 1], [0, 3], [1, 1], [2, 1]]) {
      const result = workflow.trimTake("take-a", start!, end!);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe("invalid-trim");
    }
    expect(workflow.snapshot().takes[0]!.trim).toBeNull();
  });

  it("changes the kept duration", () => {
    const workflow = workflowWithTakes();
    expect(workflow.compare("take-a")!.takeDurationSeconds).toBe(2.5);
    expect(workflow.trimTake("take-a", 0.5, 2)).toEqual({ ok: true });
    expect(workflow.snapshot().takes[0]!.trim).toEqual({ start: 0.5, end: 2 });
    expect(workflow.compare("take-a")!.takeDurationSeconds).toBe(1.5);
  });
});

describe("compare", () => {
  it("is null for an unknown take", () => {
    expect(workflowWithTakes().compare("take-z")).toBeNull();
  });

  it("compares the kept take against the selection", () => {
    const workflow = workflowWithTakes();
    // Selection 6 - 4 = 2 s; take-a 2.5 s untrimmed, 2.0 - 0.5 = 1.5 s trimmed; take-b 2.25 s.
    expect(workflow.compare("take-a")).toEqual({ originalDurationSeconds: 2, takeDurationSeconds: 2.5, deltaSeconds: 0.5 });
    expect(workflow.compare("take-b")).toEqual({ originalDurationSeconds: 2, takeDurationSeconds: 2.25, deltaSeconds: 0.25 });
    workflow.trimTake("take-a", 0.5, 2);
    expect(workflow.compare("take-a")).toEqual({ originalDurationSeconds: 2, takeDurationSeconds: 1.5, deltaSeconds: -0.5 });
  });
});

describe("commit", () => {
  it("rejects an unknown take", () => {
    const result = workflowWithTakes().commit("take-z");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("unknown-take");
  });

  it("shifts the output duration and caption words by the kept trim minus the selection", () => {
    const workflow = workflowWithTakes();
    expect(workflow.commit("take-b")).toEqual({ ok: true });
    const snapshot = workflow.snapshot();
    expect(snapshot.committedTakeId).toBe("take-b");
    expect(snapshot.outputDurationSeconds).toBe(12.25);
    expect(snapshot.captionWords).toEqual(TAKE_B_COMMITTED_WORDS);
    expect(snapshot.durationSeconds).toBe(12);
  });

  it("recomputes when the committed take switches or is re-trimmed", () => {
    const workflow = workflowWithTakes();
    workflow.trimTake("take-a", 0.5, 2);
    workflow.commit("take-b");
    expect(workflow.snapshot().outputDurationSeconds).toBe(12.25);
    expect(workflow.commit("take-a")).toEqual({ ok: true });
    expect(workflow.snapshot().outputDurationSeconds).toBe(11.5);
    expect(workflow.snapshot().captionWords).toEqual(TAKE_A_COMMITTED_WORDS);
    expect(workflow.commit("take-a"), "committing the same take again is a no-op").toEqual({ ok: true });
    expect(workflow.snapshot().captionWords).toEqual(TAKE_A_COMMITTED_WORDS);

    // Re-trimming the committed take re-derives: take-b kept to 0–1 s, a shift of 1 - 2 = -1.
    workflow.commit("take-b");
    workflow.trimTake("take-b", 0, 1);
    const snapshot = workflow.snapshot();
    expect(snapshot.outputDurationSeconds).toBe(11);
    expect(snapshot.captionWords).toEqual([
      ...TAKE_B_COMMITTED_WORDS.slice(0, 5),
      { text: "six", start: 4, end: 4.5 },
      { text: "seven", start: 4.75, end: 5 }, // clipped from 0.75–1.25 to 0.75–1.0
      { text: "nine", start: 5, end: 5.5 },
      { text: "ten", start: 6, end: 6.5 },
    ]);
  });

  it("re-derives when the selection changes under a commit", () => {
    const workflow = workflowWithTakes();
    workflow.commit("take-b");
    expect(workflow.snapshot().outputDurationSeconds).toBe(12.25);
    workflow.select(4, 5); // a 1 s selection: shift becomes 2.25 - 1 = +1.25
    expect(workflow.snapshot().outputDurationSeconds).toBe(13.25);
  });
});

describe("revert", () => {
  it("refuses when nothing is committed", () => {
    const result = workflowWithTakes().revert();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("nothing-committed");
  });

  it("restores the original duration and words exactly, keeping takes and selection", () => {
    const workflow = workflowWithTakes();
    workflow.trimTake("take-a", 0.5, 2);
    workflow.commit("take-a");
    expect(workflow.revert()).toEqual({ ok: true });
    const snapshot = workflow.snapshot();
    expect(snapshot.committedTakeId).toBeNull();
    expect(snapshot.outputDurationSeconds).toBe(12);
    expect(snapshot.captionWords).toEqual(ORIGINAL_WORDS);
    expect(snapshot.takes.map((take) => take.id)).toEqual(["take-a", "take-b"]);
    expect(snapshot.takes[0]!.trim).toEqual({ start: 0.5, end: 2 });
    expect(snapshot.selection).toEqual({ start: 4, end: 6 });
    expect(workflow.revert().ok).toBe(false);
  });
});

describe("permissionDenied", () => {
  it("sets the problem with a default or given message", () => {
    const workflow = new RetakeWorkflow(12, ORIGINAL_WORDS);
    expect(workflow.permissionDenied()).toEqual({ ok: true });
    expect(workflow.snapshot().problem?.kind).toBe("permission-denied");
    expect(workflow.snapshot().problem?.message.length).toBeGreaterThan(0);
    workflow.permissionDenied("The browser blocked the microphone.");
    expect(workflow.snapshot().problem).toEqual({ kind: "permission-denied", message: "The browser blocked the microphone." });
  });

  it("loses no takes or commit, and only a successful addTake clears it", () => {
    const workflow = workflowWithTakes();
    workflow.commit("take-b");
    workflow.permissionDenied("No microphone.");
    const denied = workflow.snapshot();
    expect(denied.takes).toHaveLength(2);
    expect(denied.committedTakeId).toBe("take-b");
    expect(denied.outputDurationSeconds).toBe(12.25);
    expect(denied.captionWords).toEqual(TAKE_B_COMMITTED_WORDS);

    expect(workflow.addTake({ id: "take-b", durationSeconds: 1 }).ok).toBe(false);
    expect(workflow.snapshot().problem).not.toBeNull();
    expect(workflow.addTake({ id: "take-c", durationSeconds: 1 })).toEqual({ ok: true });
    expect(workflow.snapshot().problem).toBeNull();
    expect(workflow.snapshot().takes).toHaveLength(3);
    expect(workflow.snapshot().committedTakeId).toBe("take-b");
  });
});

describe("exportPlan", () => {
  it("is the original while uncommitted", () => {
    const workflow = workflowWithTakes();
    expect(workflow.exportPlan("wav")).toEqual({ format: "wav", durationSeconds: 12, captionWords: ORIGINAL_WORDS });
    expect(workflow.exportPlan("mp3")).toEqual({ format: "mp3", durationSeconds: 12, captionWords: ORIGINAL_WORDS });
  });

  it("is the committed output once a take is committed", () => {
    const workflow = workflowWithTakes();
    workflow.commit("take-b");
    expect(workflow.exportPlan("wav")).toEqual({ format: "wav", durationSeconds: 12.25, captionWords: TAKE_B_COMMITTED_WORDS });
    workflow.revert();
    expect(workflow.exportPlan("mp3")).toEqual({ format: "mp3", durationSeconds: 12, captionWords: ORIGINAL_WORDS });
  });
});

describe("serialize and restore", () => {
  it("round-trips selection, takes, trims and the commit", () => {
    const workflow = workflowWithTakes();
    workflow.trimTake("take-a", 0.5, 2);
    workflow.commit("take-b");
    workflow.permissionDenied("No microphone.");
    const restored = RetakeWorkflow.restore(workflow.serialize());
    expect(restored.snapshot()).toEqual(workflow.snapshot());
    expect(restored.exportPlan("wav")).toEqual(workflow.exportPlan("wav"));
    expect(restored.serialize()).toBe(workflow.serialize());
    // The restored workflow keeps working.
    expect(restored.revert()).toEqual({ ok: true });
    expect(restored.snapshot().captionWords).toEqual(ORIGINAL_WORDS);
  });

  it("round-trips a fresh workflow", () => {
    const workflow = new RetakeWorkflow(12, ORIGINAL_WORDS);
    expect(RetakeWorkflow.restore(workflow.serialize()).snapshot()).toEqual(workflow.snapshot());
  });

  it("throws on unusable input", () => {
    expect(() => RetakeWorkflow.restore("not json")).toThrow();
    expect(() => RetakeWorkflow.restore(JSON.stringify({ version: 2 }))).toThrow();
  });
});

describe("the complete retake journey", () => {
  it("records two takes, trims, compares, commits, reloads, exports and reverts", () => {
    const workflow = new RetakeWorkflow(12, ORIGINAL_WORDS);
    expect(workflow.select(4, 6)).toEqual({ ok: true });
    expect(workflow.addTake({ id: "take-a", durationSeconds: 2.5, words: TAKE_A_WORDS })).toEqual({ ok: true });
    expect(workflow.addTake({ id: "take-b", durationSeconds: 2.25, words: TAKE_B_WORDS })).toEqual({ ok: true });
    expect(workflow.snapshot().takes.map((take) => take.id)).toEqual(["take-a", "take-b"]);

    expect(workflow.trimTake("take-a", 0.5, 2)).toEqual({ ok: true });
    // Independently calculated: selection 6 - 4 = 2 s; take-a keeps 2.0 - 0.5 = 1.5 s; take-b keeps 2.25 s.
    expect(workflow.compare("take-a")).toEqual({ originalDurationSeconds: 2, takeDurationSeconds: 1.5, deltaSeconds: -0.5 });
    expect(workflow.compare("take-b")).toEqual({ originalDurationSeconds: 2, takeDurationSeconds: 2.25, deltaSeconds: 0.25 });

    expect(workflow.commit("take-b")).toEqual({ ok: true });
    // 12 - 2 + 2.25 = 12.25 s; before-words kept, take words at 4, after-words shifted +0.25.
    expect(workflow.snapshot().outputDurationSeconds).toBe(12.25);
    expect(workflow.snapshot().captionWords).toEqual(TAKE_B_COMMITTED_WORDS);

    // Reloading loses nothing.
    const restored = RetakeWorkflow.restore(workflow.serialize());
    expect(restored.snapshot()).toEqual(workflow.snapshot());

    // Exporting: the plan carries the output duration and caption words.
    const plan = restored.exportPlan("wav");
    expect(plan.format).toBe("wav");
    expect(plan.durationSeconds).toBe(12.25);
    expect(plan.captionWords).toEqual(TAKE_B_COMMITTED_WORDS);

    // The generated WAV matches independently calculated times: 12.25 s at 44.1 kHz mono 16-bit is
    // 12.25 * 44100 = 540225 frames, 1080450 data bytes, 88200 bytes per second.
    const sampleRate = 44100;
    const dataBytes = 1080450;
    const header = new DataView(wavHeader(sampleRate, dataBytes));
    expect(header.getUint32(40, true)).toBe(dataBytes);
    expect(header.getUint32(4, true)).toBe(36 + dataBytes);
    expect(header.getUint32(28, true)).toBe(sampleRate * 2);
    expect(dataBytes / (sampleRate * 2)).toBe(plan.durationSeconds);

    // The generated caption file matches independently calculated times: the words group into one
    // cue of "One".."nine" (0 to 6.75 s, wrapped at 42 characters) and one of "ten" (7.25 s,
    // held to 7.25 + 0.7 = 7.95 s).
    const srt = buildSrt(plan.captionWords.map((word) => ({ ...word, confidence: 1 })), []);
    expect(srt).toBe(
      "1\n00:00:00,000 --> 00:00:06,750\nOne two three four five\nsix seven eight nine\n" +
        "\n2\n00:00:07,250 --> 00:00:07,950\nten\n",
    );

    // A permission denial mid-journey loses no takes or commit; a later successful take clears it.
    restored.permissionDenied("The browser blocked the microphone.");
    expect(restored.snapshot().problem).toEqual({ kind: "permission-denied", message: "The browser blocked the microphone." });
    expect(restored.snapshot().committedTakeId).toBe("take-b");
    expect(restored.snapshot().takes).toHaveLength(2);
    expect(restored.snapshot().outputDurationSeconds).toBe(12.25);
    expect(restored.addTake({ id: "take-b", durationSeconds: 1 }).ok).toBe(false);
    expect(restored.snapshot().problem).not.toBeNull();
    expect(restored.addTake({ id: "take-c", durationSeconds: 1 })).toEqual({ ok: true });
    expect(restored.snapshot().problem).toBeNull();

    // Switching the committed take recomputes: take-a keeps 1.5 s, a shift of -0.5, so 11.5 s.
    expect(restored.commit("take-a")).toEqual({ ok: true });
    expect(restored.snapshot().outputDurationSeconds).toBe(11.5);
    expect(restored.snapshot().captionWords).toEqual(TAKE_A_COMMITTED_WORDS);

    // Reverting restores the original exactly, and exporting then exports the original.
    expect(restored.revert()).toEqual({ ok: true });
    expect(restored.snapshot().outputDurationSeconds).toBe(12);
    expect(restored.snapshot().captionWords).toEqual(ORIGINAL_WORDS);
    expect(restored.exportPlan("mp3")).toEqual({ format: "mp3", durationSeconds: 12, captionWords: ORIGINAL_WORDS });
  });
});
