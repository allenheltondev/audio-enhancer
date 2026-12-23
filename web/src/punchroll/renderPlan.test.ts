import { describe, expect, it } from "vitest";
import { planReplacementRender, type RenderPlanInput } from "./renderPlan";

const base: RenderPlanInput = { durationSeconds: 10, sampleRate: 1000, format: "wav", source: "raw" };
const rep = (over = {}) => ({
  id: "r1", takeId: "t1", takeDurationSeconds: 5, original: { start: 2, end: 4 }, trim: { start: 1, end: 4 }, ...over,
});
const ok = (input: RenderPlanInput) => {
  const p = planReplacementRender(input);
  if (!p.ok) throw new Error(p.message);
  return p;
};

describe("planReplacementRender", () => {
  it("plans an old project as plain source", () => {
    const p = ok(base);
    expect(p.segments).toHaveLength(1);
    expect(p.segments[0]).toMatchObject({ kind: "source", outputStartFrame: 0, outputEndFrame: 10000 });
    expect(p.outputFrames).toBe(10000);
  });

  it("substitutes the trimmed take and shifts what follows", () => {
    const p = ok({ ...base, replacements: [rep({ gainDb: -6.0206, fadeInSeconds: 5 })] });
    expect(p.segments.map((s) => s.kind)).toEqual(["source", "take", "source"]);
    expect(p.segments[1]).toMatchObject({ takeId: "t1", replacementId: "r1", outputStartFrame: 2000, outputEndFrame: 5000, fadeInSeconds: 1.5 });
    expect(p.segments[1]!.gain).toBeCloseTo(0.5, 3);
    expect(p.segments[2]).toMatchObject({ sourceStartSeconds: 4, outputStartFrame: 5000, outputEndFrame: 11000 });
    expect(p.outputDurationSeconds).toBe(11);
  });

  it("applies cuts and inserts, dropping inserts inside removed audio", () => {
    const p = ok({ ...base, cuts: [{ start: 1, end: 3 }], inserts: [{ at: 2, duration: 1 }, { at: 5, duration: 0.5 }] });
    expect(p.segments.map((s) => s.kind)).toEqual(["source", "source", "silence", "source"]);
    expect(p.outputDurationSeconds).toBeCloseTo(8.5);
    for (let i = 1; i < p.segments.length; i++) expect(p.segments[i]!.outputStartFrame).toBe(p.segments[i - 1]!.outputEndFrame);
  });

  it("is format independent in length, with codec-aware tolerance", () => {
    const wav = ok({ ...base, sampleRate: 48000 });
    const mp3 = ok({ ...base, sampleRate: 48000, format: "mp3" });
    expect(wav.outputFrames).toBe(mp3.outputFrames);
    expect(wav.durationToleranceSeconds).toBe(1 / 48000);
    expect(mp3.durationToleranceSeconds).toBe(0.05);
  });

  it("changes identity with any input", () => {
    const ids = new Set([
      ok(base).identity, ok({ ...base, format: "mp3" }).identity, ok({ ...base, source: "enhanced" }).identity,
      ok({ ...base, cuts: [{ start: 1, end: 2 }] }).identity, ok({ ...base, inserts: [{ at: 1, duration: 1 }] }).identity,
      ok({ ...base, replacements: [rep()] }).identity, ok({ ...base, replacements: [rep({ takeId: "t2" })] }).identity,
      ok({ ...base, replacements: [rep({ trim: { start: 0, end: 3 } })] }).identity,
      ok({ ...base, replacements: [rep({ gainDb: 1 })] }).identity, ok({ ...base, replacements: [rep({ fadeOutSeconds: 0.1 })] }).identity,
    ]);
    expect(ids.size).toBe(10);
    expect(ok({ ...base, replacements: [rep()] }).identity).toBe(ok({ ...base, replacements: [rep()] }).identity);
  });

  it("refuses failed media, overlaps and bad input without throwing", () => {
    const reason = (i: RenderPlanInput) => { const p = planReplacementRender(i); return p.ok ? "ok" : p.reason; };
    expect(reason({ ...base, replacements: [rep({ takeId: undefined })] })).toBe("failed-media");
    expect(reason({ ...base, replacements: [rep({ takeDurationSeconds: undefined })] })).toBe("failed-media");
    expect(reason({ ...base, replacements: [rep({ trim: { start: 3, end: 6 } })] })).toBe("failed-media");
    expect(reason({ ...base, replacements: [rep(), rep({ id: "r2", original: { start: 3, end: 5 } })] })).toBe("overlap");
    expect(reason({ ...base, cuts: [{ start: 3, end: 5 }], replacements: [rep()] })).toBe("overlap");
    expect(reason({ ...base, cuts: [{ start: 4, end: 5 }], replacements: [rep()] })).toBe("ok");
    expect(reason({ ...base, durationSeconds: 0 })).toBe("invalid-input");
    expect(reason({ ...base, sampleRate: -1 })).toBe("invalid-input");
    expect(reason({ ...base, replacements: [rep({ original: { start: 9, end: 11 } })] })).toBe("invalid-input");
    expect(reason(null as unknown as RenderPlanInput)).toBe("invalid-input");
  });
});
