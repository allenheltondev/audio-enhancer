import { describe, expect, it } from "vitest";
import {
  FINDING_CATEGORIES, type Finding, findingDurationSeconds, parseFinding, serializeFinding, validateFinding,
} from "./finding";

const finding: Finding = {
  id: "f1",
  category: "clipping",
  severity: "high",
  interval: { startSeconds: 1, endSeconds: 1.5 },
  timebase: { sampleRate: 48000, startSample: 48000, endSample: 72000 },
  evidence: { peak: 1, note: "flat tops", sustained: true },
};

describe("validateFinding", () => {
  it("accepts every category and severity", () => {
    expect(FINDING_CATEGORIES).toEqual(["clipping", "level-change", "silence", "noise", "abrupt-edit", "pace", "repeated-phrase"]);
    for (const category of FINDING_CATEGORIES) {
      for (const severity of ["low", "medium", "high"] as const) {
        expect(validateFinding({ ...finding, category, severity }).ok).toBe(true);
      }
    }
  });

  it("allows the interval and timebase to differ by up to one sample", () => {
    const off = (startSample: number, endSample: number) =>
      validateFinding({ ...finding, timebase: { sampleRate: 48000, startSample, endSample } }).ok;
    expect(off(48001, 71999)).toBe(true);
    expect(off(47999, 72001)).toBe(true);
    expect(off(48002, 72000)).toBe(false);
    expect(off(48000, 71998)).toBe(false);
  });

  it("returns a copy without unknown fields", () => {
    const result = validateFinding({ ...finding, extra: 1, interval: { ...finding.interval, extra: 2 } });
    expect(result).toEqual({ ok: true, finding });
    expect(result.ok && result.finding.evidence).not.toBe(finding.evidence);
  });

  const interval = (startSeconds: unknown, endSeconds: unknown) => ({ interval: { startSeconds, endSeconds } });
  const timebase = (sampleRate: unknown, startSample: unknown, endSample: unknown) => ({ timebase: { sampleRate, startSample, endSample } });

  it.each<[string, Record<string, unknown>]>([
    ["unknown category", { category: "hum" }],
    ["unknown severity", { severity: "critical" }],
    ["empty id", { id: "" }],
    ["missing id", { id: undefined }],
    ["missing interval", { interval: undefined }],
    ["NaN start", interval(NaN, 1.5)],
    ["infinite end", interval(1, Infinity)],
    ["negative start", interval(-0.5, 1.5)],
    ["end at start", interval(1, 1)],
    ["end before start", interval(1.5, 1)],
    ["missing timebase", { timebase: null }],
    ["zero sample rate", timebase(0, 48000, 72000)],
    ["negative sample rate", timebase(-48000, 48000, 72000)],
    ["fractional sample", timebase(48000, 48000.5, 72000)],
    ["negative sample", timebase(48000, -1, 72000)],
    ["empty sample range", timebase(48000, 48000, 48000)],
    ["disagreeing timebase", timebase(44100, 48000, 72000)],
    ["negative channel", { channel: -1 }],
    ["fractional channel", { channel: 0.5 }],
    ["null channel", { channel: null }],
    ["missing evidence", { evidence: undefined }],
    ["array evidence", { evidence: [1] }],
    ["NaN evidence", { evidence: { peak: NaN } }],
    ["infinite evidence", { evidence: { peak: -Infinity } }],
    ["nested evidence", { evidence: { peak: { value: 1 } } }],
    ["numeric source revision", { sourceRevision: 3 }],
    ["null edit revision", { editRevision: null }],
  ])("rejects %s", (_, change) => {
    const result = validateFinding({ ...finding, ...change });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.errors.length).toBeGreaterThan(0);
  });

  it("never throws", () => {
    const hostile = { get id(): string { throw new Error("no"); } };
    for (const input of [undefined, null, 3, "finding", [], {}, hostile]) {
      expect(validateFinding(input).ok).toBe(false);
    }
  });
});

describe("serialization", () => {
  it("round-trips every field", () => {
    const full: Finding = { ...finding, channel: 0, sourceRevision: "s1", editRevision: "" };
    for (const original of [finding, full]) {
      expect(parseFinding(serializeFinding(original))).toStrictEqual({ ok: true, finding: original });
    }
  });

  it("rejects malformed JSON and invalid findings", () => {
    for (const text of ["", "{", "null", "[]", "{}"]) expect(parseFinding(text).ok).toBe(false);
    // JSON has no NaN: it is written as null, which is rejected rather than read back as a number.
    expect(parseFinding(serializeFinding({ ...finding, evidence: { peak: NaN } })).ok).toBe(false);
  });
});

describe("findingDurationSeconds", () => {
  it("is the length of the interval", () => {
    expect(findingDurationSeconds(finding)).toBe(0.5);
  });
});
