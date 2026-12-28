import { describe, expect, it } from "vitest";
import type { Replacement } from "../api/types";
import { planExport, type ExportPlanInput } from "./exportPlan";

const retake: Replacement = { id: "r1", takeId: "k1", takeDurationSeconds: 3, takeEnhanced: true, original: { start: 2, end: 4 }, trim: { start: 0, end: 3 } };
const check = (input: Partial<ExportPlanInput> = {}) =>
  planExport({ duration: 10, format: "mp3", source: "raw", cuts: [], inserts: [], replacements: [retake], ...input });

describe("planExport", () => {
  it("says how long the file will be, whatever the format", () => {
    expect(check({ cuts: [{ start: 5, end: 6 }], inserts: [{ at: 8, duration: 0.5 }] })).toMatchObject({ ok: true, outputDurationSeconds: 10.5 });
    expect(check({ format: "wav" })).toMatchObject({ ok: true, outputDurationSeconds: 11 });
  });

  it("has nothing to say without takes, or before the recording's length is known", () => {
    expect(check({ replacements: [] })).toBeUndefined();
    expect(check({ duration: 0 })).toBeUndefined();
    expect(check({ duration: NaN })).toBeUndefined();
  });

  it("needs the take enhanced for the enhanced recording only", () => {
    const recorded = { ...retake, takeEnhanced: false };
    expect(check({ source: "enhanced" })).toMatchObject({ ok: true, source: "enhanced" });
    expect(check({ replacements: [recorded] })).toMatchObject({ ok: true });
    expect(check({ source: "enhanced", replacements: [recorded] })).toMatchObject({ ok: false, reason: "failed-media" });
    expect(check({ replacements: [{ ...retake, takeId: undefined, takeDurationSeconds: undefined }] })).toMatchObject({ ok: false, reason: "failed-media" });
  });

  it("follows the edits on screen: a cut into the part a take replaces is refused as it is made", () => {
    expect(check({ cuts: [{ start: 3, end: 5 }] })).toMatchObject({ ok: false, reason: "overlap" });
  });

  it("takes a range to the end as that, though the enhanced file ends a little before the original", () => {
    const toEnd = { ...retake, original: { start: 8, end: 10.03 }, trim: { start: 0, end: 3.02 } };
    expect(check({ replacements: [toEnd] })).toMatchObject({ ok: true, outputDurationSeconds: 11 });
    expect(check({ replacements: [{ ...toEnd, original: { start: 8, end: 10.5 } }] })).toMatchObject({ ok: false, reason: "outside-recording" });
  });
});
