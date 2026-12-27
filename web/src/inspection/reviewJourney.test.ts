// The review journey: once from scan to rescan in mock mode, then one rule at a time.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Cut, Suggestion, Word } from "../api/types";
import { createMockApi } from "../mock/mockServices";
import { LONG_PAUSE, deletedFromCuts, editsDigest, findPauses, stateFromEdits, toEditedTime } from "../transcript/cuts";
import { JOURNEY_GAP_KEEP_SECONDS, ReviewJourney, type JourneyFinding, type RefusalReason } from "./reviewJourney";

const finding = (id: string, category: string, startSeconds: number, endSeconds: number): JourneyFinding =>
  ({ id, category, interval: { startSeconds, endSeconds } });

/**
 * A stand-in for the detectors, which mock mode does not have: the pauses that still play for over
 * LONG_PAUSE and the false start mock proofreading suggests, both measured after the cuts.
 */
function detect(words: readonly Word[], suggestions: readonly Suggestion[], cuts: readonly Cut[]): JourneyFinding[] {
  const plays = ({ start, end }: Cut) => toEditedTime(cuts, end) - toEditedTime(cuts, start);
  return [
    ...findPauses(words, LONG_PAUSE).filter((pause) => plays(pause) > LONG_PAUSE)
      .map(({ start, end }) => finding(`gap:${start}`, "long-gap", start, end)),
    ...suggestions.filter((s) => s.kind === "false_start" && plays(s) > 0)
      .map(({ start, end }) => finding(`repeat:${start}`, "repeated-phrase", start, end)),
  ];
}

describe("in mock mode", () => {
  beforeEach(() => {
    const saved = new Map<string, string>();
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => { saved.set(key, value); },
    });
    vi.useFakeTimers(); // the fake API takes a moment to answer
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("scans, reviews, corrects, undoes and rescans the sample recording", async () => {
    const api = createMockApi();
    const answer = async <T>(request: Promise<T>) => { await vi.runAllTimersAsync(); return request; };
    let track = await answer(api.getTrack("t-episode-12"));
    const { words } = await answer(api.getTranscript(track));
    const { suggestions } = await answer(api.getSuggestions(track.trackId));

    const journey = new ReviewJourney();
    const found = () => detect(words, suggestions, track.cuts);
    const revision = () => editsDigest(track.cuts, track.inserts);
    const save = async () => {
      track = await answer(api.saveEdits(track.trackId, { ...journey.snapshot().edits, inserts: track.inserts }));
    };

    // Scan: three pauses of over a second, and a false start.
    expect(journey.scan(found(), revision())).toEqual({ ok: true });
    const first = journey.snapshot();
    expect(first).toMatchObject({ phase: "reviewing", scanCount: 1, summary: { open: 4, dismissed: 0, applied: 0 } });
    const [pause, , meant, repeat] = first.findings.map(({ id }) => id) as [string, string, string, string];

    // Review: one pause is meant to be there, another is not. A preview leaves the edits alone.
    expect(journey.dismiss(meant)).toEqual({ ok: true });
    expect(journey.select(pause)).toEqual({ ok: true });
    expect(journey.previewCorrection()).toMatchObject({ ok: true, preview: { findingId: pause, kind: "trim-gap" } });
    expect(journey.snapshot()).toMatchObject({ phase: "previewing", edits: { cuts: [] } });

    // Correct the pause and the false start, and save. The editor reads the cuts as edits of its own.
    expect(journey.applyPreview()).toEqual({ ok: true });
    expect(journey.previewCorrection(repeat)).toMatchObject({ ok: true, preview: { kind: "cut-passage" } });
    expect(journey.applyPreview()).toEqual({ ok: true });
    await save();
    expect(journey.snapshot()).toMatchObject({ phase: "corrected", summary: { open: 1, dismissed: 1, applied: 2 } });
    const studio = words.findIndex((word) => word.text === "studio.");
    expect([...stateFromEdits(words, track).pauses]).toEqual([[studio, JOURNEY_GAP_KEEP_SECONDS]]);
    const deleted = deletedFromCuts(words, track.cuts);
    expect(words.filter((_, i) => deleted.has(i)).map((word) => word.text).join(" ")).toBe("The trek is not,");

    // Undo: the false start plays again, the pause stays short.
    expect(journey.undo()).toEqual({ ok: true });
    await save();
    expect(deletedFromCuts(words, track.cuts).size).toBe(0);
    expect(track.cuts).toHaveLength(1);

    // Rescan the edited audio: the short pause is not found again, and what was decided stands.
    expect(journey.rescan(found(), revision())).toEqual({ ok: true });
    expect(journey.snapshot()).toMatchObject({
      phase: "reviewing", scanCount: 2, selectedId: repeat, edits: { cuts: track.cuts }, canUndo: true,
      summary: { open: 2, dismissed: 1, applied: 0 },
    });
    expect(journey.snapshot().findings.map(({ id }) => id)).not.toContain(pause);

    // The correction outlived its finding, and undoing it gives the recording back as it was.
    expect(journey.undo()).toEqual({ ok: true });
    await save();
    expect(track.cuts).toEqual([]);
    journey.rescan(found(), revision());
    expect(journey.snapshot()).toMatchObject({
      revision: first.revision, findings: first.findings.map(({ id, interval }) => ({ id, interval })), canUndo: false,
    });
  });
});

const gap = finding("gap", "long-gap", 2, 5);
const repeat = finding("repeat", "repetition", 10, 12);
const clip = finding("clip", "clipping", 65, 68);

function scanned(...findings: JourneyFinding[]): ReviewJourney {
  const journey = new ReviewJourney();
  expect(journey.scan(findings.length ? findings : [gap, repeat, clip], 1)).toEqual({ ok: true });
  return journey;
}
function correct(journey: ReviewJourney, id: string) {
  expect(journey.previewCorrection(id)).toMatchObject({ ok: true });
  expect(journey.applyPreview()).toEqual({ ok: true });
}
/** The call is refused for this reason, says what to do, and changes nothing. */
function refuses(journey: ReviewJourney, reason: RefusalReason, call: (journey: ReviewJourney) => unknown) {
  const before = journey.snapshot();
  expect(call(journey)).toEqual({ ok: false, reason, guidance: expect.stringMatching(/\w/) });
  expect(journey.snapshot()).toEqual(before);
}
const cuts = (journey: ReviewJourney) => journey.snapshot().edits.cuts;
const statuses = (journey: ReviewJourney) => journey.snapshot().findings.map(({ id, status }) => `${id} ${status}`);

describe("scan", () => {
  it("starts from nothing", () => {
    const journey = new ReviewJourney();
    expect(journey.snapshot()).toEqual({
      phase: "idle", revision: null, scanCount: 0, selectedId: null, findings: [], edits: { cuts: [] }, preview: null, canUndo: false,
      summary: { open: 0, dismissed: 0, applied: 0 },
    });
    refuses(journey, "not-scanned", (j) => j.rescan([gap], 1));
    refuses(journey, "unknown-finding", (j) => j.select("gap"));
    refuses(journey, "no-selection", (j) => j.previewCorrection());
    refuses(journey, "no-preview", (j) => j.applyPreview());
    refuses(journey, "nothing-to-undo", (j) => j.undo());
  });

  it("opens the findings in the order given, with all they came with", () => {
    const loud = { ...clip, severity: "high", evidence: { peak: 1 } };
    const journey = scanned(loud, repeat, gap);
    expect(journey.snapshot()).toMatchObject({ phase: "reviewing", revision: 1, scanCount: 1, summary: { open: 3, dismissed: 0, applied: 0 } });
    expect(journey.snapshot().findings).toEqual([{ ...loud, status: "open" }, { ...repeat, status: "open" }, { ...gap, status: "open" }]);
  });

  it("happens once, even when it finds nothing", () => {
    const journey = new ReviewJourney();
    expect(journey.scan([], "cuts-1")).toEqual({ ok: true });
    expect(journey.snapshot()).toMatchObject({ phase: "reviewing", revision: "cuts-1", scanCount: 1, findings: [] });
    refuses(journey, "already-scanned", (j) => j.scan([gap], "cuts-2"));
  });

  it("refuses findings it could not tell apart or place, on a rescan too", () => {
    const unusable: unknown[] = [
      [gap, { ...repeat, id: "gap" }], [{ ...gap, id: "" }], [{ ...gap, id: 7 }], [{ id: "x", category: "gap" }], [null], null,
      ...[[-1, 2], [2, 2], [3, 2], [NaN, 2], [0, Infinity], ["0", 2]]
        .map(([startSeconds, endSeconds]) => [gap, { ...repeat, interval: { startSeconds, endSeconds } }]),
    ];
    const journey = scanned();
    journey.previewCorrection("gap");
    for (const findings of unusable as JourneyFinding[][]) {
      refuses(new ReviewJourney(), "invalid-findings", (j) => j.scan(findings, 1));
      refuses(journey, "invalid-findings", (j) => j.rescan(findings, 2));
    }
  });
});

describe("select and preview", () => {
  it("selects without previewing, and leaves another finding's preview open", () => {
    const journey = scanned();
    expect(journey.select("repeat")).toEqual({ ok: true });
    expect(journey.snapshot()).toMatchObject({ phase: "reviewing", selectedId: "repeat", preview: null });
    journey.previewCorrection("gap");
    journey.select("clip");
    expect(journey.snapshot()).toMatchObject({ phase: "previewing", selectedId: "clip", preview: { findingId: "gap" } });
    expect(journey.applyPreview()).toEqual({ ok: true });
    expect(journey.snapshot()).toMatchObject({ selectedId: "clip", summary: { open: 2, applied: 1 } });
    refuses(journey, "unknown-finding", (j) => j.select("nope"));
    refuses(journey, "not-open", (j) => j.select("gap"));
  });

  it("trims the middle of a gap, leaving 0.3 s", () => {
    const preview = { findingId: "gap", kind: "trim-gap", proposedCuts: [{ start: 2.15, end: 4.85 }], resultingCutSeconds: 2.7 };
    for (const category of ["silence", "gap", "long-gap"]) {
      const journey = scanned({ ...gap, category });
      expect(journey.previewCorrection("gap")).toEqual({ ok: true, preview });
      expect(journey.snapshot()).toMatchObject({ phase: "previewing", selectedId: "gap", preview, edits: { cuts: [] }, canUndo: false });
    }
  });

  it("cuts exactly a repeated passage", () => {
    for (const category of ["repeated-phrase", "repetition"]) {
      expect(scanned({ ...repeat, category }).previewCorrection("repeat")).toEqual(
        { ok: true, preview: { findingId: "repeat", kind: "cut-passage", proposedCuts: [{ start: 10, end: 12 }], resultingCutSeconds: 2 } });
    }
  });

  it("asks for a new recording when editing cannot help", () => {
    for (const category of ["clipping", "noise", "Silence", "constructor"]) {
      refuses(scanned({ ...clip, category }), "needs-fresh-audio", (j) => j.previewCorrection("clip"));
    }
    expect(scanned().previewCorrection("clip")).toHaveProperty("guidance", expect.stringContaining("Re-record the passage from 1:05 to 1:08"));
  });

  it("has nothing to trim in a gap of 0.3 s or less", () => {
    // 1.3 - 1 and 0.4 - 0.1 both come out a hair over 0.3.
    for (const [start, end] of [[0, 0.3], [1, 1.3], [0.1, 0.4], [1, 1.1]] as const) {
      refuses(scanned(finding("g", "gap", start, end)), "nothing-to-trim", (j) => j.previewCorrection("g"));
    }
    expect(scanned(finding("g", "gap", 1, 1.31)).previewCorrection("g")).toMatchObject({ ok: true });
  });

  it("keeps the open preview and the selection when the next one is refused", () => {
    const journey = scanned(gap, repeat, clip, finding("short", "gap", 20, 20.2), finding("done", "repetition", 30, 31));
    correct(journey, "done");
    journey.dismiss("repeat");
    journey.previewCorrection("gap");
    refuses(journey, "needs-fresh-audio", (j) => j.previewCorrection("clip"));
    refuses(journey, "nothing-to-trim", (j) => j.previewCorrection("short"));
    refuses(journey, "unknown-finding", (j) => j.previewCorrection("nope"));
    refuses(journey, "not-open", (j) => j.previewCorrection("repeat"));
    refuses(journey, "not-open", (j) => j.previewCorrection("done"));
    expect(journey.snapshot()).toMatchObject({ phase: "previewing", selectedId: "gap", preview: { findingId: "gap" } });
  });
});

describe("apply and undo", () => {
  it("keeps the cuts sorted, and merges those that overlap or touch", () => {
    const journey = scanned(
      finding("last", "repetition", 20, 22), finding("first", "repetition", 1, 2), finding("touching", "repetition", 2, 3),
      finding("around", "repetition", 19, 21), finding("inside", "repetition", 1.5, 2.5), finding("near", "repetition", 3.01, 4));
    correct(journey, "last");
    correct(journey, "first");
    expect(cuts(journey)).toEqual([{ start: 1, end: 2 }, { start: 20, end: 22 }]);
    correct(journey, "touching");
    expect(cuts(journey)).toEqual([{ start: 1, end: 3 }, { start: 20, end: 22 }]);
    correct(journey, "around");
    correct(journey, "inside");
    expect(cuts(journey)).toEqual([{ start: 1, end: 3 }, { start: 19, end: 22 }]);
    correct(journey, "near");
    expect(cuts(journey)).toEqual([{ start: 1, end: 3 }, { start: 3.01, end: 4 }, { start: 19, end: 22 }]);
  });

  it("undoes newest first, back to the exact cuts before each correction", () => {
    const journey = scanned(finding("a", "repetition", 1, 3), finding("b", "repetition", 2, 5), finding("c", "gap", 8, 9));
    const before = [cuts(journey)];
    for (const id of ["a", "b", "c"]) { correct(journey, id); before.push(cuts(journey)); }
    refuses(journey, "no-preview", (j) => j.applyPreview());
    expect(journey.snapshot()).toMatchObject({ phase: "corrected", canUndo: true, selectedId: "c", summary: { open: 0, applied: 3 } });
    for (const open of [["c"], ["b", "c"], ["a", "b", "c"]]) {
      before.pop();
      expect(journey.undo()).toEqual({ ok: true });
      expect(cuts(journey)).toEqual(before.at(-1));
      expect(journey.snapshot().findings.filter(({ status }) => status === "open").map(({ id }) => id)).toEqual(open);
    }
    expect(journey.snapshot()).toMatchObject({ phase: "reviewing", canUndo: false });
    refuses(journey, "nothing-to-undo", (j) => j.undo());
  });

  it("does not bring back an undone correction", () => {
    const journey = scanned(finding("a", "repetition", 1, 2), finding("b", "repetition", 3, 4), finding("c", "repetition", 5, 6));
    correct(journey, "a");
    correct(journey, "b");
    journey.undo();
    correct(journey, "c");
    expect(cuts(journey)).toEqual([{ start: 1, end: 2 }, { start: 5, end: 6 }]);
    journey.undo(); // c
    journey.undo(); // a
    expect(cuts(journey)).toEqual([]);
    refuses(journey, "nothing-to-undo", (j) => j.undo());
    correct(journey, "b");
    expect(cuts(journey)).toEqual([{ start: 3, end: 4 }]);
  });

  it("closes an open preview with an undo, but not with a refused one", () => {
    const journey = scanned();
    journey.previewCorrection("repeat");
    refuses(journey, "nothing-to-undo", (j) => j.undo());
    correct(journey, "gap");
    journey.previewCorrection("repeat");
    journey.undo();
    expect(journey.snapshot()).toMatchObject({ phase: "reviewing", preview: null, selectedId: "repeat" });
  });
});

describe("dismiss and restore", () => {
  it("takes a finding out of the review and back, with its own preview and selection only", () => {
    const journey = scanned();
    journey.previewCorrection("gap");
    expect(journey.dismiss("repeat")).toEqual({ ok: true });
    expect(journey.snapshot()).toMatchObject({ phase: "previewing", selectedId: "gap", preview: { findingId: "gap" } });
    expect(journey.dismiss("gap")).toEqual({ ok: true });
    expect(journey.dismiss("gap")).toEqual({ ok: true });
    expect(journey.snapshot()).toMatchObject({ phase: "reviewing", selectedId: null, preview: null, summary: { open: 1, dismissed: 2, applied: 0 } });
    refuses(journey, "not-open", (j) => j.select("gap"));
    expect(journey.restoreFinding("gap")).toEqual({ ok: true });
    expect(journey.snapshot()).toMatchObject({ phase: "reviewing", selectedId: null, preview: null, summary: { open: 2, dismissed: 1, applied: 0 } });
  });

  it("leaves an applied correction to undo", () => {
    const journey = scanned();
    correct(journey, "gap");
    const before = journey.snapshot();
    refuses(journey, "not-open", (j) => j.dismiss("gap"));
    expect(journey.restoreFinding("gap")).toEqual({ ok: true });
    expect(journey.restoreFinding("repeat")).toEqual({ ok: true });
    expect(journey.snapshot()).toEqual(before);
    refuses(journey, "unknown-finding", (j) => j.dismiss("nope"));
    refuses(journey, "unknown-finding", (j) => j.restoreFinding("nope"));
  });
});

describe("rescan", () => {
  it("carries over what was decided, and takes everything else from the new scan", () => {
    const journey = scanned();
    correct(journey, "gap");
    journey.dismiss("repeat");
    const moved = { ...gap, interval: { startSeconds: 2.1, endSeconds: 2.4 }, severity: "low" };
    expect(journey.rescan([finding("new", "gap", 30, 32), repeat, moved], 2)).toEqual({ ok: true });
    expect(statuses(journey)).toEqual(["new open", "repeat dismissed", "gap applied"]);
    expect(journey.snapshot()).toMatchObject({ phase: "corrected", revision: 2, scanCount: 2, edits: { cuts: [{ start: 2.15, end: 4.85 }] }, canUndo: true });
    expect(journey.snapshot().findings[2]).toEqual({ ...moved, status: "applied" });
  });

  it("forgets a finding that is gone, so it is open if it comes back", () => {
    const journey = scanned();
    correct(journey, "gap");
    journey.dismiss("repeat");
    journey.rescan([clip], 2);
    expect(journey.snapshot()).toMatchObject({ phase: "reviewing", edits: { cuts: [{ start: 2.15, end: 4.85 }] }, canUndo: true });
    journey.rescan([gap, repeat], 3);
    expect(statuses(journey)).toEqual(["gap open", "repeat open"]);
  });

  it("can still undo what was applied before it", () => {
    for (const [found, status] of [[[gap, repeat], ["gap open", "repeat open"]], [[repeat], ["repeat open"]]] as const) {
      const journey = scanned();
      correct(journey, "gap");
      journey.rescan(found, 2);
      expect(journey.undo()).toEqual({ ok: true });
      expect(cuts(journey)).toEqual([]);
      expect(statuses(journey)).toEqual(status);
    }
    const journey = scanned();
    correct(journey, "gap");
    journey.rescan([repeat], 2);
    journey.rescan([gap, repeat], 3);
    journey.dismiss("gap"); // it came back and was dismissed: that is not the undone correction's to change
    journey.undo();
    expect(statuses(journey)).toEqual(["gap dismissed", "repeat open"]);
  });

  it("keeps a preview for the same revision, while its finding is there", () => {
    const journey = scanned();
    journey.previewCorrection("gap");
    const { preview } = journey.snapshot();
    journey.rescan([repeat, gap], 1);
    expect(journey.snapshot()).toMatchObject({ phase: "previewing", selectedId: "gap", preview });
    journey.rescan([repeat, gap], 2);
    expect(journey.snapshot()).toMatchObject({ phase: "reviewing", selectedId: "gap", preview: null });
    journey.previewCorrection("gap");
    journey.rescan([repeat], 2);
    expect(journey.snapshot()).toMatchObject({ phase: "reviewing", selectedId: null, preview: null });
  });

  it("lets go of a selected finding that is no longer open", () => {
    const journey = scanned();
    correct(journey, "gap");
    expect(journey.snapshot().selectedId).toBe("gap");
    journey.rescan([gap, repeat], 1);
    expect(journey.snapshot().selectedId).toBeNull();
  });
});

it("hands out and takes in copies", () => {
  const given = structuredClone([gap, repeat]);
  const journey = scanned(...given);
  correct(journey, "repeat");
  const result = journey.previewCorrection("gap");
  const before = structuredClone(journey.snapshot());

  given[0]!.interval.endSeconds = 99;
  if (result.ok) result.preview.proposedCuts[0]!.end = 99;
  const snapshot = journey.snapshot();
  snapshot.edits.cuts[0]!.end = 99;
  snapshot.preview!.proposedCuts.length = 0;
  snapshot.findings[0]!.interval.startSeconds = 99;
  snapshot.findings.length = 0;
  expect(journey.snapshot()).toEqual(before);
});
