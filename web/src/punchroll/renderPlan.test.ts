import { describe, expect, it } from "vitest";
import {
  planReplacementRender,
  type Replacement,
  type ReplacementRenderInput,
  type ReplacementRenderPlan,
  type ReplacementRenderRefusal,
  type RenderSegment,
} from "./renderPlan";

const RATE = 10; // small rate so frames are easy to read

function input(overrides: Partial<ReplacementRenderInput> = {}): ReplacementRenderInput {
  return { durationSeconds: 10, sampleRate: RATE, format: "wav", source: "enhanced", ...overrides };
}

function replacement(overrides: Partial<Replacement> = {}): Replacement {
  return {
    id: "r1", takeId: "t1", takeDurationSeconds: 4,
    original: { start: 3, end: 4 }, trim: { start: 0.5, end: 2 },
    ...overrides,
  };
}

function planOk(value: ReplacementRenderInput): ReplacementRenderPlan {
  const result = planReplacementRender(value);
  if (!result.ok) throw new Error(`Expected a plan, got refusal ${result.reason}: ${result.message}`);
  return result;
}

function refusal(value: unknown): ReplacementRenderRefusal {
  const result = planReplacementRender(value as ReplacementRenderInput);
  if (result.ok) throw new Error("Expected a refusal, got a plan");
  return result;
}

/** Frames are round(seconds * sampleRate), segments are contiguous, and the totals match the last segment. */
function expectSampleAccurate(plan: ReplacementRenderPlan, rate: number) {
  plan.segments.forEach((segment, i) => {
    expect(segment.outputStartFrame).toBe(Math.round(segment.outputStartSeconds * rate));
    expect(segment.outputEndFrame).toBe(Math.round(segment.outputEndSeconds * rate));
    if (i > 0) {
      const previous = plan.segments[i - 1]!;
      expect(segment.outputStartSeconds).toBe(previous.outputEndSeconds);
      expect(segment.outputStartFrame).toBe(previous.outputEndFrame);
    }
  });
  const last = plan.segments[plan.segments.length - 1];
  if (last) {
    expect(plan.outputDurationSeconds).toBe(last.outputEndSeconds);
    expect(plan.outputFrames).toBe(last.outputEndFrame);
  }
  expect(plan.outputFrames).toBe(Math.round(plan.outputDurationSeconds * rate));
}

const kinds = (plan: ReplacementRenderPlan) => plan.segments.map((segment) => segment.kind);
const sourceSpans = (plan: ReplacementRenderPlan) =>
  plan.segments.map((segment) => [segment.sourceStartSeconds, segment.sourceEndSeconds]);
const outputSpans = (plan: ReplacementRenderPlan) =>
  plan.segments.map((segment) => [segment.outputStartSeconds, segment.outputEndSeconds]);
const takeOf = (plan: ReplacementRenderPlan): RenderSegment => {
  const take = plan.segments.find((segment) => segment.kind === "take");
  if (!take) throw new Error("Expected a take segment");
  return take;
};

describe("plain source (old projects)", () => {
  it("plans the whole recording as one source segment", () => {
    const plan = planOk(input());
    expect(plan.segments).toEqual([
      {
        kind: "source", sourceStartSeconds: 0, sourceEndSeconds: 10,
        outputStartSeconds: 0, outputEndSeconds: 10, outputStartFrame: 0, outputEndFrame: 100,
        gain: 1, fadeInSeconds: 0, fadeOutSeconds: 0,
      },
    ]);
    expect(plan.outputDurationSeconds).toBe(10);
    expect(plan.outputFrames).toBe(100);
    expect(plan.format).toBe("wav");
    expect(plan.source).toBe("enhanced");
    expect(plan.durationToleranceSeconds).toBe(1 / RATE);
    expect(typeof plan.identity).toBe("string");
    expect(plan.identity.length).toBeGreaterThan(0);
  });

  it("plans old projects with cuts and inserts but no replacements as source and silence only", () => {
    const plan = planOk(input({ cuts: [{ start: 1, end: 2 }], inserts: [{ at: 5, duration: 0.5 }] }));
    expect(kinds(plan)).toEqual(["source", "source", "silence", "source"]);
    expect(plan.segments.some((segment) => segment.kind === "take")).toBe(false);
  });

  it("treats an empty replacements list as no replacements", () => {
    const edits = { cuts: [{ start: 1, end: 2 }], inserts: [{ at: 5, duration: 0.5 }] };
    const absent = planOk(input(edits));
    const empty = planOk(input({ ...edits, replacements: [] }));
    expect(empty.segments).toEqual(absent.segments);
    expect(empty.identity).toBe(absent.identity);
  });

  it("gives MP3 the codec-padding tolerance and WAV one frame, with the same planned duration", () => {
    const edits = { cuts: [{ start: 1, end: 2 }], replacements: [replacement()] };
    const wav = planOk(input(edits));
    const mp3 = planOk(input({ ...edits, format: "mp3" }));
    expect(wav.durationToleranceSeconds).toBe(1 / RATE);
    expect(mp3.durationToleranceSeconds).toBe(0.05);
    expect(mp3.outputDurationSeconds).toBe(wav.outputDurationSeconds);
    expect(mp3.outputFrames).toBe(wav.outputFrames);
    expect(mp3.segments).toEqual(wav.segments);
    expect(mp3.identity).not.toBe(wav.identity);
  });

  it("ignores channels in the plan and the identity", () => {
    const base = input({ replacements: [replacement()] });
    const withChannels = planOk({ ...base, channels: 2 });
    expect(withChannels.segments).toEqual(planOk(base).segments);
    expect(withChannels.identity).toBe(planOk(base).identity);
  });
});

describe("cuts", () => {
  it("removes the cut range and shifts everything after it", () => {
    const plan = planOk(input({ cuts: [{ start: 1, end: 2 }] }));
    expect(plan.segments).toEqual([
      {
        kind: "source", sourceStartSeconds: 0, sourceEndSeconds: 1,
        outputStartSeconds: 0, outputEndSeconds: 1, outputStartFrame: 0, outputEndFrame: 10,
        gain: 1, fadeInSeconds: 0, fadeOutSeconds: 0,
      },
      {
        kind: "source", sourceStartSeconds: 2, sourceEndSeconds: 10,
        outputStartSeconds: 1, outputEndSeconds: 9, outputStartFrame: 10, outputEndFrame: 90,
        gain: 1, fadeInSeconds: 0, fadeOutSeconds: 0,
      },
    ]);
    expect(plan.outputDurationSeconds).toBe(9);
    expect(plan.outputFrames).toBe(90);
  });

  it("sorts unsorted cuts and merges overlapping ones", () => {
    const unsorted = planOk(input({ cuts: [{ start: 3, end: 4 }, { start: 1, end: 2 }] }));
    expect(sourceSpans(unsorted)).toEqual([[0, 1], [2, 3], [4, 10]]);
    const merged = planOk(input({ cuts: [{ start: 1, end: 2 }, { start: 1.5, end: 3 }] }));
    expect(sourceSpans(merged)).toEqual([[0, 1], [3, 10]]);
    expect(merged.outputDurationSeconds).toBe(8);
  });

  it("clamps cuts to the recording and drops empty ones", () => {
    const plan = planOk(input({ cuts: [{ start: -1, end: 2 }, { start: 20, end: 30 }, { start: 5, end: 5 }] }));
    expect(sourceSpans(plan)).toEqual([[2, 10]]);
    expect(plan.outputDurationSeconds).toBe(8);
  });

  it("plans a fully cut recording as zero length", () => {
    const plan = planOk(input({ cuts: [{ start: 0, end: 10 }] }));
    expect(plan.segments).toEqual([]);
    expect(plan.outputDurationSeconds).toBe(0);
    expect(plan.outputFrames).toBe(0);
  });
});

describe("inserts", () => {
  it("adds silence at the source point, before the audio there", () => {
    const plan = planOk(input({ inserts: [{ at: 5, duration: 1 }] }));
    expect(plan.segments).toEqual([
      {
        kind: "source", sourceStartSeconds: 0, sourceEndSeconds: 5,
        outputStartSeconds: 0, outputEndSeconds: 5, outputStartFrame: 0, outputEndFrame: 50,
        gain: 1, fadeInSeconds: 0, fadeOutSeconds: 0,
      },
      {
        kind: "silence", sourceStartSeconds: 5, sourceEndSeconds: 5,
        outputStartSeconds: 5, outputEndSeconds: 6, outputStartFrame: 50, outputEndFrame: 60,
        gain: 1, fadeInSeconds: 0, fadeOutSeconds: 0,
      },
      {
        kind: "source", sourceStartSeconds: 5, sourceEndSeconds: 10,
        outputStartSeconds: 6, outputEndSeconds: 11, outputStartFrame: 60, outputEndFrame: 110,
        gain: 1, fadeInSeconds: 0, fadeOutSeconds: 0,
      },
    ]);
    expect(plan.outputDurationSeconds).toBe(11);
  });

  it("drops an insert strictly inside removed audio", () => {
    const inCut = planOk(input({ cuts: [{ start: 4, end: 6 }], inserts: [{ at: 5, duration: 1 }] }));
    expect(kinds(inCut)).toEqual(["source", "source"]);
    expect(inCut.outputDurationSeconds).toBe(8);
    const inReplacement = planOk(input({ inserts: [{ at: 3.5, duration: 1 }], replacements: [replacement()] }));
    expect(kinds(inReplacement)).toEqual(["source", "take", "source"]);
  });

  it("keeps an insert at a cut's edge and plays it at the join", () => {
    const atStart = planOk(input({ cuts: [{ start: 4, end: 6 }], inserts: [{ at: 4, duration: 1 }] }));
    expect(kinds(atStart)).toEqual(["source", "silence", "source"]);
    expect(atStart.segments[1]).toMatchObject({
      sourceStartSeconds: 4, sourceEndSeconds: 4, outputStartSeconds: 4, outputEndSeconds: 5,
    });
    expect(atStart.segments[2]).toMatchObject({ sourceStartSeconds: 6, outputStartSeconds: 5, outputEndSeconds: 9 });
    expect(atStart.outputDurationSeconds).toBe(9);

    const atEnd = planOk(input({ cuts: [{ start: 4, end: 6 }], inserts: [{ at: 6, duration: 1 }] }));
    expect(kinds(atEnd)).toEqual(["source", "silence", "source"]);
    expect(atEnd.segments[1]).toMatchObject({
      sourceStartSeconds: 6, sourceEndSeconds: 6, outputStartSeconds: 4, outputEndSeconds: 5,
    });
    // Both edges put the silence at the same output span.
    expect(outputSpans(atEnd)).toEqual(outputSpans(atStart));
  });

  it("snaps an insert within the rounding slack of an edge to that edge", () => {
    const nearStart = planOk(input({ cuts: [{ start: 4, end: 6 }], inserts: [{ at: 4.0001, duration: 1 }] }));
    expect(nearStart.segments[1]).toMatchObject({
      kind: "silence", sourceStartSeconds: 4, outputStartSeconds: 4, outputEndSeconds: 5,
    });
    const nearEnd = planOk(input({ cuts: [{ start: 4, end: 6 }], inserts: [{ at: 5.9999, duration: 1 }] }));
    expect(nearEnd.segments[1]).toMatchObject({
      kind: "silence", sourceStartSeconds: 6, outputStartSeconds: 4, outputEndSeconds: 5,
    });
  });

  it("plays an insert at a replacement's start before the take and at its end after it", () => {
    const before = planOk(input({ inserts: [{ at: 3, duration: 1 }], replacements: [replacement()] }));
    expect(kinds(before)).toEqual(["source", "silence", "take", "source"]);
    expect(before.segments[1]).toMatchObject({ outputStartSeconds: 3, outputEndSeconds: 4 });
    expect(before.segments[2]).toMatchObject({ kind: "take", outputStartSeconds: 4, outputEndSeconds: 5.5 });

    const after = planOk(input({ inserts: [{ at: 4, duration: 1 }], replacements: [replacement()] }));
    expect(kinds(after)).toEqual(["source", "take", "silence", "source"]);
    expect(after.segments[2]).toMatchObject({ kind: "silence", outputStartSeconds: 4.5, outputEndSeconds: 5.5 });
  });

  it("drops inserts with no positive duration and clamps points past the ends", () => {
    const zero = planOk(input({ inserts: [{ at: 5, duration: 0 }, { at: 6, duration: -1 }] }));
    expect(zero.segments.length).toBe(1);
    expect(zero.outputDurationSeconds).toBe(10);

    const beyond = planOk(input({ inserts: [{ at: 20, duration: 1 }] }));
    expect(kinds(beyond)).toEqual(["source", "silence"]);
    expect(beyond.segments[1]).toMatchObject({
      sourceStartSeconds: 10, sourceEndSeconds: 10, outputStartSeconds: 10, outputEndSeconds: 11,
    });
    expect(beyond.outputDurationSeconds).toBe(11);
  });

  it("adds each insert at a shared point", () => {
    const plan = planOk(input({ inserts: [{ at: 5, duration: 1 }, { at: 5, duration: 0.5 }] }));
    expect(kinds(plan)).toEqual(["source", "silence", "silence", "source"]);
    expect(plan.outputDurationSeconds).toBe(11.5);
  });
});

describe("replacements", () => {
  it("substitutes the trimmed take for the original interval and shifts what follows", () => {
    const plan = planOk(input({ replacements: [replacement()] }));
    expect(plan.segments).toEqual([
      {
        kind: "source", sourceStartSeconds: 0, sourceEndSeconds: 3,
        outputStartSeconds: 0, outputEndSeconds: 3, outputStartFrame: 0, outputEndFrame: 30,
        gain: 1, fadeInSeconds: 0, fadeOutSeconds: 0,
      },
      {
        kind: "take", takeId: "t1", replacementId: "r1",
        sourceStartSeconds: 0.5, sourceEndSeconds: 2,
        outputStartSeconds: 3, outputEndSeconds: 4.5, outputStartFrame: 30, outputEndFrame: 45,
        gain: 1, fadeInSeconds: 0, fadeOutSeconds: 0,
      },
      {
        kind: "source", sourceStartSeconds: 4, sourceEndSeconds: 10,
        outputStartSeconds: 4.5, outputEndSeconds: 10.5, outputStartFrame: 45, outputEndFrame: 105,
        gain: 1, fadeInSeconds: 0, fadeOutSeconds: 0,
      },
    ]);
    // 10 - 1 (replaced) + 1.5 (take): the take runs longer, so the tail shifts by 0.5.
    expect(plan.outputDurationSeconds).toBe(10.5);
    expect(plan.outputFrames).toBe(105);
  });

  it("does not shift anything when the take is as long as the interval", () => {
    const plan = planOk(input({ replacements: [replacement({ trim: { start: 0, end: 1 } })] }));
    expect(outputSpans(plan)).toEqual([[0, 3], [3, 4], [4, 10]]);
    expect(plan.outputDurationSeconds).toBe(10);
  });

  it("turns gainDb into linear gain, defaulting to 1", () => {
    expect(takeOf(planOk(input({ replacements: [replacement()] }))).gain).toBe(1);
    expect(takeOf(planOk(input({ replacements: [replacement({ gainDb: 6 })] }))).gain).toBe(10 ** (6 / 20));
    expect(takeOf(planOk(input({ replacements: [replacement({ gainDb: -6 })] }))).gain).toBe(10 ** (-6 / 20));
  });

  it("clamps fades to half the take segment and to zero at the bottom", () => {
    // The default trim plays 1.5s, so half the segment is 0.75.
    const long = takeOf(planOk(input({ replacements: [replacement({ fadeInSeconds: 1, fadeOutSeconds: 2 })] })));
    expect(long.fadeInSeconds).toBe(0.75);
    expect(long.fadeOutSeconds).toBe(0.75);
    const short = takeOf(planOk(input({ replacements: [replacement({ fadeInSeconds: 0.25, fadeOutSeconds: 0.5 })] })));
    expect(short.fadeInSeconds).toBe(0.25);
    expect(short.fadeOutSeconds).toBe(0.5);
    const negative = takeOf(planOk(input({ replacements: [replacement({ fadeInSeconds: -1 })] })));
    expect(negative.fadeInSeconds).toBe(0);
  });

  it("allows replacements and cuts that only touch at an edge", () => {
    const touchingCut = planOk(input({
      cuts: [{ start: 1, end: 2 }],
      replacements: [replacement({ original: { start: 2, end: 3 } })],
    }));
    expect(kinds(touchingCut)).toEqual(["source", "take", "source"]);
    const touchingPair = planOk(input({ replacements: [
      replacement({ id: "r1", original: { start: 1, end: 2 } }),
      replacement({ id: "r2", original: { start: 2, end: 3 } }),
    ] }));
    expect(kinds(touchingPair)).toEqual(["source", "take", "take", "source"]);
  });
});

describe("combined edits", () => {
  it("plans cuts, inserts and a replacement together, sample-accurately", () => {
    const plan = planOk(input({
      cuts: [{ start: 1, end: 2 }],
      inserts: [{ at: 5, duration: 0.5 }],
      replacements: [replacement({ gainDb: 6, fadeInSeconds: 1, fadeOutSeconds: 0.25 })],
    }));
    expect(plan.segments).toEqual([
      {
        kind: "source", sourceStartSeconds: 0, sourceEndSeconds: 1,
        outputStartSeconds: 0, outputEndSeconds: 1, outputStartFrame: 0, outputEndFrame: 10,
        gain: 1, fadeInSeconds: 0, fadeOutSeconds: 0,
      },
      {
        kind: "source", sourceStartSeconds: 2, sourceEndSeconds: 3,
        outputStartSeconds: 1, outputEndSeconds: 2, outputStartFrame: 10, outputEndFrame: 20,
        gain: 1, fadeInSeconds: 0, fadeOutSeconds: 0,
      },
      {
        kind: "take", takeId: "t1", replacementId: "r1",
        sourceStartSeconds: 0.5, sourceEndSeconds: 2,
        outputStartSeconds: 2, outputEndSeconds: 3.5, outputStartFrame: 20, outputEndFrame: 35,
        gain: 10 ** (6 / 20), fadeInSeconds: 0.75, fadeOutSeconds: 0.25,
      },
      {
        kind: "source", sourceStartSeconds: 4, sourceEndSeconds: 5,
        outputStartSeconds: 3.5, outputEndSeconds: 4.5, outputStartFrame: 35, outputEndFrame: 45,
        gain: 1, fadeInSeconds: 0, fadeOutSeconds: 0,
      },
      {
        kind: "silence", sourceStartSeconds: 5, sourceEndSeconds: 5,
        outputStartSeconds: 4.5, outputEndSeconds: 5, outputStartFrame: 45, outputEndFrame: 50,
        gain: 1, fadeInSeconds: 0, fadeOutSeconds: 0,
      },
      {
        kind: "source", sourceStartSeconds: 5, sourceEndSeconds: 10,
        outputStartSeconds: 5, outputEndSeconds: 10, outputStartFrame: 50, outputEndFrame: 100,
        gain: 1, fadeInSeconds: 0, fadeOutSeconds: 0,
      },
    ]);
    // 10 - 1 (cut) - 1 (replaced) + 1.5 (take) + 0.5 (insert)
    expect(plan.outputDurationSeconds).toBe(10);
    expect(plan.outputFrames).toBe(100);
    expectSampleAccurate(plan, RATE);
  });

  it("keeps frames sample-accurate at a real sample rate", () => {
    const plan = planOk({
      durationSeconds: 3, sampleRate: 44100, format: "wav", source: "raw",
      cuts: [{ start: 0.5, end: 1 }],
      inserts: [{ at: 1.5, duration: 0.25 }],
      replacements: [{
        id: "r1", takeId: "t1", takeDurationSeconds: 2,
        original: { start: 2, end: 2.5 }, trim: { start: 0.25, end: 0.75 },
      }],
    });
    expect(kinds(plan)).toEqual(["source", "source", "silence", "source", "take", "source"]);
    expect(plan.outputDurationSeconds).toBe(2.75);
    expect(plan.outputFrames).toBe(121275);
    expect(plan.segments[0]).toMatchObject({ outputStartFrame: 0, outputEndFrame: 22050 });
    expect(plan.segments[2]).toMatchObject({ kind: "silence", outputStartFrame: 44100, outputEndFrame: 55125 });
    expect(plan.segments[4]).toMatchObject({ kind: "take", outputStartFrame: 77175, outputEndFrame: 99225 });
    expectSampleAccurate(plan, 44100);
  });

  it("stays contiguous when seconds do not land on whole frames", () => {
    const plan = planOk({
      durationSeconds: 1, sampleRate: 3, format: "mp3", source: "enhanced",
      cuts: [{ start: 0.1, end: 0.2 }],
      inserts: [{ at: 0.5, duration: 0.33 }],
      replacements: [{
        id: "r1", takeId: "t1", takeDurationSeconds: 1,
        original: { start: 0.6, end: 0.7 }, trim: { start: 0.05, end: 0.35 },
      }],
    });
    expect(plan.durationToleranceSeconds).toBe(0.05);
    expectSampleAccurate(plan, 3);
  });
});

describe("identity", () => {
  const base = input({
    cuts: [{ start: 1, end: 2 }],
    inserts: [{ at: 5, duration: 0.5 }],
    replacements: [replacement({ gainDb: 6, fadeInSeconds: 0.25, fadeOutSeconds: 0.25 })],
  });

  it("is deterministic and independent of the input's key order", () => {
    expect(planOk(base).identity).toBe(planOk(base).identity);
    expect(planOk(JSON.parse(JSON.stringify(base)) as ReplacementRenderInput).identity).toBe(planOk(base).identity);
    const reordered: Replacement = {
      trim: { start: 0.5, end: 2 }, fadeOutSeconds: 0.25, original: { start: 3, end: 4 },
      gainDb: 6, takeDurationSeconds: 4, fadeInSeconds: 0.25, takeId: "t1", id: "r1",
    };
    expect(planOk(input({ replacements: [reordered] })).identity)
      .toBe(planOk(input({ replacements: [replacement({ gainDb: 6, fadeInSeconds: 0.25, fadeOutSeconds: 0.25 })] })).identity);
  });

  it("changes when any covered input changes", () => {
    const identity = planOk(base).identity;
    const mutations: ReplacementRenderInput[] = [
      { ...base, durationSeconds: 11 },
      { ...base, sampleRate: 44100 },
      { ...base, format: "mp3" },
      { ...base, source: "raw" },
      { ...base, cuts: [{ start: 1, end: 2.5 }] },
      { ...base, cuts: [{ start: 1, end: 2 }, { start: 7, end: 8 }] },
      { ...base, inserts: [{ at: 5, duration: 0.7 }] },
      { ...base, inserts: [{ at: 5, duration: 0.5 }, { at: 8, duration: 0.5 }] },
      { ...base, replacements: [replacement({ id: "r2", gainDb: 6, fadeInSeconds: 0.25, fadeOutSeconds: 0.25 })] },
      { ...base, replacements: [replacement({ takeId: "t2", gainDb: 6, fadeInSeconds: 0.25, fadeOutSeconds: 0.25 })] },
      { ...base, replacements: [replacement({ takeDurationSeconds: 5, gainDb: 6, fadeInSeconds: 0.25, fadeOutSeconds: 0.25 })] },
      { ...base, replacements: [replacement({ original: { start: 3.5, end: 4 }, gainDb: 6, fadeInSeconds: 0.25, fadeOutSeconds: 0.25 })] },
      { ...base, replacements: [replacement({ trim: { start: 0.5, end: 1.5 }, gainDb: 6, fadeInSeconds: 0.25, fadeOutSeconds: 0.25 })] },
      { ...base, replacements: [replacement({ gainDb: 3, fadeInSeconds: 0.25, fadeOutSeconds: 0.25 })] },
      { ...base, replacements: [replacement({ fadeInSeconds: 0.25, fadeOutSeconds: 0.25 })] }, // gainDb dropped
      { ...base, replacements: [replacement({ gainDb: 6, fadeInSeconds: 0.5, fadeOutSeconds: 0.25 })] },
      { ...base, replacements: [replacement({ gainDb: 6, fadeInSeconds: 0.25, fadeOutSeconds: 0.5 })] },
      { ...base, replacements: [replacement({ gainDb: 6, fadeInSeconds: 0.25 })] }, // fadeOutSeconds dropped
    ];
    for (const mutated of mutations) {
      expect(planOk(mutated).identity).not.toBe(identity);
    }
  });

  it("changes when replacements are reordered", () => {
    const two = (list: Replacement[]) => input({ replacements: list });
    const r1 = replacement({ id: "r1", original: { start: 1, end: 2 } });
    const r2 = replacement({ id: "r2", original: { start: 5, end: 6 } });
    expect(planOk(two([r1, r2])).identity).not.toBe(planOk(two([r2, r1])).identity);
  });
});

describe("refusals", () => {
  it("refuses a non-positive or non-finite duration or sample rate", () => {
    for (const durationSeconds of [0, -1, NaN, Infinity]) {
      expect(refusal(input({ durationSeconds })).reason).toBe("invalid-input");
    }
    for (const sampleRate of [0, -44100, NaN]) {
      expect(refusal(input({ sampleRate })).reason).toBe("invalid-input");
    }
  });

  it("refuses an unknown format or source", () => {
    expect(refusal({ ...input(), format: "flac" }).reason).toBe("invalid-input");
    expect(refusal({ ...input(), source: "other" }).reason).toBe("invalid-input");
  });

  it("refuses a replacement outside the recording", () => {
    for (const original of [{ start: 9, end: 11 }, { start: -1, end: 2 }, { start: 4, end: 4 }, { start: 5, end: 4 }]) {
      expect(refusal(input({ replacements: [replacement({ original })] })).reason).toBe("invalid-input");
    }
  });

  it("refuses missing take media as failed-media", () => {
    expect(refusal(input({ replacements: [replacement({ takeId: undefined })] })).reason).toBe("failed-media");
    expect(refusal(input({ replacements: [replacement({ takeId: "" })] })).reason).toBe("failed-media");
    expect(refusal(input({ replacements: [replacement({ takeDurationSeconds: undefined })] })).reason).toBe("failed-media");
    expect(refusal(input({ replacements: [replacement({ takeDurationSeconds: 0 })] })).reason).toBe("failed-media");
    expect(refusal(input({ replacements: [replacement({ takeDurationSeconds: NaN })] })).reason).toBe("failed-media");
  });

  it("refuses a trim outside the take as failed-media", () => {
    for (const trim of [{ start: 3, end: 5 }, { start: -1, end: 2 }, { start: 2, end: 2 }, { start: 3, end: 2 }]) {
      expect(refusal(input({ replacements: [replacement({ trim })] })).reason).toBe("failed-media");
    }
  });

  it("refuses overlapping replacements and replacements overlapping a cut as overlap", () => {
    const pair = refusal(input({ replacements: [
      replacement({ id: "r1", original: { start: 1, end: 3 } }),
      replacement({ id: "r2", original: { start: 2, end: 4 } }),
    ] }));
    expect(pair.reason).toBe("overlap");
    const withCut = refusal(input({
      cuts: [{ start: 2, end: 3 }],
      replacements: [replacement({ original: { start: 1, end: 2.5 } })],
    }));
    expect(withCut.reason).toBe("overlap");
  });

  it("carries a human-readable message with every refusal", () => {
    const result = refusal(input({ durationSeconds: 0 }));
    expect(result.ok).toBe(false);
    expect(result.message.length).toBeGreaterThan(0);
  });

  it("never throws, whatever shape the input arrives in", () => {
    const garbage: unknown[] = [
      undefined, null, 42, "nope",
      { ...input(), cuts: "abc" },
      { ...input(), cuts: [null] },
      { ...input(), inserts: [{ at: "x", duration: 1 }] },
      { ...input(), inserts: "abc" },
      { ...input(), replacements: [{ id: "r1" }] },
      { ...input(), replacements: "abc" },
      { ...input(), replacements: [replacement({ gainDb: NaN })] },
    ];
    for (const value of garbage) {
      let result: ReplacementRenderPlan | ReplacementRenderRefusal | undefined;
      expect(() => { result = planReplacementRender(value as ReplacementRenderInput); }).not.toThrow();
      expect(result).toBeDefined();
      expect(result!.ok).toBe(false);
    }
  });
});
