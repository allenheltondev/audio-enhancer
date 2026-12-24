import { describe, expect, it } from "vitest";
import {
  FINDING_CATEGORIES, findingDurationSeconds, parseFinding, serializeFinding, validateFinding, type Finding,
} from "./finding";

const finding: Finding = {
  id: "f1",
  category: "clipping",
  severity: "high",
  interval: { startSeconds: 1.5, endSeconds: 2 },
  timebase: { sampleRate: 44100, startSample: 66150, endSample: 88200 },
  evidence: { peak: 1, note: "flat", sustained: true },
};
const full: Finding = { ...finding, channel: 0, sourceRevision: "s1", editRevision: "e1" };

describe("validateFinding", () => {
  it("accepts every category and severity", () => {
    expect(FINDING_CATEGORIES).toEqual(expect.arrayContaining(
      ["clipping", "level-change", "silence", "noise", "abrupt-edit", "pace", "repeated-phrase"],
    ));
    for (const category of FINDING_CATEGORIES) {
      for (const severity of ["low", "medium", "high"]) {
        expect(validateFinding({ ...finding, category, severity }).ok).toBe(true);
      }
    }
  });

  it("returns only a finding's fields", () => {
    expect(validateFinding({ ...full, extra: 1 })).toEqual({ ok: true, finding: full });
  });

  it("allows the times and samples to differ by one sample", () => {
    expect(validateFinding({ ...finding, timebase: { sampleRate: 44100, startSample: 66151, endSample: 88199 } }).ok).toBe(true);
  });

  const interval = (startSeconds: unknown, endSeconds: unknown) => ({ interval: { startSeconds, endSeconds } });
  const timebase = (change: Record<string, unknown>) => ({ timebase: { ...finding.timebase, ...change } });
  it.each<[string, Record<string, unknown>]>([
    ["an unknown category", { category: "hum" }],
    ["an unknown severity", { severity: "critical" }],
    ["an empty id", { id: "" }],
    ["a missing id", { id: undefined }],
    ["no interval", { interval: undefined }],
    ["a negative start", interval(-1, 2)],
    ["a non-finite start", interval(NaN, 2)],
    ["a non-finite end", interval(1.5, Infinity)],
    ["an empty interval", interval(2, 2)],
    ["a backwards interval", interval(2, 1.5)],
    ["no timebase", { timebase: null }],
    ["a zero sample rate", timebase({ sampleRate: 0 })],
    ["a negative sample rate", timebase({ sampleRate: -44100 })],
    ["a fractional sample", timebase({ startSample: 66150.5 })],
    ["a negative sample", timebase({ startSample: -1 })],
    ["an empty sample range", timebase({ endSample: 66150 })],
    ["a start that disagrees", timebase({ startSample: 66152 })],
    ["an end that disagrees", timebase({ endSample: 88198 })],
    ["a negative channel", { channel: -1 }],
    ["a fractional channel", { channel: 0.5 }],
    ["evidence that is not an object", { evidence: [1] }],
    ["no evidence", { evidence: undefined }],
    ["non-finite evidence", { evidence: { peak: NaN } }],
    ["nested evidence", { evidence: { peak: { value: 1 } } }],
    ["a numeric source revision", { sourceRevision: 1 }],
    ["a null edit revision", { editRevision: null }],
  ])("rejects %s", (_, change) => {
    const result = validateFinding({ ...finding, ...change });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.length).toBeGreaterThan(0);
  });

  it("rejects anything that is not an object without throwing", () => {
    for (const input of [undefined, null, 1, "finding", true, [], Symbol("x")]) expect(validateFinding(input).ok).toBe(false);
    expect(validateFinding({ ...finding, category: Symbol("x"), id: Object.create(null) }).ok).toBe(false);
  });
});

describe("serialization", () => {
  it("round-trips all fields, with and without the optional ones", () => {
    for (const f of [finding, full]) expect(parseFinding(serializeFinding(f))).toEqual({ ok: true, finding: f });
  });

  it("rejects malformed JSON and JSON that is not a finding", () => {
    for (const text of ["", "{", "not json", "null", "[]", "{}"]) expect(parseFinding(text).ok).toBe(false);
  });

  it("does not let a non-finite number through a round trip", () => {
    expect(parseFinding(serializeFinding({ ...finding, evidence: { peak: NaN } })).ok).toBe(false);
  });
});

describe("findingDurationSeconds", () => {
  it("is the interval's length", () => {
    expect(findingDurationSeconds(finding)).toBe(0.5);
  });
});
