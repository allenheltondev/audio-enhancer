// The review journey: all the way through on the mock's sample recording, then the rules of each step.
import { describe, expect, it } from "vitest";
import type { Word } from "../api/types";
import sampleTranscript from "../mock/sample-transcript.json";
import { deletedFromCuts, editedDuration } from "../transcript/cuts";
import { JOURNEY_GAP_KEEP_SECONDS, ReviewJourney, type Finding, type JourneyResult, type PreviewResult } from "./reviewJourney";

const finding = (id: string, category: string, start: number, end: number): Finding =>
  ({ id, category, interval: { startSeconds: start, endSeconds: end } });
const OK = { ok: true };

/** A journey past its first scan, of revision 1. */
function scanned(...findings: Finding[]): ReviewJourney {
  const journey = new ReviewJourney();
  expect(journey.scan(findings, 1)).toEqual(OK);
  return journey;
}
/** Previews and applies the correction of each finding. */
function correct(journey: ReviewJourney, ...ids: string[]) {
  for (const id of ids) {
    expect(journey.previewCorrection(id)).toMatchObject(OK);
    expect(journey.applyPreview()).toEqual(OK);
  }
}
/** Why a change is refused. Checks that the refusal says what to do and changes nothing. */
function refusal(journey: ReviewJourney, change: (journey: ReviewJourney) => JourneyResult | PreviewResult): string | undefined {
  const before = journey.snapshot();
  const result = change(journey);
  expect(journey.snapshot()).toEqual(before);
  if (result.ok) return undefined;
  expect(result.guidance).toMatch(/\w/);
  return result.reason;
}
const statuses = (journey: ReviewJourney) => Object.fromEntries(journey.snapshot().findings.map(({ id, status }) => [id, status]));
const cuts = (journey: ReviewJourney) => journey.snapshot().edits.cuts;

describe("the journey through the mock's sample recording", () => {
  it("goes from scan through review, correction and undo to a rescan", () => {
    // "... it came from a studio. [1.8 s] The trick is not, the trick is not expensive gear."
    const words = sampleTranscript.words as Word[];
    const duration = words[words.length - 1]!.end;
    const pause = finding("pause", "long-gap", words[22]!.end, words[23]!.start);
    const falseStart = finding("false-start", "repeated-phrase", words[23]!.start, words[27]!.start);
    const hiss = finding("hiss", "noise", 0, words[0]!.start);
    const cutWords = (journey: ReviewJourney) => [...deletedFromCuts(words, cuts(journey))].map((i) => words[i]!.text).join(" ");

    // Scan
    const journey = new ReviewJourney();
    expect(journey.scan([hiss, pause, falseStart], "take-1")).toEqual(OK);
    expect(journey.snapshot()).toMatchObject({ phase: "reviewing", scanCount: 1, summary: { open: 3, dismissed: 0, applied: 0 } });

    // Review: the hiss is for the recorder to fix, so it is set aside. The preview cuts nothing yet.
    expect(journey.previewCorrection("hiss")).toMatchObject({ ok: false, reason: "needs-fresh-audio", guidance: expect.stringMatching(/re-record/i) });
    expect(journey.dismiss("hiss")).toEqual(OK);
    expect(journey.select("pause")).toEqual(OK);
    expect(journey.previewCorrection()).toMatchObject({ ok: true, preview: { findingId: "pause", kind: "trim-gap" } });
    expect(journey.snapshot()).toMatchObject({ phase: "previewing", edits: { cuts: [] } });

    // Correction: the pause is down to 0.3 s and the false start is gone, with every other word still there.
    expect(journey.applyPreview()).toEqual(OK);
    expect(editedDuration(cuts(journey), duration)).toBeCloseTo(duration - 1.8 + JOURNEY_GAP_KEEP_SECONDS);
    expect(cutWords(journey)).toBe("");
    correct(journey, "false-start");
    expect(cutWords(journey)).toBe("The trick is not,");
    expect(journey.snapshot()).toMatchObject({ phase: "corrected", canUndo: true, summary: { open: 0, dismissed: 1, applied: 2 } });

    // Undo: the false start is back.
    expect(journey.undo()).toEqual(OK);
    expect(cutWords(journey)).toBe("");
    expect(statuses(journey)).toEqual({ hiss: "dismissed", pause: "applied", "false-start": "open" });

    // Rescan: the review so far still stands, and what is new is open.
    const thinking = finding("thinking", "silence", words[66]!.end, words[67]!.start);
    const before = cuts(journey);
    expect(journey.rescan([thinking, falseStart, pause, hiss], "take-2")).toEqual(OK);
    expect(statuses(journey)).toEqual({ thinking: "open", "false-start": "open", pause: "applied", hiss: "dismissed" });
    expect(journey.snapshot()).toMatchObject({ phase: "corrected", revision: "take-2", scanCount: 2, edits: { cuts: before }, canUndo: true });
    correct(journey, "false-start");
    expect(cutWords(journey)).toBe("The trick is not,");
  });
});

describe("scan", () => {
  it("starts from nothing", () => {
    expect(new ReviewJourney().snapshot()).toStrictEqual({
      phase: "idle", revision: null, scanCount: 0, selectedId: null, findings: [], edits: { cuts: [] }, preview: null, canUndo: false,
      summary: { open: 0, dismissed: 0, applied: 0 },
    });
  });
  it("opens every finding, in the order given and with all of its fields", () => {
    const findings = [
      { ...finding("z", "gap", 8, 9), severity: "high", detector: { name: "energy", scores: [0.9] } },
      { ...finding("10", "noise", 0, 1), severity: 2, status: "applied" }, // a status is the journey's to give
      finding("9", "gap", 4, 5),
    ];
    const journey = scanned(...findings);
    expect(journey.snapshot()).toStrictEqual({
      phase: "reviewing", revision: 1, scanCount: 1, selectedId: null, findings: findings.map((f) => ({ ...f, status: "open" })), edits: { cuts: [] },
      preview: null, canUndo: false, summary: { open: 3, dismissed: 0, applied: 0 },
    });
  });
  it("may find nothing", () => {
    expect(scanned().snapshot()).toMatchObject({ phase: "reviewing", scanCount: 1, findings: [] });
  });
  it("happens once, and a rescan only after it", () => {
    expect(refusal(new ReviewJourney(), (j) => j.rescan([], 1))).toBe("not-scanned");
    expect(refusal(scanned(), (j) => j.scan([], 2))).toBe("already-scanned");
  });
  it("refuses findings without their own id and a real time range, as a rescan does", () => {
    const good = finding("a", "gap", 0, 1);
    const bad: Record<string, unknown> = {
      "no list": null,
      "an empty slot": [good, undefined],
      "no id": [{ ...good, id: undefined }],
      "an empty id": [{ ...good, id: "" }],
      "one id twice": [good, finding("a", "gap", 2, 3)],
      "no interval": [{ id: "a", category: "gap" }],
      "a start before 0": [finding("a", "gap", -0.1, 1)],
      "no length": [finding("a", "gap", 1, 1)],
      "an end before the start": [finding("a", "gap", 2, 1)],
      "a start that is no number": [finding("a", "gap", NaN, 1)],
      "no end": [finding("a", "gap", 0, Infinity)],
    };
    for (const [what, findings] of Object.entries(bad)) {
      expect(refusal(new ReviewJourney(), (j) => j.scan(findings as Finding[], 1)), what).toBe("invalid-findings");
      const journey = scanned(good);
      journey.previewCorrection("a");
      expect(refusal(journey, (j) => j.rescan(findings as Finding[], 2)), what).toBe("invalid-findings");
    }
    // A refused first scan does not count as one.
    const journey = new ReviewJourney();
    journey.scan([good, good], 1);
    expect(journey.scan([good], 1)).toEqual(OK);
  });
});

describe("select", () => {
  it("selects an open finding and does nothing else", () => {
    const journey = scanned(finding("a", "gap", 0, 1), finding("b", "gap", 2, 3));
    journey.previewCorrection("a");
    const before = journey.snapshot();
    expect(journey.select("b")).toEqual(OK);
    expect(journey.snapshot()).toEqual({ ...before, selectedId: "b" });
  });
  it("refuses a finding that is unknown, dismissed or applied", () => {
    const journey = scanned(finding("a", "gap", 0, 1), finding("b", "gap", 2, 3));
    journey.dismiss("a");
    correct(journey, "b");
    expect(refusal(journey, (j) => j.select("c"))).toBe("unknown-finding");
    expect(refusal(journey, (j) => j.select("a"))).toBe("not-open");
    expect(refusal(journey, (j) => j.select("b"))).toBe("not-open");
  });
});

describe("previewCorrection", () => {
  it("shortens a gap to 0.3 s, half on each side of the cut", () => {
    for (const category of ["silence", "gap", "long-gap"]) {
      const journey = scanned(finding("a", category, 10, 12));
      const preview = { findingId: "a", kind: "trim-gap", proposedCuts: [{ start: 10.15, end: 11.85 }], resultingCutSeconds: 1.7 };
      expect(journey.previewCorrection("a")).toStrictEqual({ ok: true, preview });
      expect(journey.snapshot()).toMatchObject({ phase: "previewing", selectedId: "a", preview, edits: { cuts: [] }, canUndo: false });
    }
  });
  it("takes out all of a repeated passage", () => {
    for (const category of ["repeated-phrase", "repetition"]) {
      expect(scanned(finding("a", category, 10, 12.5)).previewCorrection("a")).toStrictEqual({
        ok: true, preview: { findingId: "a", kind: "cut-passage", proposedCuts: [{ start: 10, end: 12.5 }], resultingCutSeconds: 2.5 },
      });
    }
  });
  it("asks for a new recording for anything else", () => {
    for (const category of ["clipping", "Silence", "long gap", "", "constructor"]) {
      const journey = scanned(finding("a", category, 10, 12));
      expect(refusal(journey, (j) => j.previewCorrection("a")), category).toBe("needs-fresh-audio");
      expect(journey.previewCorrection("a")).toMatchObject({ guidance: expect.stringMatching(/re-record/i) });
    }
  });
  it("has nothing to trim in a gap of 0.3 s or less", () => {
    // 1.3 - 1 and 10.3 - 10 both come out just over 0.3.
    for (const [start, end] of [[0, 0.3], [1, 1.3], [10, 10.3], [5, 5.1]] as const) {
      expect(refusal(scanned(finding("a", "gap", start, end)), (j) => j.previewCorrection("a")), `${start}-${end}`).toBe("nothing-to-trim");
    }
    expect(scanned(finding("a", "gap", 10, 10.301)).previewCorrection("a")).toMatchObject(OK);
  });
  it("is of the selected finding unless another is named, which it selects", () => {
    const journey = scanned(finding("a", "gap", 0, 1), finding("b", "gap", 2, 3));
    expect(refusal(journey, (j) => j.previewCorrection())).toBe("no-selection");
    journey.select("a");
    expect(journey.previewCorrection()).toMatchObject({ preview: { findingId: "a" } });
    expect(journey.previewCorrection("b")).toMatchObject({ preview: { findingId: "b" } });
    expect(journey.snapshot()).toMatchObject({ selectedId: "b", preview: { findingId: "b" } });
  });
  it("leaves an open preview alone when it is refused", () => {
    const journey = scanned(finding("a", "gap", 0, 1), finding("done", "gap", 2, 3), finding("away", "gap", 4, 5), finding("hum", "hum", 6, 7), finding("short", "gap", 8, 8.2));
    correct(journey, "done");
    journey.dismiss("away");
    journey.previewCorrection("a");
    expect(refusal(journey, (j) => j.previewCorrection("nope"))).toBe("unknown-finding");
    expect(refusal(journey, (j) => j.previewCorrection("done"))).toBe("not-open");
    expect(refusal(journey, (j) => j.previewCorrection("away"))).toBe("not-open");
    expect(refusal(journey, (j) => j.previewCorrection("hum"))).toBe("needs-fresh-audio");
    expect(refusal(journey, (j) => j.previewCorrection("short"))).toBe("nothing-to-trim");
    expect(journey.snapshot().preview).toMatchObject({ findingId: "a" });
  });
});

describe("applyPreview", () => {
  it("needs a preview, and uses it up", () => {
    const journey = scanned(finding("a", "gap", 0, 1), finding("b", "gap", 2, 3));
    expect(refusal(journey, (j) => j.applyPreview())).toBe("no-preview");
    journey.previewCorrection("a");
    journey.select("b");
    expect(journey.applyPreview()).toEqual(OK);
    expect(journey.snapshot()).toMatchObject({ phase: "corrected", selectedId: "b", preview: null, canUndo: true, summary: { open: 1, dismissed: 0, applied: 1 } });
    expect(statuses(journey)).toEqual({ a: "applied", b: "open" });
    expect(refusal(journey, (j) => j.applyPreview())).toBe("no-preview");
  });
  it("keeps the cuts sorted, with overlapping and touching ones joined", () => {
    const phrase = (id: string, start: number, end: number) => finding(id, "repetition", start, end);
    const journey = scanned(phrase("late", 8, 9), phrase("early", 1, 2), phrase("touching", 2, 3), phrase("near", 3.0001, 4), phrase("inside", 8.2, 8.5), phrase("across", 3.5, 8));
    correct(journey, "late", "early");
    expect(cuts(journey)).toStrictEqual([{ start: 1, end: 2 }, { start: 8, end: 9 }]);
    correct(journey, "touching");
    expect(cuts(journey)).toStrictEqual([{ start: 1, end: 3 }, { start: 8, end: 9 }]);
    correct(journey, "near", "inside");
    expect(cuts(journey)).toStrictEqual([{ start: 1, end: 3 }, { start: 3.0001, end: 4 }, { start: 8, end: 9 }]);
    correct(journey, "across");
    expect(cuts(journey)).toStrictEqual([{ start: 1, end: 3 }, { start: 3.0001, end: 9 }]);
  });
});

describe("undo", () => {
  const three = () => scanned(finding("a", "repetition", 0, 1), finding("b", "repetition", 1, 2), finding("c", "repetition", 5, 6));

  it("takes corrections back one by one, latest first, to the cuts from before each", () => {
    const journey = three();
    const states = [cuts(journey)];
    for (const id of ["b", "c", "a"]) {
      correct(journey, id);
      states.push(cuts(journey));
    }
    expect(states[3]).toEqual([{ start: 0, end: 2 }, { start: 5, end: 6 }]);
    for (const [step, id] of [[2, "a"], [1, "c"], [0, "b"]] as const) {
      expect(journey.undo()).toEqual(OK);
      expect(cuts(journey)).toEqual(states[step]);
      expect(statuses(journey)[id]).toBe("open");
      expect(journey.snapshot()).toMatchObject({ phase: step ? "corrected" : "reviewing", canUndo: step > 0, selectedId: "a" });
    }
    expect(refusal(journey, (j) => j.undo())).toBe("nothing-to-undo");
  });
  it("forgets what was undone: the next undo goes on with the older corrections", () => {
    const journey = three();
    correct(journey, "a", "b");
    journey.undo();
    correct(journey, "c");
    journey.undo();
    expect(statuses(journey)).toEqual({ a: "applied", b: "open", c: "open" });
    journey.undo();
    expect(statuses(journey)).toEqual({ a: "open", b: "open", c: "open" });
    expect(refusal(journey, (j) => j.undo())).toBe("nothing-to-undo");
  });
  it("closes an open preview, but not when there is nothing to undo", () => {
    const journey = three();
    journey.previewCorrection("a");
    expect(refusal(journey, (j) => j.undo())).toBe("nothing-to-undo");
    expect(journey.snapshot().phase).toBe("previewing");
    journey.applyPreview();
    journey.previewCorrection("b");
    journey.undo();
    expect(journey.snapshot()).toMatchObject({ phase: "reviewing", selectedId: "b", preview: null });
  });
  it("is not affected by dismissing and restoring", () => {
    const journey = three();
    correct(journey, "a");
    journey.dismiss("b");
    journey.restoreFinding("b");
    journey.dismiss("c");
    journey.undo();
    expect(statuses(journey)).toEqual({ a: "open", b: "open", c: "dismissed" });
    expect(journey.snapshot().canUndo).toBe(false);
  });
});

describe("dismiss and restoreFinding", () => {
  const two = () => scanned(finding("a", "gap", 0, 1), finding("b", "gap", 2, 3));

  it("set a finding aside, with its selection and preview, and bring it back without them", () => {
    const journey = two();
    journey.previewCorrection("a");
    expect(journey.dismiss("a")).toEqual(OK);
    expect(journey.snapshot()).toMatchObject({ phase: "reviewing", selectedId: null, preview: null, summary: { open: 1, dismissed: 1, applied: 0 } });
    expect(journey.restoreFinding("a")).toEqual(OK);
    expect(journey.snapshot()).toMatchObject({ phase: "reviewing", selectedId: null, preview: null, summary: { open: 2, dismissed: 0, applied: 0 } });
  });
  it("leave the selection and preview of another finding alone", () => {
    const journey = two();
    journey.previewCorrection("a");
    journey.dismiss("b");
    journey.restoreFinding("b");
    expect(journey.snapshot()).toMatchObject({ phase: "previewing", selectedId: "a", preview: { findingId: "a" } });
    journey.select("b");
    journey.dismiss("b");
    expect(journey.snapshot()).toMatchObject({ phase: "previewing", selectedId: null, preview: { findingId: "a" } });
  });
  it("do nothing to a finding that is already as asked", () => {
    const journey = two();
    journey.dismiss("a");
    correct(journey, "b");
    const before = journey.snapshot();
    expect(journey.dismiss("a")).toEqual(OK);
    expect(journey.restoreFinding("b")).toEqual(OK); // applied, and stays so
    expect(journey.snapshot()).toEqual(before);
    journey.undo();
    expect(journey.restoreFinding("b")).toEqual(OK);
    expect(statuses(journey)).toEqual({ a: "dismissed", b: "open" });
  });
  it("refuse unknown findings, and dismiss refuses an applied one", () => {
    const journey = two();
    correct(journey, "a");
    expect(refusal(journey, (j) => j.dismiss("c"))).toBe("unknown-finding");
    expect(refusal(journey, (j) => j.restoreFinding("c"))).toBe("unknown-finding");
    expect(refusal(journey, (j) => j.dismiss("a"))).toBe("not-open");
  });
});

describe("rescan", () => {
  const [a, b, c, d] = ["a", "b", "c", "d"].map((id, i) => finding(id, "gap", 10 * i, 10 * i + 2)) as [Finding, Finding, Finding, Finding];

  it("keeps the status of findings still there, with their new data and in their new order", () => {
    const journey = scanned(a, b, c);
    correct(journey, "a");
    journey.dismiss("b");
    const moved = { ...b, category: "noise", interval: { startSeconds: 11, endSeconds: 12 }, severity: "low" };
    expect(journey.rescan([d, moved, a], 2)).toEqual(OK);
    expect(journey.snapshot()).toStrictEqual({
      phase: "corrected", revision: 2, scanCount: 2, selectedId: null,
      findings: [{ ...d, status: "open" }, { ...moved, status: "dismissed" }, { ...a, status: "applied" }],
      edits: { cuts: [{ start: 0.15, end: 1.85 }] }, preview: null, canUndo: true, summary: { open: 1, dismissed: 1, applied: 1 },
    });
  });
  it("opens a finding again that was gone for a while", () => {
    const journey = scanned(a, b);
    journey.dismiss("a");
    journey.rescan([b], 1);
    journey.rescan([a, b], 1);
    expect(statuses(journey)).toEqual({ a: "open", b: "open" });
  });
  it("keeps a preview only for the same revision and while its finding is there", () => {
    const previewing = () => { const journey = scanned(a, b); journey.previewCorrection("a"); return journey; };
    const { preview } = previewing().snapshot();

    const same = previewing();
    same.rescan([b, a], 1);
    expect(same.snapshot()).toMatchObject({ phase: "previewing", selectedId: "a", preview });

    const changed = previewing();
    changed.rescan([b, a], "1");
    expect(changed.snapshot()).toMatchObject({ phase: "reviewing", revision: "1", selectedId: "a", preview: null });

    const gone = previewing();
    gone.rescan([b], 1);
    expect(gone.snapshot()).toMatchObject({ phase: "reviewing", selectedId: null, preview: null });
  });
  it("keeps the selection only while its finding is open", () => {
    const journey = scanned(a, b);
    journey.select("b");
    journey.rescan([a, b], 2);
    expect(journey.snapshot().selectedId).toBe("b");
    correct(journey, "b");
    expect(journey.snapshot().selectedId).toBe("b");
    journey.rescan([a, b], 2);
    expect(journey.snapshot().selectedId).toBeNull();
  });
  it("goes back to reviewing when the corrected finding is gone, with its cut still made and still to be undone", () => {
    const journey = scanned(a, b);
    correct(journey, "a");
    journey.rescan([b], 2);
    expect(journey.snapshot()).toMatchObject({ phase: "reviewing", edits: { cuts: [{ start: 0.15, end: 1.85 }] }, canUndo: true });
    expect(journey.undo()).toEqual(OK);
    expect(journey.snapshot()).toMatchObject({ phase: "reviewing", findings: [{ id: "b", status: "open" }], edits: { cuts: [] }, canUndo: false });
  });
  it("leaves every correction to be undone, whatever has become of its finding", () => {
    const journey = scanned(a, b, c);
    correct(journey, "a", "b", "c");
    journey.rescan([b, c], 2);
    journey.rescan([a, b], 3); // c is gone; a was gone and is open again
    journey.dismiss("a");
    expect(cuts(journey)).toHaveLength(3);
    journey.undo();
    expect(cuts(journey)).toEqual([{ start: 0.15, end: 1.85 }, { start: 10.15, end: 11.85 }]);
    expect(statuses(journey)).toEqual({ a: "dismissed", b: "applied" });
    journey.undo();
    expect(statuses(journey)).toEqual({ a: "dismissed", b: "open" });
    journey.undo();
    expect(statuses(journey)).toEqual({ a: "dismissed", b: "open" }); // dismissed since, so not reopened
    expect(journey.snapshot()).toMatchObject({ phase: "reviewing", edits: { cuts: [] }, canUndo: false });
  });
});

describe("what goes in and out", () => {
  it("are copies: changing them does not change the journey", () => {
    const tagged = () => [{ ...finding("a", "gap", 0, 2), tags: ["x"] }, finding("b", "gap", 5, 7)];
    const input = tagged();
    const journey = scanned(...input);
    const spoil = (findings: Finding[]) => { findings[0]!.interval.endSeconds = 99; (findings[0] as { tags?: string[] }).tags!.push("y"); findings.pop(); };
    spoil(input);
    correct(journey, "b");
    const result = journey.previewCorrection("a");
    const expected = {
      findings: [{ ...tagged()[0], status: "open" }, { ...tagged()[1], status: "applied" }], edits: { cuts: [{ start: 5.15, end: 6.85 }] },
      preview: { findingId: "a", proposedCuts: [{ start: 0.15, end: 1.85 }] }, summary: { open: 1, dismissed: 0, applied: 1 },
    };
    expect(journey.snapshot()).toMatchObject(expected);

    if (result.ok) { result.preview.proposedCuts[0]!.end = 99; result.preview.findingId = "b"; }
    const snapshot = journey.snapshot();
    spoil(snapshot.findings);
    snapshot.edits.cuts[0]!.start = 0;
    snapshot.preview!.proposedCuts.length = 0;
    snapshot.summary.open = 99;
    expect(journey.snapshot()).toMatchObject(expected);

    const again = tagged();
    journey.rescan(again, 1);
    spoil(again);
    expect(journey.snapshot()).toMatchObject(expected);
  });
});
