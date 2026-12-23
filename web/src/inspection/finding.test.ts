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
  interval: { startSeconds: 1.0, endSeconds: 2.0 },
  timebase: { sampleRate: 48000, startSample: 48000, endSample: 96000 },
  evidence: { peak: 0.999, sustained: true, note: "rail" },
  sourceRevision: "src-1",
  editRevision: "edit-1",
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
      interval: { startSeconds: 0, endSeconds: 0.5 },
      timebase: { sampleRate: 44100, startSample: 0, endSample: 22050 },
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
    for (const input of [null, undefined, 42, "finding", [], true]) {
      const result = validateFinding(input);
      expect(result.ok).toBe(false);
    }
  });

  it("rejects an empty or missing id", () => {
    for (const id of ["", undefined, 42]) {
      const result = validateFinding({ ...validFinding, id });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors.some((e) => e.includes("id"))).toBe(true);
    }
  });

  it("rejects an unknown category", () => {
    const result = validateFinding({ ...validFinding, category: "unknown-category" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.includes("category"))).toBe(true);
  });

  it("rejects an unknown severity", () => {
    const result = validateFinding({ ...validFinding, severity: "critical" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.includes("severity"))).toBe(true);
  });

  it("rejects a negative or non-finite startSeconds", () => {
    for (const startSeconds of [-0.1, NaN, Infinity, -Infinity]) {
      const result = validateFinding({
        ...validFinding,
        interval: { startSeconds, endSeconds: 2.0 },
      });
      expect(result.ok).toBe(false);
    }
  });

  it("rejects endSeconds <= startSeconds", () => {
    for (const [startSeconds, endSeconds] of [[1.0, 1.0], [1.0, 0.5]] as const) {
      const result = validateFinding({
        ...validFinding,
        interval: { startSeconds, endSeconds },
        timebase: { sampleRate: 48000, startSample: 48000, endSample: 96000 },
      });
      expect(result.ok).toBe(false);
    }
  });

  it("rejects a non-positive sampleRate", () => {
    for (const sampleRate of [0, -48000, NaN, Infinity]) {
      const result = validateFinding({
        ...validFinding,
        timebase: { sampleRate, startSample: 48000, endSample: 96000 },
      });
      expect(result.ok).toBe(false);
    }
  });

  it("rejects non-integer or negative samples", () => {
    for (const [startSample, endSample] of [[-1, 96000], [0.5, 96000], [48000, 96000.5], [48000, 48000], [96000, 48000]] as const) {
      const result = validateFinding({
        ...validFinding,
        timebase: { sampleRate: 48000, startSample, endSample },
      });
      expect(result.ok).toBe(false);
    }
  });

  it("rejects interval/timebase disagreement beyond one sample", () => {
    // interval says 1.0s-2.0s at 48000 Hz = samples 48000-96000; timebase says something else
    const result = validateFinding({
      ...validFinding,
      timebase: { sampleRate: 48000, startSample: 50000, endSample: 96000 },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.includes("disagree"))).toBe(true);
  });

  it("allows interval/timebase disagreement within one sample", () => {
    const result = validateFinding({
      ...validFinding,
      timebase: { sampleRate: 48000, startSample: 48001, endSample: 95999 },
    });
    expect(result.ok).toBe(true);
  });

  it("rejects a negative or non-integer channel", () => {
    for (const channel of [-1, 0.5, NaN]) {
      const result = validateFinding({ ...validFinding, channel });
      expect(result.ok).toBe(false);
    }
  });

  it("accepts a valid channel", () => {
    const result = validateFinding({ ...validFinding, channel: 0 });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.finding.channel).toBe(0);
  });

  it("rejects non-object evidence", () => {
    for (const evidence of [null, undefined, 42, "evidence", []]) {
      const result = validateFinding({ ...validFinding, evidence });
      expect(result.ok).toBe(false);
    }
  });

  it("rejects non-finite evidence numbers", () => {
    for (const value of [NaN, Infinity, -Infinity]) {
      const result = validateFinding({ ...validFinding, evidence: { peak: value } });
      expect(result.ok).toBe(false);
    }
  });

  it("rejects evidence values that are not number/string/boolean", () => {
    const result = validateFinding({ ...validFinding, evidence: { nested: { a: 1 } } });
    expect(result.ok).toBe(false);
  });

  it("rejects non-string revisions", () => {
    for (const key of ["sourceRevision", "editRevision"] as const) {
      const result = validateFinding({ ...validFinding, [key]: 42 });
      expect(result.ok).toBe(false);
    }
  });

  it("collects multiple errors at once", () => {
    const result = validateFinding({ id: "", category: "bad", severity: "bad" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.length).toBeGreaterThan(1);
  });

  it("never throws", () => {
    expect(() => validateFinding(null)).not.toThrow();
    expect(() => validateFinding({ interval: null, timebase: null })).not.toThrow();
    expect(() => validateFinding({ evidence: { a: undefined } })).not.toThrow();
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
      id: "f3",
      category: "noise",
      severity: "medium",
      interval: { startSeconds: 0.25, endSeconds: 0.75 },
      timebase: { sampleRate: 44100, startSample: 11025, endSample: 33075 },
      evidence: { rms: 0.05 },
    };
    const result = parseFinding(serializeFinding(minimal));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.finding).toEqual(minimal);
  });

  it("returns ok:false on malformed JSON", () => {
    for (const text of ["not json", "{", "[1,2", ""]) {
      const result = parseFinding(text);
      expect(result.ok).toBe(false);
    }
  });

  it("returns ok:false on valid JSON that is not a valid finding", () => {
    const result = parseFinding(JSON.stringify({ id: "x" }));
    expect(result.ok).toBe(false);
  });
});

describe("findingDurationSeconds", () => {
  it("returns the interval length in seconds", () => {
    expect(findingDurationSeconds(validFinding)).toBeCloseTo(1.0);
    expect(
      findingDurationSeconds({
        ...validFinding,
        interval: { startSeconds: 0.25, endSeconds: 2.75 },
      }),
    ).toBeCloseTo(2.5);
  });
});
