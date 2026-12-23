import { describe, expect, it } from "vitest";
import {
  FINDING_CATEGORIES,
  findingDurationSeconds,
  parseFinding,
  serializeFinding,
  validateFinding,
} from "./finding";
import type { Finding } from "./finding";

const valid = (): Finding => ({
  id: "f1",
  category: "clipping",
  severity: "high",
  interval: { startSeconds: 1, endSeconds: 2 },
  timebase: { sampleRate: 48000, startSample: 48000, endSample: 96000 },
  channel: 0,
  evidence: { peak: 0.999, note: "at the rail", measured: true },
  sourceRevision: "src-1",
  editRevision: "edit-1",
});

describe("FINDING_CATEGORIES", () => {
  it("includes the required categories", () => {
    for (const category of ["clipping", "level-change", "silence", "noise", "abrupt-edit", "pace", "repeated-phrase"]) {
      expect(FINDING_CATEGORIES).toContain(category);
    }
  });
});

describe("validateFinding", () => {
  it("accepts a complete finding and returns it", () => {
    const finding = valid();
    const result = validateFinding(finding);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.finding).toEqual(finding);
  });

  it("accepts a finding without the optional fields", () => {
    const finding = valid();
    delete finding.channel;
    delete finding.sourceRevision;
    delete finding.editRevision;
    expect(validateFinding(finding).ok).toBe(true);
  });

  it("accepts every category and severity", () => {
    for (const category of FINDING_CATEGORIES) {
      for (const severity of ["low", "medium", "high"] as const) {
        const result = validateFinding({ ...valid(), category, severity });
        expect(result.ok).toBe(true);
      }
    }
  });

  it("rejects non-objects without throwing", () => {
    for (const input of [undefined, null, 42, "finding", [], true]) {
      const result = validateFinding(input);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors.length).toBeGreaterThan(0);
    }
  });

  it("rejects an unknown category or severity", () => {
    expect(validateFinding({ ...valid(), category: "hum" }).ok).toBe(false);
    expect(validateFinding({ ...valid(), category: 7 }).ok).toBe(false);
    expect(validateFinding({ ...valid(), severity: "critical" }).ok).toBe(false);
    expect(validateFinding({ ...valid(), severity: undefined }).ok).toBe(false);
  });

  it("rejects an empty or missing id", () => {
    expect(validateFinding({ ...valid(), id: "" }).ok).toBe(false);
    expect(validateFinding({ ...valid(), id: 3 }).ok).toBe(false);
    const finding = valid() as unknown as Record<string, unknown>;
    delete finding.id;
    expect(validateFinding(finding).ok).toBe(false);
  });

  it("rejects bad intervals", () => {
    expect(validateFinding({ ...valid(), interval: { startSeconds: -1, endSeconds: 2 } }).ok).toBe(false);
    expect(validateFinding({ ...valid(), interval: { startSeconds: NaN, endSeconds: 2 } }).ok).toBe(false);
    expect(validateFinding({ ...valid(), interval: { startSeconds: 1, endSeconds: Infinity } }).ok).toBe(false);
    expect(validateFinding({ ...valid(), interval: { startSeconds: 2, endSeconds: 2 } }).ok).toBe(false);
    expect(validateFinding({ ...valid(), interval: { startSeconds: 3, endSeconds: 2 } }).ok).toBe(false);
    expect(validateFinding({ ...valid(), interval: { startSeconds: "1", endSeconds: 2 } }).ok).toBe(false);
    expect(validateFinding({ ...valid(), interval: null }).ok).toBe(false);
    expect(validateFinding({ ...valid(), interval: [1, 2] }).ok).toBe(false);
  });

  it("rejects bad timebases", () => {
    expect(validateFinding({ ...valid(), timebase: { sampleRate: 0, startSample: 0, endSample: 1 } }).ok).toBe(false);
    expect(validateFinding({ ...valid(), timebase: { sampleRate: -48000, startSample: 0, endSample: 1 } }).ok).toBe(false);
    expect(validateFinding({ ...valid(), timebase: { sampleRate: NaN, startSample: 0, endSample: 1 } }).ok).toBe(false);
    expect(validateFinding({ ...valid(), timebase: { sampleRate: 48000, startSample: 0.5, endSample: 1 } }).ok).toBe(false);
    expect(validateFinding({ ...valid(), timebase: { sampleRate: 48000, startSample: -1, endSample: 1 } }).ok).toBe(false);
    expect(validateFinding({ ...valid(), timebase: { sampleRate: 48000, startSample: 0, endSample: 1.5 } }).ok).toBe(false);
    expect(validateFinding({ ...valid(), timebase: { sampleRate: 48000, startSample: 5, endSample: 5 } }).ok).toBe(false);
    expect(validateFinding({ ...valid(), timebase: { sampleRate: 48000, startSample: 6, endSample: 5 } }).ok).toBe(false);
    expect(validateFinding({ ...valid(), timebase: "48000" }).ok).toBe(false);
  });

  it("rejects interval and timebase that disagree by more than one sample", () => {
    // startSeconds 1 at 48000 is sample 48000; 48002 is two samples away.
    expect(
      validateFinding({ ...valid(), timebase: { sampleRate: 48000, startSample: 48002, endSample: 96000 } }).ok,
    ).toBe(false);
    expect(
      validateFinding({ ...valid(), timebase: { sampleRate: 48000, startSample: 48000, endSample: 96002 } }).ok,
    ).toBe(false);
  });

  it("allows disagreement of up to one sample", () => {
    expect(
      validateFinding({ ...valid(), timebase: { sampleRate: 48000, startSample: 48001, endSample: 95999 } }).ok,
    ).toBe(true);
  });

  it("rejects a negative or non-integer channel", () => {
    expect(validateFinding({ ...valid(), channel: -1 }).ok).toBe(false);
    expect(validateFinding({ ...valid(), channel: 0.5 }).ok).toBe(false);
    expect(validateFinding({ ...valid(), channel: "0" }).ok).toBe(false);
    expect(validateFinding({ ...valid(), channel: 2 }).ok).toBe(true);
  });

  it("rejects non-object evidence and bad evidence values", () => {
    expect(validateFinding({ ...valid(), evidence: null }).ok).toBe(false);
    expect(validateFinding({ ...valid(), evidence: [1, 2] }).ok).toBe(false);
    expect(validateFinding({ ...valid(), evidence: "peak" }).ok).toBe(false);
    expect(validateFinding({ ...valid(), evidence: { peak: NaN } }).ok).toBe(false);
    expect(validateFinding({ ...valid(), evidence: { peak: Infinity } }).ok).toBe(false);
    expect(validateFinding({ ...valid(), evidence: { nested: { peak: 1 } } }).ok).toBe(false);
    expect(validateFinding({ ...valid(), evidence: { nothing: undefined } }).ok).toBe(false);
    const finding = valid() as unknown as Record<string, unknown>;
    delete finding.evidence;
    expect(validateFinding(finding).ok).toBe(false);
  });

  it("rejects non-string revisions", () => {
    expect(validateFinding({ ...valid(), sourceRevision: 1 }).ok).toBe(false);
    expect(validateFinding({ ...valid(), sourceRevision: null }).ok).toBe(false);
    expect(validateFinding({ ...valid(), editRevision: 2 }).ok).toBe(false);
    expect(validateFinding({ ...valid(), editRevision: null }).ok).toBe(false);
  });

  it("collects several errors at once and never throws", () => {
    const result = validateFinding({ id: "", category: "nope", interval: null });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.length).toBeGreaterThan(1);
    // A getter that throws must not escape either.
    const hostile = Object.defineProperty({}, "id", { get: () => { throw new Error("boom"); } });
    expect(validateFinding(hostile).ok).toBe(false);
  });
});

describe("serializeFinding and parseFinding", () => {
  it("round-trips every field", () => {
    const finding = valid();
    const parsed = parseFinding(serializeFinding(finding));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.finding).toEqual(finding);
  });

  it("round-trips a finding without optional fields", () => {
    const finding = valid();
    delete finding.channel;
    delete finding.sourceRevision;
    delete finding.editRevision;
    const parsed = parseFinding(serializeFinding(finding));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.finding).toEqual(finding);
  });

  it("serializes fields in a fixed order whatever order they were built in", () => {
    const finding = valid();
    const shuffled = Object.fromEntries(Object.entries(finding).reverse()) as unknown as Finding;
    expect(serializeFinding(shuffled)).toBe(serializeFinding(finding));
  });

  it("returns ok:false for malformed JSON", () => {
    for (const text of ["", "{", "not json", "[1,2", "{'a':1}"]) {
      const result = parseFinding(text);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors.length).toBeGreaterThan(0);
    }
  });

  it("returns ok:false for JSON that is not a valid finding", () => {
    expect(parseFinding("null").ok).toBe(false);
    expect(parseFinding("123").ok).toBe(false);
    expect(parseFinding('"text"').ok).toBe(false);
    expect(parseFinding("{}").ok).toBe(false);
    expect(parseFinding(JSON.stringify({ ...valid(), category: "hum" })).ok).toBe(false);
  });
});

describe("findingDurationSeconds", () => {
  it("is the length of the interval", () => {
    expect(findingDurationSeconds(valid())).toBe(1);
    expect(
      findingDurationSeconds({ ...valid(), interval: { startSeconds: 0.25, endSeconds: 2.75 } }),
    ).toBe(2.5);
  });
});
