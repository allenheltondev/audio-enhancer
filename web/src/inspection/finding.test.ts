// A finding from inspecting audio: validation, serialization and duration.
import { describe, expect, it } from "vitest";
import {
  FINDING_CATEGORIES,
  findingDurationSeconds,
  parseFinding,
  serializeFinding,
  validateFinding,
  type Finding,
} from "./finding";

const validFinding: Finding = {
  id: "f1",
  category: "clipping",
  severity: "high",
  interval: { startSeconds: 1.5, endSeconds: 2.5 },
  timebase: { sampleRate: 48000, startSample: 72000, endSample: 120000 },
  evidence: { peak: 0.99, count: 42, label: "rail", flagged: true },
  sourceRevision: "abc123",
  editRevision: "def456",
};

describe("FINDING_CATEGORIES", () => {
  it("includes all required categories", () => {
    for (const category of ["clipping", "level-change", "silence", "noise", "abrupt-edit", "pace", "repeated-phrase"]) {
      expect(FINDING_CATEGORIES).toContain(category);
    }
  });
});

describe("validateFinding", () => {
  it("accepts a valid finding", () => {
    const result = validateFinding(validFinding);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.finding).toEqual(validFinding);
  });

  it("accepts a finding without optional fields", () => {
    const minimal = {
      id: "f2",
      category: "silence",
      severity: "low",
      interval: { startSeconds: 0, endSeconds: 1 },
      timebase: { sampleRate: 44100, startSample: 0, endSample: 44100 },
      evidence: {},
    };
    const result = validateFinding(minimal);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.finding.channel).toBeUndefined();
      expect(result.finding.sourceRevision).toBeUndefined();
      expect(result.finding.editRevision).toBeUndefined();
    }
  });

  it("rejects non-objects", () => {
    for (const input of [null, undefined, 42, "string", [], true]) {
      const result = validateFinding(input);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors.length).toBeGreaterThan(0);
    }
  });

  it("rejects an empty or missing id", () => {
    for (const id of ["", undefined, 42, null]) {
      const result = validateFinding({ ...validFinding, id });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors.some((e) => e.includes("id"))).toBe(true);
    }
  });

  it("rejects an unknown category", () => {
    const result = validateFinding({ ...validFinding, category: "unknown" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.includes("category"))).toBe(true);
  });

  it("rejects an unknown severity", () => {
    const result = validateFinding({ ...validFinding, severity: "critical" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.includes("severity"))).toBe(true);
  });

  it("rejects a negative or non-finite startSeconds", () => {
    for (const startSeconds of [-1, NaN, Infinity, -Infinity]) {
      const result = validateFinding({
        ...validFinding,
        interval: { startSeconds, endSeconds: 2.5 },
      });
      expect(result.ok).toBe(false);
    }
  });

  it("rejects endSeconds <= startSeconds", () => {
    for (const [startSeconds, endSeconds] of [[2, 2], [3, 2], [2, 1]] as const) {
      const result = validateFinding({
        ...validFinding,
        interval: { startSeconds, endSeconds },
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors.some((e) => e.includes("endSeconds"))).toBe(true);
    }
  });

  it("rejects a non-positive sampleRate", () => {
    for (const sampleRate of [0, -48000, NaN, Infinity]) {
      const result = validateFinding({
        ...validFinding,
        timebase: { sampleRate, startSample: 0, endSample: 100 },
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors.some((e) => e.includes("sampleRate"))).toBe(true);
    }
  });

  it("rejects non-integer or negative samples", () => {
    for (const startSample of [-1, 1.5, NaN]) {
      const result = validateFinding({
        ...validFinding,
        timebase: { sampleRate: 48000, startSample, endSample: 120000 },
      });
      expect(result.ok).toBe(false);
    }
    for (const endSample of [1.5, NaN]) {
      const result = validateFinding({
        ...validFinding,
        timebase: { sampleRate: 48000, startSample: 0, endSample },
      });
      expect(result.ok).toBe(false);
    }
  });

  it("rejects endSample <= startSample", () => {
    const result = validateFinding({
      ...validFinding,
      timebase: { sampleRate: 48000, startSample: 100, endSample: 100 },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.includes("endSample"))).toBe(true);
  });

  it("rejects interval/timebase disagreement beyond one sample", () => {
    // startSeconds=1.5 at 48000 Hz is sample 72000; off by 2 samples is too much.
    const result = validateFinding({
      ...validFinding,
      timebase: { sampleRate: 48000, startSample: 72002, endSample: 120000 },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.includes("disagree"))).toBe(true);
  });

  it("allows interval/timebase disagreement within one sample", () => {
    const result = validateFinding({
      ...validFinding,
      timebase: { sampleRate: 48000, startSample: 72001, endSample: 119999 },
    });
    expect(result.ok).toBe(true);
  });

  it("rejects a negative or non-integer channel", () => {
    for (const channel of [-1, 1.5, NaN]) {
      const result = validateFinding({ ...validFinding, channel });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors.some((e) => e.includes("channel"))).toBe(true);
    }
  });

  it("accepts a zero-based channel", () => {
    const result = validateFinding({ ...validFinding, channel: 0 });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.finding.channel).toBe(0);
  });

  it("rejects non-object evidence", () => {
    for (const evidence of [null, undefined, 42, "string", []]) {
      const result = validateFinding({ ...validFinding, evidence });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors.some((e) => e.includes("evidence"))).toBe(true);
    }
  });

  it("rejects non-finite evidence numbers", () => {
    for (const value of [NaN, Infinity, -Infinity]) {
      const result = validateFinding({ ...validFinding, evidence: { peak: value } });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors.some((e) => e.includes("evidence.peak"))).toBe(true);
    }
  });

  it("rejects evidence values that are not number, string or boolean", () => {
    const result = validateFinding({ ...validFinding, evidence: { nested: { a: 1 } } });
    expect(result.ok).toBe(false);
  });

  it("rejects non-string revisions", () => {
    for (const key of ["sourceRevision", "editRevision"] as const) {
      const result = validateFinding({ ...validFinding, [key]: 42 });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors.some((e) => e.includes(key))).toBe(true);
    }
  });

  it("collects multiple errors at once", () => {
    const result = validateFinding({
      id: "",
      category: "bogus",
      severity: "bogus",
      interval: { startSeconds: -1, endSeconds: -2 },
      timebase: { sampleRate: 0, startSample: -1, endSample: -2 },
      evidence: null,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.length).toBeGreaterThan(3);
  });
});

describe("serializeFinding / parseFinding", () => {
  it("round-trips all fields", () => {
    const text = serializeFinding(validFinding);
    const result = parseFinding(text);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.finding).toEqual(validFinding);
  });

  it("round-trips a finding without optional fields", () => {
    const minimal: Finding = {
      id: "f2",
      category: "noise",
      severity: "medium",
      interval: { startSeconds: 0, endSeconds: 0.5 },
      timebase: { sampleRate: 44100, startSample: 0, endSample: 22050 },
      evidence: { rms: 0.01 },
    };
    const result = parseFinding(serializeFinding(minimal));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.finding).toEqual(minimal);
  });

  it("returns ok:false for malformed JSON", () => {
    for (const text of ["not json", "{", "[1,2", "", "undefined"]) {
      const result = parseFinding(text);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors.length).toBeGreaterThan(0);
    }
  });

  it("returns ok:false for valid JSON that is not a valid finding", () => {
    const result = parseFinding(JSON.stringify({ foo: "bar" }));
    expect(result.ok).toBe(false);
  });
});

describe("findingDurationSeconds", () => {
  it("returns the interval length in seconds", () => {
    expect(findingDurationSeconds(validFinding)).toBe(1.0);
    expect(findingDurationSeconds({
      ...validFinding,
      interval: { startSeconds: 0.25, endSeconds: 3.75 },
    })).toBe(3.5);
  });
});
