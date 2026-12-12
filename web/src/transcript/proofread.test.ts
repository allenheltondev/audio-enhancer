// Edits made before proofreading finishes must survive the switch to the corrected words, whose
// indices change where words were merged.
import { describe, expect, it } from "vitest";
import type { Word } from "../api/types";
import { mockProofread, withTranscribeMistakes } from "../mock/mockProofread";
import sampleTranscript from "../mock/sample-transcript.json";
import { cutsFromDeleted, deletedFromCuts, editsFromState, remapDeleted, remapState, type EditState } from "./cuts";
import { remapHistory, type History } from "./useEdits";

const w = (text: string, start: number, end: number, original?: string): Word => ({ text, start, end, ...(original ? { original } : {}) });
// Transcribe: 0 we 1 love 2 air 3 table 4 a 5 lot 6 really
const raw = [w("we", 0, 0.4), w("love", 0.5, 0.9), w("air", 1.0, 1.3), w("table", 1.35, 1.8), w("a", 2.0, 2.1), w("lot", 2.2, 2.5), w("really", 3.0, 3.5)];
// Proofread: 0 we 1 love 2 Airtable 3 a 4 lot 5 really
const fixed = [raw[0]!, raw[1]!, w("Airtable", 1.0, 1.8, "air table"), raw[4]!, raw[5]!, raw[6]!];
const set = (...i: number[]) => new Set(i);

describe("remapDeleted", () => {
  it("moves deletions after a merge to their new indices", () => {
    expect([...remapDeleted(raw, fixed, set(5, 6))]).toEqual([4, 5]); // "lot really"
    expect([...remapDeleted(raw, fixed, set(0))]).toEqual([0]);
  });
  it("deletes a merged word when all of its parts were deleted, and keeps it when only some were", () => {
    expect([...remapDeleted(raw, fixed, set(2, 3))]).toEqual([2]);
    expect([...remapDeleted(raw, fixed, set(1, 2, 3, 4))]).toEqual([1, 2, 3]);
    expect([...remapDeleted(raw, fixed, set(2))]).toEqual([]);
  });
  it("leaves the cut list unchanged when whole words are deleted", () => {
    const deleted = set(1, 2, 3, 6);
    expect(cutsFromDeleted(fixed, remapDeleted(raw, fixed, deleted))).toEqual(cutsFromDeleted(raw, deleted));
  });
  it("goes back the other way (revert all) and is the identity when only text changed", () => {
    expect([...remapDeleted(fixed, raw, set(2, 4))]).toEqual([2, 3, 5]);
    const retexted = raw.map((x, i) => (i === 4 ? { ...x, text: "uh", original: "a" } : x));
    expect([...remapDeleted(raw, retexted, set(1, 4))]).toEqual([1, 4]);
  });
});

const state = (deleted: Set<number>, pauses: [number, number][] = [], inserts: [number, number][] = []): EditState =>
  ({ deleted, pauses: new Map(pauses), inserts: new Map(inserts), manual: [] });

describe("remapHistory", () => {
  it("carries the present and every undo and redo state over to the new words", () => {
    const history: History = { words: raw, past: [state(set()), state(set(6))], present: state(set(6, 2, 3)), future: [state(set(6, 2, 3, 0))] };
    const next = remapHistory(history, fixed);
    expect(next.words).toBe(fixed);
    expect(next.past.map((s) => [...s.deleted])).toEqual([[], [5]]);
    expect([...next.present.deleted].sort()).toEqual([2, 5]);
    expect(next.future.map((s) => [...s.deleted].sort())).toEqual([[0, 2, 5]]);
    // Undo after the switch lands on the right words: "really" only.
    expect(cutsFromDeleted(fixed, next.past[1]!.deleted)).toEqual([{ start: 3.0, end: 3.5 }]);
  });
  it("moves shortened and added pauses to the new indices with the same times", () => {
    // The pause after "lot" (2.5 -> 3.0) kept at 0.2 s; silence added before "a" (raw 4, fixed 3).
    const before = state(set(), [[5, 0.2]], [[4, 0.8]]);
    const after = remapState(raw, fixed, before);
    expect([...after.pauses]).toEqual([[4, 0.2]]);
    expect([...after.inserts]).toEqual([[3, 0.8]]);
    expect(editsFromState(fixed, after)).toEqual(editsFromState(raw, before));
  });
});

describe("mock proofreading", () => {
  const sample = sampleTranscript.words as Word[];
  const transcribed = withTranscribeMistakes(sample);
  const proofread = mockProofread(transcribed, { withScript: true });
  it("seeds mistakes, including words split in two", () => {
    expect(transcribed.length).toBe(sample.length + 2);
    expect(transcribed.map((x) => x.text).join(" ")).toContain("quite room, a study distance from the micro phone,");
    expect(transcribed.map((x) => x.text).join(" ")).toContain("The trek is not, the trek is not expensive gere.");
  });
  it("with the linked post's text, corrects them back to the sample with originals and the merged words' spans", () => {
    expect(proofread.map((x) => x.text)).toEqual(sample.map((x) => x.text));
    expect(proofread.map((x) => [x.start, x.end])).toEqual(sample.map((x) => [x.start, x.end]));
    expect(proofread.filter((x) => x.original).map((x) => x.original)).toEqual(["trek", "trek", "gere.", "quite", "study", "micro phone,", "soft ware."]);
    const micro = transcribed.findIndex((x) => x.text === "micro");
    const deleted = deletedFromCuts(transcribed, [{ start: transcribed[micro]!.start, end: transcribed[micro + 2]!.start }]);
    expect([...remapDeleted(transcribed, proofread, deleted)].map((i) => proofread[i]!.text)).toEqual(["microphone,"]);
  });
  it("without it, leaves the mistakes only the post can settle", () => {
    const alone = mockProofread(transcribed);
    expect(alone.filter((x) => x.original).map((x) => x.original)).toEqual(["gere.", "quite", "study", "micro phone,"]);
    expect(alone.map((x) => x.text).join(" ")).toContain("The trek is not, the trek is not expensive gear.");
    expect(alone.map((x) => x.text).join(" ")).toContain("help from soft ware.");
  });
});
