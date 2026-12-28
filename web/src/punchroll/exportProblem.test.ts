// What the export panel says about replaced passages before and after an export: whether it can start, and whether the
// last one still has the edits as they are.
import { describe, expect, it } from "vitest";
import type { Replacement, Take } from "../api/types";
import { editsDigest } from "../transcript/cuts";
import { exportProblem, type ExportCheck } from "./exportProblem";

const replacement: Replacement = { id: "r1", takeId: "good", original: { start: 65, end: 68 }, trim: { start: 0.5, end: 4 } };
const takes: Take[] = [{ takeId: "good", duration: 5, enhanced: true }, { takeId: "short", duration: 2, enhanced: true }, { takeId: "new", enhanced: false }];
const check: ExportCheck = { cuts: [], inserts: [], duration: 90, format: "mp3", source: "enhanced" };
const problem = (changes: Partial<Replacement> = {}, options: Partial<ExportCheck> = {}) =>
  exportProblem({ replacements: [{ ...replacement, ...changes }], takes }, { ...check, ...options });

describe("exportProblem", () => {
  it("finds none in a recording without replacements, or before its length is known", () => {
    expect(exportProblem({}, { ...check, cuts: [{ start: 1, end: 2 }] })).toBeUndefined();
    expect(exportProblem({ replacements: [], takes: [] }, check)).toBeUndefined();
    expect(problem({ takeId: undefined }, { duration: 0 })).toBeUndefined();
  });
  it("finds none in a replacement the worker can render", () => {
    expect(problem()).toBeUndefined();
    expect(problem({}, { source: "raw", format: "wav", cuts: [{ start: 60, end: 65 }, { start: 68, end: 70 }], inserts: [{ at: 65, duration: 1 }] })).toBeUndefined();
    expect(problem({ original: { start: 88, end: 90.02 } }), "to the end of a version that is a little longer").toBeUndefined();
    expect(problem({ takeId: "new" }, { source: "raw" }), "a take whose length only the worker finds out").toBeUndefined();
  });
  it("says what stands in the way, and where", () => {
    expect(problem({ takeId: undefined })).toBe("No take is selected for the replaced passage at 1:05.");
    expect(problem({ takeId: "deleted" })).toBe("The take for the replaced passage at 1:05 has no enhanced audio that can be used.");
    expect(problem({ takeId: "deleted" }, { source: "raw" })).toBe("The take for the replaced passage at 1:05 has no audio that can be used.");
    expect(problem({ takeId: "short" })).toBe("The take for the replaced passage at 1:05 does not have the part of it that was chosen.");
    expect(problem({}, { cuts: [{ start: 66, end: 67 }] })).toBe("A cut or another replacement overlaps the replaced passage at 1:05.");
  });
  it("depends on the audio chosen: a take that is not enhanced yet can still go out with the original", () => {
    expect(problem({ takeId: "new" }, { source: "enhanced" })).toBe("The take for the replaced passage at 1:05 has no enhanced audio that can be used.");
    expect(problem({ takeId: "new" }, { source: "raw" })).toBeUndefined();
  });
});

describe("whether an export is out of date", () => {
  const cuts = [{ start: 1, end: 2 }];
  const exported = editsDigest(cuts, [], [replacement]);
  it("follows the selected take, its passage, trim, level and fades", () => {
    expect(editsDigest(cuts, [], [{ ...replacement }])).toBe(exported);
    for (const change of [{ takeId: "short" }, { original: { start: 65, end: 67 } }, { trim: { start: 1, end: 4 } }, { gainDb: 2 }, { fadeInSeconds: 0.1 }, { fadeOutSeconds: 0.1 }]) {
      expect(editsDigest(cuts, [], [{ ...replacement, ...change }]), JSON.stringify(change)).not.toBe(exported);
    }
    expect(editsDigest(cuts, [], [])).not.toBe(exported);
  });
  it("leaves exports of recordings without replacements as they were", () => {
    expect(editsDigest(cuts, [], undefined)).toBe(editsDigest(cuts, []));
    expect(editsDigest(cuts, [], [])).toBe(editsDigest(cuts, []));
  });
});
