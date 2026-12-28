import { describe, expect, it } from "vitest";
import { planReplacementRender, type ReplacementRenderInput } from "./renderPlan";

const base: ReplacementRenderInput = { durationSeconds: 10, sampleRate: 48000, format: "wav", source: "raw" };
const rep = (over = {}) => ({ id: "r1", takeId: "t1", takeDurationSeconds: 5, original: { start: 2, end: 4 }, trim: { start: 1, end: 4 }, ...over });
const ok = (input: ReplacementRenderInput) => {
  const plan = planReplacementRender(input);
  if (!plan.ok) throw new Error(plan.message);
  return plan;
};

describe("planReplacementRender", () => {
  it("plans old projects as plain source", () => {
    const plan = ok(base);
    expect(plan.segments).toHaveLength(1);
    expect(plan.segments[0]).toMatchObject({ kind: "source", outputStartFrame: 0, outputEndFrame: 480000, gain: 1 });
    expect(plan.outputFrames).toBe(480000);
  });

  it("swaps in the take and shifts what follows", () => {
    const plan = ok({ ...base, replacements: [rep({ gainDb: -6.0206, fadeInSeconds: 5 })] });
    expect(plan.segments.map((s) => s.kind)).toEqual(["source", "take", "source"]);
    const take = plan.segments[1]!;
    expect(take).toMatchObject({ takeId: "t1", replacementId: "r1", sourceStartSeconds: 1, sourceEndSeconds: 4, outputStartSeconds: 2, outputEndSeconds: 5 });
    expect(take.gain).toBeCloseTo(0.5, 3);
    expect(take.fadeInSeconds).toBe(1.5);
    expect(plan.outputDurationSeconds).toBe(11);
    plan.segments.forEach((s, i) => i && expect(s.outputStartFrame).toBe(plan.segments[i - 1]!.outputEndFrame));
  });

  it("applies cuts and inserts, dropping inserts inside removed audio", () => {
    const plan = ok({ ...base, cuts: [{ start: 6, end: 8 }], inserts: [{ at: 1, duration: 0.5 }, { at: 7, duration: 1 }] });
    expect(plan.segments.map((s) => s.kind)).toEqual(["source", "silence", "source", "source"]);
    expect(plan.outputDurationSeconds).toBe(8.5);
  });

  it("keeps an insert at a replacement's edge", () => {
    const plan = ok({ ...base, inserts: [{ at: 2, duration: 1 }, { at: 3, duration: 1 }], replacements: [rep()] });
    expect(plan.segments.map((s) => s.kind)).toEqual(["source", "silence", "take", "source"]);
  });

  it("sets tolerance by format", () => {
    expect(ok(base).durationToleranceSeconds).toBe(1 / 48000);
    const mp3 = ok({ ...base, format: "mp3" });
    expect(mp3.durationToleranceSeconds).toBe(0.05);
    expect(mp3.outputDurationSeconds).toBe(ok(base).outputDurationSeconds);
  });

  it("changes identity with any input", () => {
    const id = (i: ReplacementRenderInput) => ok(i).identity;
    const start = { ...base, replacements: [rep()] };
    const variants = [
      { ...start, format: "mp3" as const },
      { ...start, source: "enhanced" as const },
      { ...start, cuts: [{ start: 8, end: 9 }] },
      { ...start, inserts: [{ at: 8, duration: 1 }] },
      { ...start, replacements: [rep({ takeId: "t2" })] },
      { ...start, replacements: [rep({ trim: { start: 1, end: 3.5 } })] },
      { ...start, replacements: [rep({ gainDb: 1 })] },
      { ...start, replacements: [rep({ fadeOutSeconds: 0.1 })] },
      { ...start, replacements: [rep({ original: { start: 2, end: 5 } })] },
      base,
    ];
    const ids = new Set([id(start), ...variants.map(id)]);
    expect(ids.size).toBe(variants.length + 1);
    expect(id(start)).toBe(id({ ...start }));
  });

  it("refuses failed media", () => {
    for (const r of [rep({ takeId: undefined }), rep({ takeDurationSeconds: undefined }), rep({ trim: { start: 3, end: 6 } })]) {
      expect(planReplacementRender({ ...base, replacements: [r] })).toMatchObject({ ok: false, reason: "failed-media" });
    }
  });

  it("refuses overlaps", () => {
    expect(planReplacementRender({ ...base, replacements: [rep(), rep({ id: "r2", original: { start: 3, end: 5 } })] })).toMatchObject({ ok: false, reason: "overlap" });
    expect(planReplacementRender({ ...base, cuts: [{ start: 3, end: 5 }], replacements: [rep()] })).toMatchObject({ ok: false, reason: "overlap" });
    expect(planReplacementRender({ ...base, cuts: [{ start: 4, end: 5 }], replacements: [rep()] }).ok).toBe(true);
  });

  it("refuses bad input without throwing", () => {
    expect(planReplacementRender({ ...base, durationSeconds: 0 }).ok).toBe(false);
    expect(planReplacementRender({ ...base, sampleRate: -1 }).ok).toBe(false);
    expect(planReplacementRender({ ...base, replacements: [rep({ original: { start: 9, end: 11 } })] }).ok).toBe(false);
    expect(planReplacementRender(undefined as never).ok).toBe(false);
  });
});
