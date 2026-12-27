import { describe, expect, it } from "vitest";
import type { Word } from "../api/types";
import { RetakeWorkflow } from "./retakeWorkflow";
import { onTranscript } from "./useRetake";

const w = (text: string, start: number, end: number): Word => ({ text, start, end });

describe("onTranscript", () => {
  // Proofreading joins what was heard as "micro phone" while its retake is under way. The times stay.
  const heard = [w("The", 0, 0.5), w("micro", 1, 1.4), w("phone", 1.4, 2), w("workz.", 2.5, 3)];
  const fixed = [w("The", 0, 0.5), w("microphone", 1, 2), w("works.", 2.5, 3)];

  it("keeps the passage, the takes, their trims and the one in use, with the new words", () => {
    const before = new RetakeWorkflow(4, heard);
    before.select(1, 2);
    before.addTake({ id: "a", durationSeconds: 2, words: [w("micro", 0.5, 0.9), w("phone", 0.9, 1.5)] });
    before.addTake({ id: "b", durationSeconds: 3 });
    before.trimTake("a", 0.25, 1.75);
    before.commit("a");
    const after = onTranscript(before.snapshot(), 4, fixed, (id) => (id === "a" ? [w("microphone", 0.5, 1.5)] : []));
    const { captionWords, takes: [a, b], ...rest } = after.snapshot();
    const { captionWords: _words, takes: [oldA, oldB], ...restBefore } = before.snapshot();
    expect(rest).toEqual(restBefore);
    expect([a, b]).toEqual([{ ...oldA, words: [w("microphone", 0.5, 1.5)] }, oldB]);
    // The take is on from 1 to 2.5 and "microphone" 0.25 s into it; what follows is half a second later.
    expect(captionWords).toEqual([w("The", 0, 0.5), w("microphone", 1.25, 2.25), w("works.", 3, 3.5)]);
  });

  it("leaves the original in use when it was", () => {
    const before = new RetakeWorkflow(4, heard);
    before.select(1, 2);
    before.addTake({ id: "a", durationSeconds: 2 });
    expect(onTranscript(before.snapshot(), 4, fixed, () => []).exportPlan("wav")).toEqual({ format: "wav", durationSeconds: 4, captionWords: fixed });
  });
});
