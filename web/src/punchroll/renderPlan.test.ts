import { describe, expect, it } from "vitest";
import { planReplacementRender, type ReplacementRenderInput, type RenderReplacement } from "./renderPlan";

const RATE = 100;
const base: ReplacementRenderInput = { durationSeconds: 10, sampleRate: RATE, format: "wav", source: "enhanced" };

const plan = (overrides: Partial<ReplacementRenderInput> = {}) => planReplacementRender({ ...base, ...overrides });

const ok = (overrides: Partial<ReplacementRenderInput> = {}) => {
  const result = plan(overrides);
  if (!result.ok) throw new Error(`Expected a plan, got refusal: ${result.reason} ${result.message}`);
  return result;
};

const replacement = (overrides: Partial<RenderReplacement> = {}): RenderReplacement => ({
  id: "r1",
  takeId: "t1",
  takeDurationSeconds: 5,
  original: { start: 2, end: 3 },
  trim: { start: 1, end: 2.5 },
  ...overrides,
});

describe("plain source (old projects)", () => {
  it("plans the whole recording as one source segment", () => {
    const result = ok();
    expect(result.segments).toHaveLength(1);
    const segment = result.segments[0]!;
    expect(segment.kind).toBe("source");
    expect(segment.takeId).toBeUndefined();
    expect(segment.replacementId).toBeUndefined();
    expect(segment.sourceStartSeconds).toBe(0);
    expect(segment.sourceEndSeconds).toBe(10);
    expect(segment.outputStartSeconds).toBe(0);
    expect(segment.outputEndSeconds).toBe(10);
    expect(segment.outputStartFrame).toBe(0);
    expect(segment.outputEndFrame).toBe(1000);
    expect(segment.gain).toBe(1);
    expect(segment.fadeInSeconds).toBe(0);
    expect(segment.fadeOutSeconds).toBe(0);
    expect(result.outputFrames).toBe(1000);
    expect(result.outputDurationSeconds).toBe(10);
    expect(result.format).toBe("wav");
    expect(result.source).toBe("enhanced");
  });

  it("allows one sample of tolerance for WAV and the codec padding for MP3", () => {
    expect(ok().durationToleranceSeconds).toBe(1 / RATE);
    expect(ok({ format: "mp3" }).durationToleranceSeconds).toBe(0.05);
  });

  it("plans the same duration for both formats", () => {
    const wav = ok({ format: "wav" });
    const mp3 = ok({ format: "mp3" });
    expect(mp3.segments).toEqual(wav.segments);
    expect(mp3.outputFrames).toBe(wav.outputFrames);
    expect(mp3.outputDurationSeconds).toBe(wav.outputDurationSeconds);
    expect(mp3.identity).not.toBe(wav.identity);
  });

  it("is stable for identical input", () => {
    expect(ok().identity).toBe(ok().identity);
  });
});

describe("raw and enhanced sources", () => {
  it("plans the same geometry but a different identity", () => {
    const raw = ok({ source: "raw" });
    const enhanced = ok({ source: "enhanced" });
    expect(raw.source).toBe("raw");
    expect(raw.segments).toEqual(enhanced.segments);
    expect(raw.identity).not.toBe(enhanced.identity);
  });
});

describe("cuts", () => {
  it("removes the cut range and closes the gap", () => {
    const result = ok({ cuts: [{ start: 2, end: 3 }] });
    expect(result.segments.map((s) => [s.kind, s.outputStartFrame, s.outputEndFrame])).toEqual([
      ["source", 0, 200],
      ["source", 200, 900],
    ]);
    expect(result.segments[0]!.sourceStartSeconds).toBe(0);
    expect(result.segments[0]!.sourceEndSeconds).toBe(2);
    expect(result.segments[1]!.sourceStartSeconds).toBe(3);
    expect(result.segments[1]!.sourceEndSeconds).toBe(10);
    expect(result.outputFrames).toBe(900);
    expect(result.outputDurationSeconds).toBe(9);
  });

  it("merges overlapping cuts but keeps touching ones separate", () => {
    const merged = ok({ cuts: [{ start: 1, end: 2.5 }, { start: 2, end: 3 }] });
    expect(merged.segments.map((s) => [s.outputStartFrame, s.outputEndFrame])).toEqual([
      [0, 100],
      [100, 800],
    ]);
    expect(merged.outputFrames).toBe(800);

    const touching = ok({ cuts: [{ start: 1, end: 2 }, { start: 2, end: 3 }] });
    expect(touching.outputFrames).toBe(800);
  });

  it("drops degenerate cuts and clamps cuts to the recording", () => {
    expect(ok({ cuts: [{ start: 2, end: 2 }] }).outputFrames).toBe(1000);

    const before = ok({ cuts: [{ start: -1, end: 2 }] });
    expect(before.segments.map((s) => [s.sourceStartSeconds, s.sourceEndSeconds])).toEqual([[2, 10]]);
    expect(before.outputFrames).toBe(800);

    const after = ok({ cuts: [{ start: 9, end: 20 }] });
    expect(after.segments.map((s) => [s.sourceStartSeconds, s.sourceEndSeconds])).toEqual([[0, 9]]);
    expect(after.outputFrames).toBe(900);

    const everything = ok({ cuts: [{ start: 0, end: 10 }] });
    expect(everything.segments).toEqual([]);
    expect(everything.outputFrames).toBe(0);
    expect(everything.outputDurationSeconds).toBe(0);
  });
});

describe("inserts", () => {
  it("adds silence at the insert point", () => {
    const result = ok({ inserts: [{ at: 4, duration: 0.5 }] });
    expect(result.segments.map((s) => [s.kind, s.outputStartFrame, s.outputEndFrame])).toEqual([
      ["source", 0, 400],
      ["silence", 400, 450],
      ["source", 450, 1050],
    ]);
    const silence = result.segments[1]!;
    expect(silence.sourceStartSeconds).toBe(4);
    expect(silence.sourceEndSeconds).toBe(4);
    expect(result.outputFrames).toBe(1050);
  });

  it("drops an insert strictly inside a cut but keeps one at its edges", () => {
    const inside = ok({ cuts: [{ start: 2, end: 3 }], inserts: [{ at: 2.5, duration: 1 }] });
    expect(inside.segments.map((s) => s.kind)).toEqual(["source", "source"]);
    expect(inside.outputFrames).toBe(900);

    for (const at of [2, 3]) {
      const edge = ok({ cuts: [{ start: 2, end: 3 }], inserts: [{ at, duration: 1 }] });
      expect(edge.segments.map((s) => [s.kind, s.outputStartFrame, s.outputEndFrame])).toEqual([
        ["source", 0, 200],
        ["silence", 200, 300],
        ["source", 300, 1000],
      ]);
      expect(edge.outputFrames).toBe(1000);
    }
  });

  it("places inserts at the very start and end of the recording", () => {
    const first = ok({ inserts: [{ at: 0, duration: 1 }] });
    expect(first.segments.map((s) => [s.kind, s.outputStartFrame, s.outputEndFrame])).toEqual([
      ["silence", 0, 100],
      ["source", 100, 1100],
    ]);

    const last = ok({ inserts: [{ at: 10, duration: 1 }] });
    expect(last.segments.map((s) => [s.kind, s.outputStartFrame, s.outputEndFrame])).toEqual([
      ["source", 0, 1000],
      ["silence", 1000, 1100],
    ]);
  });

  it("skips inserts with no positive duration", () => {
    expect(ok({ inserts: [{ at: 4, duration: 0 }] }).outputFrames).toBe(1000);
    expect(ok({ inserts: [{ at: 4, duration: -1 }] }).outputFrames).toBe(1000);
  });
});

describe("replacements", () => {
  it("substitutes the trimmed take for the original interval", () => {
    const result = ok({ replacements: [replacement()] });
    expect(result.segments.map((s) => [s.kind, s.outputStartFrame, s.outputEndFrame])).toEqual([
      ["source", 0, 200],
      ["take", 200, 350],
      ["source", 350, 1050],
    ]);
    const take = result.segments[1]!;
    expect(take.takeId).toBe("t1");
    expect(take.replacementId).toBe("r1");
    expect(take.sourceStartSeconds).toBe(1);
    expect(take.sourceEndSeconds).toBe(2.5);
    expect(take.gain).toBe(1);
    expect(take.fadeInSeconds).toBe(0);
    expect(take.fadeOutSeconds).toBe(0);
    // The take is 1.5s where the original was 1s, so everything after shifts by 0.5s.
    expect(result.segments[2]!.sourceStartSeconds).toBe(3);
    expect(result.outputFrames).toBe(1050);
    expect(result.outputDurationSeconds).toBe(10.5);
  });

  it("shifts what follows by the difference between take and original lengths", () => {
    const shorter = ok({ replacements: [replacement({ trim: { start: 0, end: 0.5 } })] });
    expect(shorter.segments.map((s) => [s.kind, s.outputStartFrame, s.outputEndFrame])).toEqual([
      ["source", 0, 200],
      ["take", 200, 250],
      ["source", 250, 950],
    ]);
    expect(shorter.outputFrames).toBe(950);

    const equal = ok({ replacements: [replacement({ trim: { start: 0, end: 1 } })] });
    expect(equal.outputFrames).toBe(1000);
    expect(equal.segments.map((s) => [s.kind, s.outputStartFrame, s.outputEndFrame])).toEqual([
      ["source", 0, 200],
      ["take", 200, 300],
      ["source", 300, 1000],
    ]);
  });

  it("turns gainDb into linear gain, defaulting to 1", () => {
    const take = (gainDb?: number) => ok({ replacements: [replacement({ gainDb })] }).segments[1]!;
    expect(take().gain).toBe(1);
    expect(take(0).gain).toBe(1);
    expect(take(6).gain).toBeCloseTo(10 ** (6 / 20), 12);
    expect(take(-6).gain).toBeCloseTo(10 ** (-6 / 20), 12);
  });

  it("clamps fades to half the segment and to zero", () => {
    // The default replacement's take is 1.5s, so a fade clamps at 0.75s.
    const take = (fades: Partial<RenderReplacement>) =>
      ok({ replacements: [replacement(fades)] }).segments[1]!;
    expect(take({ fadeInSeconds: 10 }).fadeInSeconds).toBe(0.75);
    expect(take({ fadeOutSeconds: 10 }).fadeOutSeconds).toBe(0.75);
    expect(take({ fadeInSeconds: 0.5 }).fadeInSeconds).toBe(0.5);
    expect(take({ fadeInSeconds: -1 }).fadeInSeconds).toBe(0);
    expect(take({}).fadeInSeconds).toBe(0);

    // A 0.2s take clamps at 0.1s.
    const short = ok({ replacements: [replacement({ trim: { start: 0, end: 0.2 }, fadeInSeconds: 5 })] });
    expect(short.segments[1]!.fadeInSeconds).toBe(0.1);
  });

  it("keeps an insert at a replacement's edges and drops one strictly inside", () => {
    const atStart = ok({ replacements: [replacement({ trim: { start: 0, end: 1 } })], inserts: [{ at: 2, duration: 0.5 }] });
    expect(atStart.segments.map((s) => [s.kind, s.outputStartFrame, s.outputEndFrame])).toEqual([
      ["source", 0, 200],
      ["silence", 200, 250],
      ["take", 250, 350],
      ["source", 350, 1050],
    ]);

    const atEnd = ok({ replacements: [replacement({ trim: { start: 0, end: 1 } })], inserts: [{ at: 3, duration: 0.5 }] });
    expect(atEnd.segments.map((s) => [s.kind, s.outputStartFrame, s.outputEndFrame])).toEqual([
      ["source", 0, 200],
      ["take", 200, 300],
      ["silence", 300, 350],
      ["source", 350, 1050],
    ]);

    const inside = ok({ replacements: [replacement()], inserts: [{ at: 2.5, duration: 0.5 }] });
    expect(inside.segments.map((s) => s.kind)).toEqual(["source", "take", "source"]);
    expect(inside.outputFrames).toBe(1050);
  });

  it("plans cuts, inserts and several replacements together", () => {
    const result = ok({
      durationSeconds: 20,
      cuts: [{ start: 5, end: 6 }],
      inserts: [{ at: 8, duration: 1 }],
      replacements: [
        replacement({ id: "r1", takeId: "t1", takeDurationSeconds: 10, original: { start: 10, end: 12 }, trim: { start: 0, end: 3 } }),
        replacement({ id: "r2", takeId: "t2", takeDurationSeconds: 10, original: { start: 15, end: 16 }, trim: { start: 2, end: 2.5 } }),
      ],
    });
    expect(result.segments.map((s) => [s.kind, s.sourceStartSeconds, s.sourceEndSeconds, s.outputStartFrame, s.outputEndFrame])).toEqual([
      ["source", 0, 5, 0, 500],
      ["source", 6, 8, 500, 700],
      ["silence", 8, 8, 700, 800],
      ["source", 8, 10, 800, 1000],
      ["take", 0, 3, 1000, 1300],
      ["source", 12, 15, 1300, 1600],
      ["take", 2, 2.5, 1600, 1650],
      ["source", 16, 20, 1650, 2050],
    ]);
    expect(result.segments[4]!.takeId).toBe("t1");
    expect(result.segments[4]!.replacementId).toBe("r1");
    expect(result.segments[6]!.takeId).toBe("t2");
    expect(result.segments[6]!.replacementId).toBe("r2");
    expect(result.outputFrames).toBe(2050);
    expect(result.outputDurationSeconds).toBe(20.5);
  });
});

describe("identity", () => {
  const withReplacement = () => ok({ replacements: [replacement()] });

  it("changes with any change to the fingerprinted inputs", () => {
    const identity = withReplacement().identity;
    const mutations: [string, Partial<ReplacementRenderInput>][] = [
      ["durationSeconds", { durationSeconds: 10.5 }],
      ["sampleRate", { sampleRate: 44100 }],
      ["format", { format: "mp3" }],
      ["source", { source: "raw" }],
      ["cuts", { cuts: [{ start: 1, end: 2 }] }],
      ["inserts", { inserts: [{ at: 1, duration: 0.5 }] }],
      ["replacement id", { replacements: [replacement({ id: "r2" })] }],
      ["takeId", { replacements: [replacement({ takeId: "t2" })] }],
      ["takeDurationSeconds", { replacements: [replacement({ takeDurationSeconds: 6 })] }],
      ["original.start", { replacements: [replacement({ original: { start: 2.5, end: 3 } })] }],
      ["original.end", { replacements: [replacement({ original: { start: 2, end: 3.5 } })] }],
      ["trim.start", { replacements: [replacement({ trim: { start: 0.5, end: 2.5 } })] }],
      ["trim.end", { replacements: [replacement({ trim: { start: 1, end: 2 } })] }],
      ["gainDb", { replacements: [replacement({ gainDb: 3 })] }],
      ["fadeInSeconds", { replacements: [replacement({ fadeInSeconds: 0.1 })] }],
      ["fadeOutSeconds", { replacements: [replacement({ fadeOutSeconds: 0.1 })] }],
    ];
    for (const [field, overrides] of mutations) {
      const mutated = ok(overrides);
      expect(mutated.identity, `identity should change with ${field}`).not.toBe(identity);
    }
  });

  it("does not include channels", () => {
    expect(ok({ channels: 2 }).identity).toBe(ok({ channels: 1 }).identity);
    expect(ok({ channels: 2 }).identity).toBe(ok().identity);
  });

  it("distinguishes a changed take while the geometry stays the same", () => {
    const original = withReplacement();
    const changed = ok({ replacements: [replacement({ takeId: "t2" })] });
    expect(changed.identity).not.toBe(original.identity);
    expect(changed.segments).toEqual(original.segments.map((s) => (s.kind === "take" ? { ...s, takeId: "t2" } : s)));
  });
});

describe("refusals", () => {
  const refusal = (overrides: Partial<ReplacementRenderInput>) => {
    const result = plan(overrides);
    if (result.ok) throw new Error("Expected a refusal, got a plan");
    return result;
  };

  it("refuses a non-positive duration or sample rate", () => {
    for (const durationSeconds of [0, -1, Number.NaN]) {
      expect(refusal({ durationSeconds }).reason).toBe("invalid-input");
    }
    for (const sampleRate of [0, -100, Number.NaN]) {
      expect(refusal({ sampleRate }).reason).toBe("invalid-input");
    }
  });

  it("refuses an unknown format or source", () => {
    expect(refusal({ format: "ogg" as never }).reason).toBe("invalid-input");
    expect(refusal({ source: "original" as never }).reason).toBe("invalid-input");
  });

  it("refuses a replacement without take media or with a bad trim as failed-media", () => {
    expect(refusal({ replacements: [replacement({ takeId: undefined })] }).reason).toBe("failed-media");
    expect(refusal({ replacements: [replacement({ takeId: "" })] }).reason).toBe("failed-media");
    expect(refusal({ replacements: [replacement({ takeDurationSeconds: undefined })] }).reason).toBe("failed-media");
    expect(refusal({ replacements: [replacement({ takeDurationSeconds: 0 })] }).reason).toBe("failed-media");
    expect(refusal({ replacements: [replacement({ trim: { start: 1, end: 6 } })] }).reason).toBe("failed-media");
    expect(refusal({ replacements: [replacement({ trim: { start: -1, end: 2 } })] }).reason).toBe("failed-media");
    expect(refusal({ replacements: [replacement({ trim: { start: 2, end: 2 } })] }).reason).toBe("failed-media");
  });

  it("refuses a replacement outside the recording", () => {
    expect(refusal({ replacements: [replacement({ original: { start: 9, end: 11 } })] }).reason).toBe("out-of-range");
    expect(refusal({ replacements: [replacement({ original: { start: -1, end: 1 } })] }).reason).toBe("out-of-range");
  });

  it("refuses malformed intervals", () => {
    expect(refusal({ replacements: [replacement({ original: { start: 2, end: 2 } })] }).reason).toBe("invalid-input");
    expect(refusal({ replacements: [replacement({ id: "" })] }).reason).toBe("invalid-input");
    expect(refusal({ cuts: [{ start: Number.NaN, end: 2 }] }).reason).toBe("invalid-input");
  });

  it("refuses overlapping replacements and replacements overlapping a cut", () => {
    const overlapping = refusal({
      replacements: [replacement(), replacement({ id: "r2", original: { start: 2.5, end: 4 } })],
    });
    expect(overlapping.reason).toBe("overlap");

    const vsCut = refusal({ cuts: [{ start: 2.5, end: 4 }], replacements: [replacement()] });
    expect(vsCut.reason).toBe("overlap");
  });

  it("allows replacements that touch each other or a cut", () => {
    const touching = ok({
      cuts: [{ start: 4, end: 5 }],
      replacements: [replacement(), replacement({ id: "r2", original: { start: 3, end: 4 } })],
    });
    expect(touching.segments.map((s) => s.kind)).toEqual(["source", "take", "take", "source"]);
  });

  it("never throws, whatever the input", () => {
    const garbage: unknown[] = [
      undefined,
      null,
      "nope",
      { ...base, cuts: "nope" },
      { ...base, inserts: 42 },
      { ...base, replacements: [null] },
      { ...base, replacements: [{}] },
      { ...base, cuts: [null] },
    ];
    for (const input of garbage) {
      let result: unknown;
      expect(() => {
        result = planReplacementRender(input as ReplacementRenderInput);
      }).not.toThrow();
      expect((result as { ok: boolean }).ok).toBe(false);
    }
  });
});

describe("sample accuracy", () => {
  it("rounds every boundary to the sample grid at 44100 Hz", () => {
    const rate = 44100;
    const result = ok({ durationSeconds: 1, sampleRate: rate, cuts: [{ start: 0.1 + 0.2, end: 0.5 }] });
    expect(result.segments.map((s) => [s.outputStartFrame, s.outputEndFrame])).toEqual([
      [0, 13230],
      [13230, 35280],
    ]);
    for (const segment of result.segments) {
      expect(segment.outputStartFrame).toBe(Math.round(segment.outputStartSeconds * rate));
      expect(segment.outputEndFrame).toBe(Math.round(segment.outputEndSeconds * rate));
      expect(segment.sourceStartSeconds * rate).toBeCloseTo(Math.round(segment.sourceStartSeconds * rate), 6);
    }
    expect(result.outputFrames).toBe(35280);
    expect(result.outputDurationSeconds).toBeCloseTo(35280 / rate, 12);
  });

  it("keeps segments contiguous from frame 0 to outputFrames", () => {
    const result = ok({
      durationSeconds: 20,
      cuts: [{ start: 5, end: 6 }],
      inserts: [{ at: 8, duration: 1 }],
      replacements: [
        replacement({ id: "r1", takeDurationSeconds: 10, original: { start: 10, end: 12 }, trim: { start: 0, end: 3 } }),
        replacement({ id: "r2", takeDurationSeconds: 10, original: { start: 15, end: 16 }, trim: { start: 2, end: 2.5 } }),
      ],
    });
    expect(result.segments[0]!.outputStartFrame).toBe(0);
    for (let i = 1; i < result.segments.length; i++) {
      expect(result.segments[i]!.outputStartFrame).toBe(result.segments[i - 1]!.outputEndFrame);
      expect(result.segments[i]!.outputStartSeconds).toBeCloseTo(result.segments[i - 1]!.outputEndSeconds, 12);
    }
    expect(result.segments[result.segments.length - 1]!.outputEndFrame).toBe(result.outputFrames);
    expect(result.outputDurationSeconds).toBe(result.outputFrames / RATE);
    for (const segment of result.segments) {
      expect(segment.outputEndFrame - segment.outputStartFrame).toBeGreaterThan(0);
    }
  });
});
