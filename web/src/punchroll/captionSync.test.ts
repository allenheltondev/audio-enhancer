import { describe, expect, it } from "vitest";
import { syncReplacementCaptions, type CaptionReplacement, type CaptionWord } from "./captionSync";

const words: CaptionWord[] = [
  { text: "a", start: 0, end: 1 },
  { text: "b", start: 1, end: 2 },
  { text: "c", start: 2, end: 3 },
  { text: "d", start: 3, end: 4 },
  { text: "e", start: 4, end: 5 },
  { text: "f", start: 5, end: 6 },
];
const rep = (o: Partial<CaptionReplacement> = {}): CaptionReplacement => ({
  id: "r1",
  original: { start: 1, end: 3 },
  trim: { start: 0.5, end: 3.5 },
  takeWords: [
    { text: "x", start: 0, end: 1 },
    { text: "y", start: 1, end: 2 },
    { text: "z", start: 2, end: 4 },
  ],
  status: "ready",
  ...o,
});
const brief = (r: { words: { text: string; start: number; end: number }[] }) =>
  r.words.map((w) => `${w.text}:${w.start}-${w.end}`);

describe("syncReplacementCaptions", () => {
  it("replaces words, clips to trim and shifts later words", () => {
    const input = JSON.stringify(words);
    const r = syncReplacementCaptions(words, [rep()]);
    expect(r.status).toBe("ready");
    expect(brief(r)).toEqual(["a:0-1", "x:1-1.5", "y:1.5-2.5", "z:2.5-4", "d:4-5", "e:5-6", "f:6-7"].map((s) => s).filter(Boolean));
    expect(r.words.find((w) => w.text === "y")?.replacementId).toBe("r1");
    expect(r.originalWords).toEqual(words);
    expect(JSON.stringify(words)).toBe(input);
  });

  it("keeps straddling words clipped outside the interval", () => {
    const r = syncReplacementCaptions(words, [rep({ original: { start: 1.5, end: 2.5 }, trim: { start: 0, end: 1 }, takeWords: [{ text: "n", start: 0, end: 1 }] })]);
    expect(brief(r)).toEqual(["a:0-1", "b:1-1.5", "n:1.5-2.5", "c:2.5-3", "d:3-4", "e:4-5", "f:5-6"]);
  });

  it("composes two different-length replacements", () => {
    const r = syncReplacementCaptions(words, [
      rep({ id: "r2", original: { start: 4, end: 5 }, trim: { start: 0, end: 3 }, takeWords: [{ text: "q", start: 0, end: 3 }] }),
      rep({ original: { start: 1, end: 2 }, trim: { start: 0, end: 0.5 }, takeWords: [{ text: "p", start: 0, end: 0.5 }] }),
    ]);
    expect(brief(r)).toEqual(["a:0-1", "p:1-1.5", "c:1.5-2.5", "d:2.5-3.5", "q:3.5-6.5", "f:6.5-7.5"]);
  });

  it("deletes the passage for an empty take", () => {
    const r = syncReplacementCaptions(words, [rep({ takeWords: [], trim: { start: 0, end: 0 } })]);
    expect(brief(r)).toEqual(["a:0-1", "d:1-2", "e:2-3", "f:3-4"]);
  });

  it("shifts words at or after an insert", () => {
    const r = syncReplacementCaptions(words, [], { inserts: [{ at: 3, duration: 2 }] });
    expect(brief(r).slice(2, 5)).toEqual(["c:2-3", "d:5-6", "e:6-7"]);
  });

  it.each([
    ["pending", "pending"],
    ["failed", "failed"],
  ] as const)("refuses %s transcription", (status, expected) => {
    const r = syncReplacementCaptions(words, [rep({ status })]);
    expect(r.status).toBe(expected);
    expect(r.captionsReady).toBe(false);
    expect(r.words.map((w) => w.text)).toEqual(words.map((w) => w.text));
    if (status === "failed") expect(r.problems[0]?.message).toMatch(/retry/i);
  });

  it("refuses a late response for an older revision", () => {
    const r = syncReplacementCaptions(words, [rep({ revision: 1 })], { currentRevision: 2 });
    expect(r.status).toBe("stale");
    expect(r.captionsReady).toBe(false);
    expect(brief(r)[0]).toBe("a:0-1");
  });

  it("refuses overlapping and invalid replacements", () => {
    const o = syncReplacementCaptions(words, [rep(), rep({ id: "r2", original: { start: 2, end: 4 } })]);
    expect(o.status).toBe("failed");
    expect(o.problems[0]?.kind).toBe("overlap");
    const i = syncReplacementCaptions(words, [rep({ original: { start: 3, end: 1 } })]);
    expect(i.problems[0]?.kind).toBe("invalid-interval");
  });
});
