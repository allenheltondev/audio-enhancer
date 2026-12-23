import { describe, expect, it } from "vitest";
import { detectPaceAndRepeats, type InspectionWord } from "./pace";

const talk = (texts: string[], start: number, per: number, gap = 0.1): InspectionWord[] =>
  texts.map((text, i) => ({ text, start: start + i * (per + gap), end: start + i * (per + gap) + per }));
const filler = (n: number, tag = "w") => Array.from({ length: n }, (_, i) => `${tag}${i}`);

describe("detectPaceAndRepeats", () => {
  it("is unavailable for empty input", () => {
    const r = detectPaceAndRepeats([]);
    expect(r.status).toBe("unavailable");
    expect(r.unavailable.length).toBe(2);
  });

  it("marks short transcripts unavailable", () => {
    const r = detectPaceAndRepeats(talk(["a", "b", "c"], 0, 0.3));
    expect(r.status).toBe("unavailable");
    expect(r.findings).toEqual([]);
  });

  it("flags a repeated phrase once with both spans, ignoring case and punctuation", () => {
    const t = ["so", "we", "Go", "to", "the", "store,", "then", ...filler(5), "go", "to", "the", "STORE", "again"];
    const r = detectPaceAndRepeats(talk(t, 0, 0.3));
    const f = r.findings.filter((x) => x.category === "repeated-phrase");
    expect(f).toHaveLength(1);
    expect(f[0]!.spans).toHaveLength(2);
    expect(f[0]!.evidence.phrase).toBe("go to the store");
    expect(r.unavailable.map((u) => u.check)).toContain("pace");
    expect(r.status).toBe("partial");
  });

  it("ignores 1-2 word repetition, deleted words and far-apart repeats", () => {
    const two = talk(["very", "good", ...filler(4), "very", "good"], 0, 0.3);
    expect(detectPaceAndRepeats(two).findings).toEqual([]);
    const deleted = talk(["go", "to", "the", ...filler(4), "go", "to", "the"], 0, 0.3).map((w, i) =>
      i >= 7 ? { ...w, deleted: true } : w,
    );
    expect(detectPaceAndRepeats(deleted).findings).toEqual([]);
    const far = [...talk(["go", "to", "the"], 0, 0.3), ...talk(["go", "to", "the"], 100, 0.3)];
    expect(detectPaceAndRepeats(far).findings).toEqual([]);
  });

  it("flags fast and slow segments but not long pauses", () => {
    const normal = (n: number, s: number) => talk(filler(n, "n"), s, 0.3);
    const fast = talk(filler(20, "f"), 30, 0.1, 0.02);
    const base = [...normal(30, 0), ...fast, ...normal(40, 40)];
    const r = detectPaceAndRepeats(base);
    const p = r.findings.filter((x) => x.category === "pace");
    expect(p).toHaveLength(1);
    expect(p[0]!.evidence.direction).toBe("fast");

    const slow = talk(filler(20, "s"), 30, 1.2, 0.1);
    const r2 = detectPaceAndRepeats([...normal(30, 0), ...slow, ...normal(40, 70)]);
    expect(r2.findings.filter((x) => x.category === "pace")[0]!.evidence.direction).toBe("slow");

    const paused = normal(60, 0).map((w, i) => (i >= 30 ? { ...w, start: w.start! + 20, end: w.end! + 20 } : w));
    expect(detectPaceAndRepeats(paused).findings).toEqual([]);
  });

  it("marks missing or non-finite timestamps explicitly", () => {
    const w = talk(filler(40), 0, 0.3);
    w[5] = { text: "x", start: null, end: null };
    w[6] = { text: "y", start: NaN, end: 1 };
    const r = detectPaceAndRepeats(w);
    expect(r.status).not.toBe("ok");
    expect(r.unavailable.length).toBeGreaterThan(0);
    expect(detectPaceAndRepeats(w.map((x) => ({ ...x, start: null, end: null }))).status).toBe("unavailable");
  });

  it("is ok for a clean transcript", () => {
    const r = detectPaceAndRepeats(talk(filler(40), 0, 0.3));
    expect(r).toEqual({ status: "ok", findings: [], unavailable: [] });
  });
});
