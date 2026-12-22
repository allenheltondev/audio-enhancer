import { describe, expect, it } from "vitest";
import { parseFinding, serializeFinding, validateFinding } from "./finding";
import { generateLabeledFixture } from "./fixtures";
describe("finding + fixtures", () => {
  it("round-trips a finding", () => {
    const f = generateLabeledFixture({ seed: 3 }).groundTruth.defects[0]!;
    expect(validateFinding(f).ok).toBe(true);
    expect(parseFinding(serializeFinding(f))).toEqual({ ok: true, finding: f });
  });
  it("is deterministic per seed", () => {
    const a = generateLabeledFixture({ seed: 3 }), b = generateLabeledFixture({ seed: 3 });
    expect(Buffer.from(a.detectorInput.wav).equals(Buffer.from(b.detectorInput.wav))).toBe(true);
    expect(a.groundTruth).toEqual(b.groundTruth);
  });
});
