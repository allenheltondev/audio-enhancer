import { describe, expect, it } from "vitest";
import { detectPaceAndRepeats, type InspectionWord } from "./pace";

/** Words spoken back to back at `wps` words per second from `t0`. */
function speak(text: string, t0: number, wps = 2.5): { text: string; start: number; end: number }[] {
  const step = 1 / wps;
  return text.split(" ").map((w, i) => ({ text: w, start: t0 + i * step, end: t0 + (i + 1) * step - 0.02 }));
}
const filler = (n: number, t0: number, wps = 2.5) =>
  speak(Array.from({ length: n }, (_, i) => `w${i}`).join(" "), t0, wps);

describe("empty and short input", () => {
  it("is unavailable when empty", () => {
    const r = detectPaceAndRepeats([]);
    expect(r.status).toBe("unavailable");
    expect(r.findings).toEqual([]);
    expect(r.unavailable.map((u) => u.check).sort()).toEqual(["pace", "repeated-phrase"]);
  });
  it("marks pace unavailable on a short transcript", () => {
    const r = detectPaceAndRepeats(speak("one two three four five six seven eight", 0));
    expect(r.unavailable.some((u) => u.check === "pace")).toBe(true);
    expect(r.status).toBe("partial");
  });
  it("is unavailable when too short for anything", () => {
    const r = detectPaceAndRepeats(speak("hello there", 0));
    expect(r.status).toBe("unavailable");
  });
});

describe("repeated phrases", () => {
  const base = [...speak("so today we will talk about it", 0), ...speak("Today, we will talk about it!", 6)];
  it("flags a normalized 3+ word repeat once with both spans", () => {
    const r = detectPaceAndRepeats(base);
    const f = r.findings.filter((x) => x.category === "repeated-phrase");
    expect(f).toHaveLength(1);
    expect(f[0]!.spans).toHaveLength(2);
    expect(f[0]!.spans[0]!.startSeconds).toBeLessThan(f[0]!.spans[1]!.startSeconds);
    expect(f[0]!.evidence.phrase).toBe("today we will talk about it");
  });
  it("ignores 1-2 word repeats", () => {
    const r = detectPaceAndRepeats([...speak("well you know", 0), ...speak("okay you know", 3), ...speak("fine then", 6)]);
    expect(r.findings).toEqual([]);
  });
  it("ignores deleted words", () => {
    const w = base.map((x, i) => (i >= 7 ? { ...x, deleted: true } : x));
    expect(detectPaceAndRepeats(w).findings).toEqual([]);
  });
  it("a deleted word does not hide a repeat across it", () => {
    const w = [...speak("we will talk", 0), { text: "um", start: 1.2, end: 1.4, deleted: true }, ...speak("we will talk", 5)];
    expect(detectPaceAndRepeats(w).findings).toHaveLength(1);
  });
  it("ignores far-apart repeats", () => {
    const w = [...speak("we will talk about it", 0), ...speak("we will talk about it", 60)];
    expect(detectPaceAndRepeats(w).findings).toEqual([]);
  });
  it("does not match across an untimed word", () => {
    const w = [...speak("we will talk about it", 0), ...speak("we will", 5), { text: "talk", start: null, end: null }, ...speak("about it", 7)];
    const r = detectPaceAndRepeats(w);
    expect(r.findings.filter((f) => f.category === "repeated-phrase")).toHaveLength(0);
    expect(r.status).toBe("partial");
  });
});

describe("pace", () => {
  it("is clean on steady speech", () => {
    const r = detectPaceAndRepeats(filler(60, 0));
    expect(r.status).toBe("ok");
    expect(r.findings).toEqual([]);
    expect(r.unavailable).toEqual([]);
  });
  it("flags a sustained fast section", () => {
    const a = filler(30, 0);
    const b = filler(30, a[29]!.end + 0.02, 5).map((w, i) => ({ ...w, text: `f${i}` }));
    const c = filler(30, b[29]!.end + 0.02).map((w, i) => ({ ...w, text: `g${i}` }));
    const r = detectPaceAndRepeats([...a, ...b, ...c]);
    const f = r.findings.filter((x) => x.category === "pace");
    expect(f).toHaveLength(1);
    expect(f[0]!.evidence.direction).toBe("fast");
    expect(f[0]!.evidence.wordsPerMinute!).toBeGreaterThan(f[0]!.evidence.baselineWordsPerMinute! * 1.5);
  });
  it("flags a sustained slow section", () => {
    const a = filler(30, 0);
    const b = filler(30, a[29]!.end + 0.02, 1).map((w, i) => ({ ...w, text: `f${i}` }));
    const c = filler(30, b[29]!.end + 0.02).map((w, i) => ({ ...w, text: `g${i}` }));
    const f = detectPaceAndRepeats([...a, ...b, ...c]).findings.filter((x) => x.category === "pace");
    expect(f).toHaveLength(1);
    expect(f[0]!.evidence.direction).toBe("slow");
  });
  it("does not read long pauses as slow speech", () => {
    const w: InspectionWord[] = [];
    let t = 0;
    for (let g = 0; g < 8; g++) {
      for (const x of filler(8, t)) w.push({ ...x, text: `g${g}${x.text}` });
      t = (w[w.length - 1]!.end as number) + 6;
    }
    expect(detectPaceAndRepeats(w).findings).toEqual([]);
  });
  it("reports missing and non-finite timestamps", () => {
    const w: InspectionWord[] = filler(40, 0);
    w[5] = { text: "x", start: null, end: null };
    w[6] = { text: "y", start: NaN, end: 3 };
    const r = detectPaceAndRepeats(w);
    expect(r.status).toBe("partial");
    expect(r.unavailable.length).toBeGreaterThan(0);
  });
  it("is unavailable when no word has timestamps", () => {
    const r = detectPaceAndRepeats(speak("a b c d e f g", 0).map((x) => ({ text: x.text, start: null, end: null })));
    expect(r.status).toBe("unavailable");
  });
});
