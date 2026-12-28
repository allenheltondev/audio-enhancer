// What the editor says about exporting re-recorded passages: whether an export still has them as they are, and
// what stands in the way of a new one.
import { describe, expect, it } from "vitest";
import { editsDigest } from "../transcript/cuts";
import { exportProblem, uncaptioned } from "./exportCheck";
import type { Replacement } from "./renderPlan";

const passage: Replacement = {
  id: "r1", takeId: "take-a", takeDurationSeconds: 6, original: { start: 3, end: 5.5 }, trim: { start: 0.25, end: 3.125 }, gainDb: -1.5, fadeInSeconds: 0.01, fadeOutSeconds: 0.02,
};

describe("whether an export is out of date", () => {
  const cuts = [{ start: 1.5, end: 2.25 }, { start: 12.4, end: 14.95 }];
  const exported = editsDigest(cuts, [], [passage]); // what the export recorded

  it("is not while nothing changed, whatever else is known about the passage", () => {
    expect(editsDigest(cuts, [], [{ ...passage, takeWords: [{ text: "Hi", start: 1, end: 2 }] }])).toBe(exported);
  });
  it("is when a passage plays another take, or another part of it, louder or with other fades, or is gone", () => {
    const now = (change: Partial<Replacement>) => editsDigest(cuts, [], [{ ...passage, ...change }]);
    const changes = [now({ takeId: "take-b" }), now({ trim: { start: 0.25, end: 3 } }), now({ trim: { start: 0.3, end: 3.125 } }), now({ gainDb: 0 }), now({ fadeInSeconds: 0.02 }),
      now({ fadeOutSeconds: 0.01 }), now({ original: { start: 3, end: 5 } }), now({ original: { start: 3.1, end: 5.5 } }), now({ id: "r2" }), editsDigest(cuts, []), editsDigest([], [], [passage])];
    expect(new Set([exported, ...changes]).size).toBe(changes.length + 1);
  });
  it("matches the API's copy, and older exports with nothing re-recorded", () => {
    // The same literals are asserted in api/test/captions.test.ts.
    expect(exported).toBe("0a2c2cbd");
    expect(editsDigest(cuts, [{ at: 8, duration: 0.5 }], [passage])).toBe("2b7a8f6a");
    for (const none of [undefined, []]) expect(editsDigest(cuts, [], none)).toBe("d397fd06");
  });
});

describe("what stands in the way of an export", () => {
  it("is nothing without re-recorded passages, or with ones that can be played", () => {
    expect(exportProblem([{ start: 1, end: 200 }], [], undefined, 60)).toBeUndefined();
    expect(exportProblem([{ start: 1, end: 2 }], [], [], 0)).toBeUndefined();
    expect(exportProblem([{ start: 1, end: 3 }], [{ at: 5.5, duration: 1 }], [passage], 60)).toBeUndefined();
  });
  it("is a take that is missing or too short, or a cut over the passage", () => {
    expect(exportProblem([], [], [{ ...passage, takeDurationSeconds: undefined }], 60)).toMatch(/^The passage re-recorded at 0:03\.0 has no take that can be played\./);
    expect(exportProblem([], [], [{ ...passage, takeDurationSeconds: 3 }], 60)).toMatch(/but the take is 0:03\.0 long/);
    expect(exportProblem([{ start: 5, end: 7 }], [], [passage], 60)).toMatch(/overlaps the cut from 0:05\.0 to 0:07\.0/);
  });
  it("is a passage outside the recording, once its length is known, give or take what a codec pads", () => {
    expect(exportProblem([], [], [passage], 4)).toMatch(/outside the recording, which ends at 0:04\.0/);
    expect(exportProblem([], [], [passage], 5.45)).toBeUndefined();
    expect(exportProblem([], [], [passage], 0)).toBeUndefined();
  });
});

describe("captions", () => {
  it("skip the passages whose takes have no transcript", () => {
    expect(uncaptioned(undefined)).toBe(0);
    expect(uncaptioned([passage, { ...passage, takeWords: [] }, { ...passage, takeWords: [{ text: "Hi", start: 1, end: 2 }] }])).toBe(2);
  });
});
