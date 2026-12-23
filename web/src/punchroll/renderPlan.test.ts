import { describe, expect, it } from "vitest";
import { planReplacementRender, type RenderPlanInput } from "./renderPlan";

const base: RenderPlanInput = { durationSeconds: 10, sampleRate: 1000, format: "wav", source: "raw" };
const rep = { id: "r1", takeId: "t1", takeDurationSeconds: 5, original: { start: 2, end: 4 }, trim: { start: 1, end: 4 } };
const ok = (i: RenderPlanInput) => {
  const p = planReplacementRender(i);
  if (!p.ok) throw new Error(p.message);
  return p;
};

describe("planReplacementRender", () => {
  it("plans an old project as plain source", () => {
    const p = ok(base);
    expect(p.segments).toHaveLength(1);
    expect(p.segments[0]).toMatchObject({ kind: "source", outputStartFrame: 0, outputEndFrame: 10000, gain: 1 });
    expect(p.outputFrames).toBe(10000);
  });

  it("substitutes the trimmed take and shifts what follows", () => {
    const p = ok({ ...base, replacements: [{ ...rep, gainDb: -6.0206, fadeInSeconds: 0.5, fadeOutSeconds: 9 }] });
    expect(p.segments.map((s) => s.kind)).toEqual(["source", "take", "source"]);
    const take = p.segments[1]!;
    expect(take).toMatchObject({ takeId: "t1", replacementId: "r1", sourceStartSeconds: 1, sourceEndSeconds: 4, outputStartFrame: 2000, outputEndFrame: 5000 });
    expect(take.gain).toBeCloseTo(0.5, 3);
    expect(take.fadeInSeconds).toBe(0.5);
    expect(take.fadeOutSeconds).toBe(1.5);
    expect(p.segments[2]).toMatchObject({ sourceStartSeconds: 4, outputStartFrame: 5000, outputEndFrame: 11000 });
    expect(p.outputDurationSeconds).toBe(11);
  });

  it("applies cuts and inserts, dropping inserts inside removed audio", () => {
    const p = ok({ ...base, cuts: [{ start: 1, end: 3 }], inserts: [{ at: 5, duration: 0.5 }, { at: 2, duration: 1 }, { at: 3, duration: 0.25 }] });
    expect(p.segments.map((s) => [s.kind, s.outputStartFrame, s.outputEndFrame])).toEqual([
      ["source", 0, 1000], ["silence", 1000, 1250], ["source", 1250, 3250], ["silence", 3250, 3750], ["source", 3750, 8750],
    ]);
  });

  it("keeps segments contiguous with rounding", () => {
    const p = ok({ ...base, sampleRate: 44100, cuts: [{ start: 4.1234567, end: 7.3333333 }], replacements: [{ ...rep, trim: { start: 0.01, end: 1.7777777 } }] });
    p.segments.forEach((s, i) => { if (i) expect(s.outputStartFrame).toBe(p.segments[i - 1]!.outputEndFrame); });
    expect(p.outputFrames).toBe(p.segments.at(-1)!.outputEndFrame);
  });

  it("sets tolerance by format with the same planned duration", () => {
    const wav = ok(base), mp3 = ok({ ...base, format: "mp3" });
    expect(wav.durationToleranceSeconds).toBe(1 / 1000);
    expect(mp3.durationToleranceSeconds).toBe(0.05);
    expect(mp3.outputDurationSeconds).toBe(wav.outputDurationSeconds);
  });

  it("changes identity when any input changes", () => {
    const withRep = (patch: object) => ok({ ...base, replacements: [{ ...rep, ...patch }] }).identity;
    const ids = [
      ok(base).identity, ok({ ...base, source: "enhanced" }).identity, ok({ ...base, format: "mp3" }).identity,
      ok({ ...base, sampleRate: 48000 }).identity, ok({ ...base, cuts: [{ start: 1, end: 2 }] }).identity,
      ok({ ...base, inserts: [{ at: 1, duration: 1 }] }).identity,
      withRep({}), withRep({ takeId: "t2" }), withRep({ trim: { start: 1, end: 3 } }), withRep({ gainDb: 1 }),
      withRep({ fadeInSeconds: 0.1 }), withRep({ fadeOutSeconds: 0.1 }), withRep({ original: { start: 2, end: 5 } }),
    ];
    expect(new Set(ids).size).toBe(ids.length);
    expect(withRep({})).toBe(withRep({}));
  });

  it("refuses failed media without throwing", () => {
    for (const patch of [{ takeDurationSeconds: undefined }, { takeId: undefined }, { trim: { start: 0, end: 6 } }, { trim: { start: -1, end: 2 } }]) {
      expect(planReplacementRender({ ...base, replacements: [{ ...rep, ...patch }] })).toMatchObject({ ok: false, reason: "failed-media" });
    }
  });

  it("refuses overlaps", () => {
    expect(planReplacementRender({ ...base, replacements: [rep, { ...rep, id: "r2", original: { start: 3, end: 5 } }] })).toMatchObject({ ok: false, reason: "overlap" });
    expect(planReplacementRender({ ...base, cuts: [{ start: 3, end: 6 }], replacements: [rep] })).toMatchObject({ ok: false, reason: "overlap" });
    expect(planReplacementRender({ ...base, cuts: [{ start: 4, end: 6 }], replacements: [rep] }).ok).toBe(true);
  });

  it("refuses invalid input", () => {
    expect(planReplacementRender({ ...base, durationSeconds: 0 }).ok).toBe(false);
    expect(planReplacementRender({ ...base, sampleRate: -1 }).ok).toBe(false);
    expect(planReplacementRender({ ...base, durationSeconds: NaN }).ok).toBe(false);
    expect(planReplacementRender({ ...base, replacements: [{ ...rep, original: { start: 9, end: 11 } }] }).ok).toBe(false);
  });
});
