import { describe, expect, it } from "vitest";
import {
  FINDING_CATEGORIES, findingDurationSeconds, parseFinding, serializeFinding, validateFinding, type Finding,
} from "./finding";

const finding: Finding = {
  id: "f1",
  category: "clipping",
  severity: "high",
  interval: { startSeconds: 1.5, endSeconds: 2 },
  timebase: { sampleRate: 48000, startSample: 72000, endSample: 96000 },
  channel: 0,
  evidence: { peak: 1, detector: "rail", sustained: true },
  sourceRevision: "source-1",
  editRevision: "edit-1",
};

describe("validateFinding", () => {
  it("accepts every category and severity, with or without the optional fields", () => {
    expect(FINDING_CATEGORIES).toEqual(["clipping", "level-change", "silence", "noise", "abrupt-edit", "pace", "repeated-phrase"]);
    for (const category of FINDING_CATEGORIES) {
      for (const severity of ["low", "medium", "high"] as const) {
        expect(validateFinding({ ...finding, category, severity }).ok).toBe(true);
      }
    }
    const { channel, sourceRevision, editRevision, ...required } = finding;
    expect(validateFinding(required)).toStrictEqual({ ok: true, finding: required });
  });

  it("allows the two forms of the interval to differ by one sample, not more", () => {
    const at = (startSample: number, endSample: number) =>
      validateFinding({ ...finding, timebase: { sampleRate: 48000, startSample, endSample } }).ok;
    expect(at(72001, 95999)).toBe(true);
    expect(at(72002, 96000)).toBe(false);
    expect(at(72000, 95998)).toBe(false);
  });

  const interval = (startSeconds: unknown, endSeconds: unknown) => ({ interval: { startSeconds, endSeconds } });
  const timebase = (change: object) => ({ timebase: { ...finding.timebase, ...change } });

  it.each<[string, object]>([
    ["unknown category", { category: "hum" }],
    ["unknown severity", { severity: "critical" }],
    ["empty id", { id: "" }],
    ["missing interval", { interval: undefined }],
    ["negative start", interval(-0.001, 2)],
    ["non-finite start", interval(NaN, 2)],
    ["non-finite end", interval(1.5, Infinity)],
    ["empty interval", interval(1.5, 1.5)],
    ["missing timebase", { timebase: null }],
    ["zero sample rate", timebase({ sampleRate: 0 })],
    ["fractional sample", timebase({ startSample: 72000.5 })],
    ["negative sample", timebase({ startSample: -1 })],
    ["no samples", timebase({ endSample: 72000 })],
    ["negative channel", { channel: -1 }],
    ["fractional channel", { channel: 0.5 }],
    ["evidence that is not an object", { evidence: [1] }],
    ["non-finite evidence", { evidence: { peak: Infinity } }],
    ["nested evidence", { evidence: { peak: { value: 1 } } }],
    ["source revision that is not a string", { sourceRevision: 3 }],
    ["edit revision that is not a string", { editRevision: null }],
  ])("rejects %s", (_, change) => {
    const result = validateFinding({ ...finding, ...change });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.length).toBeGreaterThan(0);
  });

  it("rejects what is not an object", () => {
    for (const input of [undefined, null, 1, "finding", [finding]]) expect(validateFinding(input).ok).toBe(false);
  });
});

describe("serialization", () => {
  it("round-trips every field", () => {
    expect(parseFinding(serializeFinding(finding))).toStrictEqual({ ok: true, finding });
  });

  it("keeps an evidence name that is special to JavaScript", () => {
    const text = serializeFinding(finding).replace('"peak"', '"__proto__"');
    const result = parseFinding(text);
    expect(result.ok && serializeFinding(result.finding)).toBe(text);
  });

  it("reports text that is not a finding", () => {
    for (const text of ["", "{", "null", "[]", "{}"]) expect(parseFinding(text).ok).toBe(false);
  });
});

it("measures a finding's duration", () => {
  expect(findingDurationSeconds(finding)).toBe(0.5);
});
