// The render plan's contract: what plays where, to the frame, what identifies an export, and what is refused.
// How the worker turns a plan into a file is tested with real audio in api/test/render.test.ts.
import { describe, expect, it } from "vitest";
import { planReplacementRender, withTakeLengths, type PlannedReplacement, type RenderPlan, type RenderPlanInput, type RenderSegment } from "./renderPlan";

const base: RenderPlanInput = { durationSeconds: 10, sampleRate: 48000, format: "wav", source: "raw" };
/** Three seconds of a take in place of the recording's 2 to 4 s. */
const longer: PlannedReplacement = { id: "r1", takeId: "t1", takeDurationSeconds: 4, original: { start: 2, end: 4 }, trim: { start: 0.5, end: 3.5 } };

function planned(input: Partial<RenderPlanInput> = {}): RenderPlan {
  const plan = planReplacementRender({ ...base, ...input });
  if (!plan.ok) throw new Error(`refused: ${plan.message}`);
  return plan;
}
/** Each segment as [what, from, to, start in the file, end in the file]. */
const outline = (plan: RenderPlan) => plan.segments.map((s: RenderSegment) =>
  [s.takeId ?? s.kind, s.sourceStartSeconds, s.sourceEndSeconds, s.outputStartSeconds, s.outputEndSeconds]);

describe("what plays", () => {
  it("is the whole recording for a project without edits, with or without the newer fields", () => {
    const whole = [{
      kind: "source", sourceStartSeconds: 0, sourceEndSeconds: 10, outputStartSeconds: 0, outputEndSeconds: 10,
      outputStartFrame: 0, outputEndFrame: 480000, gain: 1, fadeInSeconds: 0, fadeOutSeconds: 0,
    }];
    expect(planned().segments).toStrictEqual(whole);
    expect(planned({ cuts: [], inserts: [], replacements: [] }).segments).toStrictEqual(whole);
    expect(planned()).toMatchObject({ ok: true, outputDurationSeconds: 10, outputFrames: 480000, format: "wav", source: "raw" });
  });

  it("is the recording without its cuts and with silence at its pauses, for a project from before punch and roll", () => {
    const plan = planned({ cuts: [{ start: 0, end: 1 }, { start: 5, end: 6 }, { start: 9, end: 12 }], inserts: [{ at: 3, duration: 0.5 }] });
    expect(outline(plan)).toEqual([["source", 1, 3, 0, 2], ["silence", 3, 3, 2, 2.5], ["source", 3, 5, 2.5, 4.5], ["source", 6, 9, 4.5, 7.5]]);
    expect(plan.outputDurationSeconds).toBe(7.5);
  });

  it("has the chosen part of the take in place of the passage, and everything after it moved", () => {
    const edits = { cuts: [{ start: 6, end: 7 }], inserts: [{ at: 8, duration: 0.5 }] };
    expect(outline(planned({ ...edits, replacements: [longer] }))).toEqual([
      ["source", 0, 2, 0, 2], ["t1", 0.5, 3.5, 2, 5], ["source", 4, 6, 5, 7], ["source", 7, 8, 7, 8], ["silence", 8, 8, 8, 8.5], ["source", 8, 10, 8.5, 10.5],
    ]);
    const shorter = { ...longer, trim: { start: 1, end: 1.5 } };
    expect(outline(planned({ ...edits, replacements: [shorter] })).slice(1, 4)).toEqual([["t1", 1, 1.5, 2, 2.5], ["source", 4, 6, 2.5, 4.5], ["source", 7, 8, 4.5, 5.5]]);
    expect(planned({ replacements: [longer] }).segments[1]).toMatchObject({ kind: "take", takeId: "t1", replacementId: "r1" });
  });

  it("takes replacements in any order, side by side, next to a cut and at either end of the recording", () => {
    const at = (id: string, start: number, end: number): PlannedReplacement => ({ ...longer, id, takeId: id, original: { start, end }, trim: { start: 0, end: 1 } });
    const plan = planned({ replacements: [at("d", 9.5, 10), at("b", 3, 5), at("a", 0, 1), at("c", 5, 6)], cuts: [{ start: 1, end: 3 }] });
    expect(outline(plan)).toEqual([["a", 0, 1, 0, 1], ["b", 0, 1, 1, 2], ["c", 0, 1, 2, 3], ["source", 6, 9.5, 3, 6.5], ["d", 0, 1, 6.5, 7.5]]);
    expect(outline(planned({ replacements: [at("all", 0, 10)] }))).toEqual([["all", 0, 1, 0, 1]]);
  });

  it("drops a pause strictly inside removed audio and keeps one at its edge, on its own side of a take", () => {
    const inserts = [{ at: 2, duration: 0.25 }, { at: 3, duration: 1 }, { at: 4, duration: 0.75 }, { at: 6, duration: 0.1 }, { at: 6.5, duration: 1 }, { at: 7, duration: 0.2 }];
    expect(outline(planned({ inserts, cuts: [{ start: 6, end: 7 }], replacements: [longer] }))).toEqual([
      ["source", 0, 2, 0, 2], ["silence", 2, 2, 2, 2.25], ["t1", 0.5, 3.5, 2.25, 5.25], ["silence", 4, 4, 5.25, 6], ["source", 4, 6, 6, 8],
      ["silence", 6, 6, 8, 8.1], ["silence", 7, 7, 8.1, 8.3], ["source", 7, 10, 8.3, 11.3],
    ]);
    // Past the end is at the end, as the worker has always played it.
    expect(outline(planned({ inserts: [{ at: 0, duration: 1 }, { at: 11, duration: 1 }] }))).toEqual([["silence", 0, 0, 0, 1], ["source", 0, 10, 1, 11], ["silence", 10, 10, 11, 12]]);
  });

  it("may be nothing at all", () => {
    expect(planned({ cuts: [{ start: 0, end: 10 }] })).toMatchObject({ segments: [], outputDurationSeconds: 0, outputFrames: 0 });
  });
});

describe("gain and fades", () => {
  const take = (options: Partial<PlannedReplacement>) => planned({ replacements: [{ ...longer, ...options }] }).segments[1]!;
  it("turn dB into a linear gain, 1 unless asked for", () => {
    expect(take({}).gain).toBe(1);
    expect(take({ gainDb: 0 }).gain).toBe(1);
    expect(take({ gainDb: -6 }).gain).toBeCloseTo(0.5012, 4);
    expect(take({ gainDb: 20 }).gain).toBeCloseTo(10);
  });
  it("keep each fade within half of the take's part", () => {
    expect(take({ fadeInSeconds: 0.2, fadeOutSeconds: 1.5 })).toMatchObject({ fadeInSeconds: 0.2, fadeOutSeconds: 1.5 });
    expect(take({ fadeInSeconds: 2, fadeOutSeconds: 60 })).toMatchObject({ fadeInSeconds: 1.5, fadeOutSeconds: 1.5 });
    expect(take({ fadeInSeconds: -1 })).toMatchObject({ fadeInSeconds: 0, fadeOutSeconds: 0 });
  });
  it("leave the recording and the pauses around the take alone", () => {
    const plan = planned({ replacements: [{ ...longer, gainDb: -6, fadeInSeconds: 1, fadeOutSeconds: 1 }], inserts: [{ at: 4, duration: 1 }] });
    for (const s of plan.segments.filter((one) => one.kind !== "take")) expect(s).toMatchObject({ gain: 1, fadeInSeconds: 0, fadeOutSeconds: 0 });
  });
});

describe("frames", () => {
  it("are the times rounded, one segment starting where the last one ends, for times that fall between samples", () => {
    for (const sampleRate of [44100, 48000, 22050]) {
      const plan = planned({
        durationSeconds: 60.00007, sampleRate, format: "mp3",
        cuts: Array.from({ length: 40 }, (_, i) => ({ start: 10 + i * 1.0137, end: 10.3333 + i * 1.0137 })), inserts: [{ at: 5.43215, duration: 0.33333 }],
        replacements: [{ ...longer, original: { start: 1.11111, end: 3.77777 }, trim: { start: 0.12345, end: 1.98765 } }],
      });
      let frame = 0;
      let seconds = 0;
      for (const s of plan.segments) {
        expect([s.outputStartFrame, s.outputStartSeconds]).toEqual([frame, seconds]);
        expect(s.outputStartFrame).toBe(Math.round(s.outputStartSeconds * sampleRate));
        expect(s.outputEndFrame).toBe(Math.round(s.outputEndSeconds * sampleRate));
        expect(s.outputEndFrame).toBeGreaterThan(s.outputStartFrame);
        [frame, seconds] = [s.outputEndFrame, s.outputEndSeconds];
      }
      expect([plan.outputFrames, plan.outputDurationSeconds]).toEqual([frame, seconds]);
      // Forty cuts on, rounding has not added up.
      expect(plan.outputDurationSeconds).toBeCloseTo(60.00007 - 40 * 0.3333 + 0.33333 + (1.98765 - 0.12345) - (3.77777 - 1.11111), 8);
    }
  });
  it("come out exact where the times are whole samples, with no noise from adding them up", () => {
    const plan = planned({ cuts: [{ start: 0.1, end: 0.3 }, { start: 0.7, end: 1.1 }], replacements: [{ ...longer, trim: { start: 0.2, end: 1.9 } }] });
    expect(plan.outputDurationSeconds).toBe(9.1);
    expect(plan.outputFrames).toBe(436800);
  });
});

describe("codec tolerance", () => {
  it("is a sample for WAV and the encoder's padding for MP3, around the same planned length", () => {
    const wav = planned({ replacements: [longer] });
    const mp3 = planned({ replacements: [longer], format: "mp3" });
    expect(wav.durationToleranceSeconds).toBe(1 / 48000);
    expect(mp3.durationToleranceSeconds).toBe(0.05);
    expect(mp3.segments).toEqual(wav.segments);
    expect([mp3.outputDurationSeconds, mp3.outputFrames]).toEqual([wav.outputDurationSeconds, wav.outputFrames]);
  });
});

describe("identity", () => {
  const edited: Partial<RenderPlanInput> = { cuts: [{ start: 6, end: 7 }], inserts: [{ at: 8, duration: 0.5 }], replacements: [longer] };
  const identity = (input: Partial<RenderPlanInput>) => planned({ ...edited, ...input }).identity;
  it("changes with everything that shapes the file", () => {
    const takes: Partial<PlannedReplacement>[] = [
      { id: "r2" }, { takeId: "t2" }, { takeDurationSeconds: 5 }, { original: { start: 2, end: 4.1 } }, { original: { start: 1.9, end: 4 } },
      { trim: { start: 0.4, end: 3.5 } }, { trim: { start: 0.5, end: 3.4 } }, { gainDb: -1 }, { fadeInSeconds: 0.01 }, { fadeOutSeconds: 0.01 },
    ];
    const all = [
      {}, { durationSeconds: 11 }, { sampleRate: 44100 }, { channels: 2 }, { format: "mp3" as const }, { source: "enhanced" as const },
      { cuts: [] }, { cuts: [{ start: 6, end: 7.001 }] }, { inserts: [] }, { inserts: [{ at: 8, duration: 0.6 }] }, { inserts: [{ at: 8.1, duration: 0.5 }] },
      { replacements: [] }, { replacements: [longer, { ...longer, id: "r2", original: { start: 4, end: 5 } }] },
      ...takes.map((change) => ({ replacements: [{ ...longer, ...change }] })),
    ].map(identity);
    expect(new Set(all).size).toBe(all.length);
  });
  it("is the same for the same edits, in whatever order they are listed", () => {
    expect(identity(structuredClone(edited))).toBe(identity({}));
    const two = [{ start: 6, end: 7 }, { start: 8, end: 9 }];
    const other = { ...longer, id: "r2", original: { start: 5, end: 6 } };
    expect(identity({ cuts: [...two].reverse(), inserts: [], replacements: [other, longer] })).toBe(identity({ cuts: two, inserts: [], replacements: [longer, other] }));
  });
});

describe("refusals", () => {
  const refused = (input: Partial<RenderPlanInput>) => {
    const plan = planReplacementRender({ ...base, ...input });
    if (plan.ok) throw new Error("planned");
    expect(plan.message).toMatch(/\.$/);
    return plan.reason;
  };
  const only = (change: Partial<PlannedReplacement>) => ({ replacements: [{ ...longer, ...change }] });

  it("name a take that cannot play: none chosen, no audio, or not the part chosen", () => {
    for (const change of [{ takeId: undefined }, { takeId: "" }, { takeDurationSeconds: undefined }, { takeDurationSeconds: 0 }, { takeDurationSeconds: NaN },
      { takeDurationSeconds: 3 }, { trim: { start: -0.5, end: 1 } }, { trim: { start: 5, end: 6 } }, { trim: { start: 2, end: 2 } }, { trim: { start: 3, end: 1 } }]) {
      expect(refused(only(change)), JSON.stringify(change)).toBe("failed-media");
    }
    const plan = planReplacementRender({ ...base, source: "enhanced", ...only({ takeDurationSeconds: undefined, original: { start: 65, end: 70 } }), durationSeconds: 90 });
    expect(plan).toEqual({ ok: false, reason: "failed-media", message: "The take for the replaced passage at 1:05 has no enhanced audio that can be used." });
  });
  it("name a passage that meets another one or a cut, however they lie", () => {
    const other = (start: number, end: number) => ({ replacements: [longer, { ...longer, id: "r2", original: { start, end } }] });
    for (const [start, end] of [[3, 5], [1, 3], [2.5, 3], [0, 9], [2, 4]] as const) {
      expect(refused(other(start, end)), `passage ${start}-${end}`).toBe("overlap");
      expect(refused({ ...only({}), cuts: [{ start, end }] }), `cut ${start}-${end}`).toBe("overlap");
    }
    // Hidden behind a cut that ends before it, a long one still counts.
    expect(refused({ ...only({}), cuts: [{ start: 0, end: 3 }, { start: 0.5, end: 1 }] })).toBe("overlap");
  });
  it("cover a passage the recording does not have and a recording that cannot be measured", () => {
    for (const original of [{ start: 9, end: 10.5 }, { start: 12, end: 13 }, { start: -1, end: 2 }, { start: 3, end: 3 }, { start: 4, end: 2 }]) {
      expect(refused(only({ original })), JSON.stringify(original)).toBe("outside-recording");
    }
    for (const input of [{ durationSeconds: 0 }, { durationSeconds: -1 }, { durationSeconds: NaN }, { durationSeconds: Infinity }, { sampleRate: 0 }, { sampleRate: -48000 }, { sampleRate: NaN }]) {
      expect(refused(input), JSON.stringify(input)).toBe("invalid-input");
    }
  });
  it("are given instead of throwing, whatever was saved", () => {
    for (const broken of [
      { replacements: [{ id: "r1" }] }, { replacements: [null] }, only({ gainDb: NaN }), only({ original: { start: NaN, end: 4 } }), only({ trim: { start: 0, end: Infinity } }),
      { cuts: [{ start: "a", end: 2 }] }, { inserts: [{ at: 1 }] },
    ]) {
      expect(refused(broken as unknown as Partial<RenderPlanInput>), JSON.stringify(broken)).toBe("invalid-input");
    }
  });
  it("do not come from edges that only differ by rounding, nor change the lists they are given", () => {
    const edits = { cuts: Object.freeze([{ start: 4.9996, end: 6 }, { start: 1, end: 2.0004 }]), inserts: Object.freeze([{ at: 5, duration: 1 }, { at: 0, duration: 1 }]),
      replacements: Object.freeze([{ ...longer, id: "r2", original: { start: 3.9997, end: 5 } }, longer, { ...longer, id: "r3", original: { start: 9, end: 10.0004 }, trim: { start: -0.0003, end: 4.0004 } }]) };
    expect(outline(planned(edits)).map(([what, , , start, end]) => [what, Math.round(start as number * 100) / 100, Math.round(end as number * 100) / 100])).toEqual([
      ["silence", 0, 1], ["source", 1, 2], ["t1", 2, 5], ["t1", 5, 8], ["silence", 8, 9], ["source", 9, 12], ["t1", 12, 16],
    ]);
  });
});

describe("withTakeLengths", () => {
  it("adds each take's length, in order, and lets an end run a few milliseconds past its audio", () => {
    const list = [{ ...longer, id: "late", takeId: "t2", original: { start: 8, end: 10.03 }, trim: { start: 0, end: 2.02 } }, { ...longer, takeDurationSeconds: undefined }];
    const [first, late] = withTakeLengths(list, 10, ({ takeId }) => (takeId === "t2" ? 2 : undefined));
    expect(first).toEqual({ ...longer, takeDurationSeconds: undefined });
    expect(late).toMatchObject({ id: "late", takeDurationSeconds: 2, original: { start: 8, end: 10 }, trim: { start: 0, end: 2 } });
    // Further than versions of one recording differ, it is a mistake, and stays for the plan to refuse.
    expect(withTakeLengths([{ ...longer, original: { start: 8, end: 10.2 } }], 10, () => 4)[0]!.original.end).toBe(10.2);
  });
});
