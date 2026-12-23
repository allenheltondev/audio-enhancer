import { describe, expect, it } from "vitest";
import { detectPaceAndRepeats, type InspectionWord } from "./pace";

function make(texts: string[], startAt = 0, per = 0.4, gap = 0.1): InspectionWord[] {
  let t = startAt;
  return texts.map((text) => {
    const w = { text, start: t, end: t + per };
    t += per + gap;
    return w;
  });
}
const filler = (n: number, per = 0.4, startAt = 0, gap = 0.1) =>
  make(Array.from({ length: n }, (_, i) => `w${i}x${startAt}`), startAt, per, gap);

describe("detectPaceAndRepeats", () => {
  it("is unavailable for empty input", () => {
    const r = detectPaceAndRepeats([]);
    expect(r.status).toBe("unavailable");
    expect(r.unavailable.length).toBeGreaterThan(0);
  });

  it("flags a repeated phrase once with both spans, ignoring case and punctuation", () => {
    const ws = make(["So", "we", "start", "Here,", "we", "go", "again.", "then", "more", "we", "start", "here", "we", "go", "again"]);
    const r = detectPaceAndRepeats(ws);
    const reps = r.findings.filter((f) => f.category === "repeated-phrase");
    expect(reps).toHaveLength(1);
    expect(reps[0]!.spans).toHaveLength(2);
    expect(reps[0]!.evidence.phrase).toBe("we start here we go again");
  });

  it("does not flag 1-2 word repeats, deleted repeats, or far-apart repeats", () => {
    const two = detectPaceAndRepeats(make(["a", "b", "x", "y", "z", "q", "a", "b", "r", "s"]));
    expect(two.findings).toHaveLength(0);
    const base = make(["one", "two", "three", "mid", "mid2", "mid3", "one", "two", "three"]);
    const del = base.map((w, i) => (i >= 6 ? { ...w, deleted: true } : w));
    expect(detectPaceAndRepeats(del).findings).toHaveLength(0);
    const far = [...make(["one", "two", "three"]), ...make(["one", "two", "three"], 60)];
    expect(detectPaceAndRepeats(far).findings).toHaveLength(0);
  });

  it("flags sustained fast and slow pace against the baseline", () => {
    const ws = [
      ...filler(40, 0.4, 0),
      ...filler(20, 0.15, 100, 0.02),
      ...filler(20, 1.2, 200, 0.02),
      ...filler(40, 0.4, 300),
    ];
    const r = detectPaceAndRepeats(ws);
    const dirs = r.findings.filter((f) => f.category === "pace").map((f) => f.evidence.direction);
    expect(dirs).toEqual(["fast", "slow"]);
    expect(r.status).toBe("ok");
  });

  it("does not read long pauses as slow speech", () => {
    const ws: InspectionWord[] = [];
    let t = 0;
    for (let i = 0; i < 80; i++) {
      ws.push({ text: `p${i}`, start: t, end: t + 0.4 });
      t += 0.5 + (i >= 20 && i < 40 ? 8 : 0);
    }
    const r = detectPaceAndRepeats(ws);
    expect(r.findings.filter((f) => f.category === "pace")).toHaveLength(0);
  });

  it("marks missing or non-finite timestamps as unavailable", () => {
    const ws = filler(50);
    ws[5] = { text: "bad", start: null, end: null };
    ws[6] = { text: "nan", start: NaN, end: 1 };
    const r = detectPaceAndRepeats(ws);
    expect(r.status).toBe("partial");
    expect(r.unavailable.some((u) => u.check === "timestamps")).toBe(true);
    const none = detectPaceAndRepeats([{ text: "a", start: null, end: null }]);
    expect(none.status).toBe("unavailable");
  });

  it("marks short transcripts unavailable rather than clean", () => {
    const r = detectPaceAndRepeats(filler(4));
    expect(r.status).toBe("unavailable");
    expect(r.unavailable.map((u) => u.check).sort()).toEqual(["pace", "repeated-phrase"]);
    const mid = detectPaceAndRepeats(filler(15));
    expect(mid.status).toBe("partial");
    expect(mid.unavailable.map((u) => u.check)).toEqual(["pace"]);
  });
});
