import { beforeEach, describe, expect, it } from "vitest";
import type { Cut, Word } from "../api/types";
import sampleTranscript from "../mock/sample-transcript.json";
import { LONG_PAUSE, PAUSE_SHORT, findPauses, stateFromEdits } from "../transcript/cuts";
import { JOURNEY_GAP_KEEP_SECONDS, ReviewJourney, type Finding, type Outcome } from "./reviewJourney";

const f = (id: string, category: string, startSeconds: number, endSeconds: number, more: object = {}): Finding =>
  ({ id, category, interval: { startSeconds, endSeconds }, ...more });
const gap = f("gap", "long-gap", 10, 12);
const take = f("take", "repeated-phrase", 20, 23);
const clip = f("clip", "clipping", 30, 31);

let journey: ReviewJourney;
beforeEach(() => { journey = new ReviewJourney(); });

const statuses = () => Object.fromEntries(journey.snapshot().findings.map((finding) => [finding.id, finding.status]));
const cuts = () => journey.snapshot().edits.cuts;
/** Expects a step to have worked. */
const ok = (outcome: Outcome) => expect(outcome).toMatchObject({ ok: true });
/** Expects a step to be refused with this reason and some guidance, and to change nothing. */
const refused = (reason: string, act: () => Outcome) => {
  const before = journey.snapshot();
  expect(act()).toEqual({ ok: false, reason, guidance: expect.stringMatching(/\w/) });
  expect(journey.snapshot()).toEqual(before);
};
const apply = (id: string) => { ok(journey.previewCorrection(id)); ok(journey.applyPreview()); };

describe("the mock recording's review", () => {
  // What a scan of the sample would report: its pauses over a second, the false start in "The trick is
  // not, the trick is not expensive gear" and, for something cutting cannot fix, a hum.
  const words = sampleTranscript.words as Word[];
  const pauses = findPauses(words, LONG_PAUSE).map(({ after, start, end }) => f(`pause-${after}`, "long-gap", start, end));
  const falseStart = f("false-start", "repeated-phrase", words[23]!.start, words[27]!.start);
  const hum = f("hum", "hum", 0, 43);

  it("goes from scan through review, correction and undo to a rescan", () => {
    // Scan.
    expect(pauses.map((p) => p.id)).toEqual(["pause-22", "pause-41", "pause-66"]);
    ok(journey.scan([hum, ...pauses, falseStart], 2));
    expect(journey.snapshot()).toMatchObject({ phase: "reviewing", revision: 2, scanCount: 1, summary: { open: 5, dismissed: 0, applied: 0 } });

    // Review: cutting cannot fix the hum, so it is set aside.
    refused("needs-fresh-audio", () => journey.previewCorrection("hum"));
    ok(journey.dismiss("hum"));

    // Correct a pause and the false start. The editor reads the cuts as just that.
    ok(journey.select("pause-22"));
    ok(journey.previewCorrection());
    expect(journey.snapshot()).toMatchObject({ phase: "previewing", preview: { findingId: "pause-22", kind: "trim-gap" }, edits: { cuts: [] } });
    ok(journey.applyPreview());
    apply("false-start");
    expect(journey.snapshot()).toMatchObject({ phase: "corrected", canUndo: true, summary: { open: 2, dismissed: 1, applied: 2 } });
    const edited = stateFromEdits(words, { cuts: cuts() });
    expect([...edited.pauses]).toEqual([[22, PAUSE_SHORT]]);
    expect([...edited.deleted].map((i) => words[i]!.text)).toEqual(["The", "trick", "is", "not,"]);
    expect(edited.manual).toEqual([]);

    // Undo the false start: only the pause stays shortened.
    ok(journey.undo());
    expect(statuses()).toEqual({ hum: "dismissed", "pause-22": "applied", "pause-41": "open", "pause-66": "open", "false-start": "open" });
    expect(stateFromEdits(words, { cuts: cuts() }).deleted.size).toBe(0);

    // Rescan a new version, which no longer has one pause and has something new.
    const click = f("click", "click", 5, 5.01);
    ok(journey.rescan([click, falseStart, hum, pauses[0]!, pauses[2]!], 3));
    expect(journey.snapshot()).toMatchObject({ phase: "corrected", revision: 3, scanCount: 2, canUndo: true, summary: { open: 3, dismissed: 1, applied: 1 } });
    expect(Object.entries(statuses())).toEqual([["click", "open"], ["false-start", "open"], ["hum", "dismissed"], ["pause-22", "applied"], ["pause-66", "open"]]);
    ok(journey.undo());
    expect(journey.snapshot()).toMatchObject({ phase: "reviewing", edits: { cuts: [] }, canUndo: false, summary: { open: 4, dismissed: 1, applied: 0 } });
  });
});

describe("a scan", () => {
  it("starts the review with every finding open", () => {
    expect(journey.snapshot()).toStrictEqual({
      phase: "idle", revision: null, scanCount: 0, selectedId: null, findings: [], edits: { cuts: [] }, preview: null, canUndo: false,
      summary: { open: 0, dismissed: 0, applied: 0 },
    });
    expect(journey.scan([gap, take], "r1")).toEqual({ ok: true });
    expect(journey.snapshot()).toStrictEqual({
      phase: "reviewing", revision: "r1", scanCount: 1, selectedId: null, findings: [{ ...gap, status: "open" }, { ...take, status: "open" }],
      edits: { cuts: [] }, preview: null, canUndo: false, summary: { open: 2, dismissed: 0, applied: 0 },
    });
  });
  it("may find nothing", () => {
    ok(journey.scan([], 0));
    expect(journey.snapshot()).toMatchObject({ phase: "reviewing", revision: 0, scanCount: 1, findings: [] });
  });
  it("only comes first once", () => {
    refused("not-scanned", () => journey.rescan([gap], 1));
    ok(journey.scan([gap], 1));
    refused("already-scanned", () => journey.scan([take], 2));
  });
  it("needs findings with ids of their own and real intervals, and so does a rescan", () => {
    const bad: unknown[] = [
      [gap, { ...take, id: gap.id }], [{ ...gap, id: "" }], [{ ...gap, id: undefined }],
      [f("a", "gap", 5, 5)], [f("a", "gap", 6, 5)], [f("a", "gap", -0.1, 5)], [f("a", "gap", NaN, 5)], [f("a", "gap", 5, NaN)], [f("a", "gap", 5, Infinity)],
      [gap, { id: "a", category: "gap" }], [{ ...gap, interval: { startSeconds: "1", endSeconds: "2" } }], [null], undefined,
    ];
    for (const findings of bad) refused("invalid-findings", () => journey.scan(findings as Finding[], 1));
    ok(journey.scan([gap, take], 1)); // a refused scan does not count as the first
    ok(journey.previewCorrection("gap"));
    for (const findings of bad) refused("invalid-findings", () => journey.rescan(findings as Finding[], 2));
    ok(journey.rescan([f("a", "gap", 0, 0.001)], 2));
  });
  it("keeps the findings' order and whatever else they say, except a status", () => {
    const findings = [
      f("10", "gap", 50, 52, { severity: "high", evidence: { rms: [-61, -60] } }), f("2", "gap", 5, 7, { status: "applied" }), f("1", "clipping", 5, 6, { severity: 3 }),
    ];
    ok(journey.scan(findings, 1));
    expect(journey.snapshot().findings).toEqual(findings.map((finding) => ({ ...finding, status: "open" })));
    apply("2");
    ok(journey.dismiss("10"));
    ok(journey.restoreFinding("10"));
    ok(journey.undo());
    expect(journey.snapshot().findings.map((finding) => finding.id)).toEqual(["10", "2", "1"]);
  });
});

describe("selecting", () => {
  beforeEach(() => ok(journey.scan([gap, take, clip], 1)));

  it("only selects", () => {
    expect(journey.select("clip")).toEqual({ ok: true });
    expect(journey.snapshot()).toMatchObject({ selectedId: "clip", preview: null, phase: "reviewing" });
    ok(journey.previewCorrection("gap"));
    ok(journey.select("take")); // the preview stays on the other finding
    expect(journey.snapshot()).toMatchObject({ selectedId: "take", preview: { findingId: "gap" }, phase: "previewing" });
  });
  it("needs an open finding", () => {
    ok(journey.dismiss("clip"));
    apply("gap");
    refused("unknown-finding", () => journey.select("nope"));
    refused("not-open", () => journey.select("clip"));
    refused("not-open", () => journey.select("gap"));
  });
});

describe("previewing", () => {
  it("trims a silence to 0.3 s, keeping half on either side", () => {
    expect(JOURNEY_GAP_KEEP_SECONDS).toBe(0.3);
    ok(journey.scan([f("a", "silence", 10, 12), f("b", "gap", 10, 12), f("c", "long-gap", 10, 12)], 1));
    for (const id of ["a", "b", "c"]) {
      const outcome = journey.previewCorrection(id);
      expect(outcome).toEqual({ ok: true, preview: {
        findingId: id, kind: "trim-gap", proposedCuts: [{ start: 10.15, end: 11.85 }], resultingCutSeconds: expect.closeTo(1.7) } });
      expect(journey.snapshot()).toMatchObject({ phase: "previewing", selectedId: id, edits: { cuts: [] } });
    }
  });
  it("has nothing to trim from 0.3 s or less, wherever it is", () => {
    // In binary many of these come out a hair longer than 0.3 s.
    ok(journey.scan(Array.from({ length: 60 }, (_, i) => f(`g${i}`, "gap", i / 10, (i + 3) / 10)), 1));
    for (let i = 0; i < 60; i++) refused("nothing-to-trim", () => journey.previewCorrection(`g${i}`));
    ok(journey.rescan([f("short", "silence", 5, 5.1), f("just-over", "silence", 5, 5.301)], 1));
    refused("nothing-to-trim", () => journey.previewCorrection("short"));
    expect(journey.previewCorrection("just-over")).toMatchObject({ ok: true, preview: { resultingCutSeconds: expect.closeTo(0.001, 6) } });
  });
  it("cuts a repeated passage out whole", () => {
    ok(journey.scan([take, f("again", "repetition", 40, 40.2)], 1));
    expect(journey.previewCorrection("take")).toEqual({ ok: true, preview: {
      findingId: "take", kind: "cut-passage", proposedCuts: [{ start: 20, end: 23 }], resultingCutSeconds: 3 } });
    expect(journey.previewCorrection("again")).toMatchObject({ preview: { kind: "cut-passage", proposedCuts: [{ start: 40, end: 40.2 }] } });
  });
  it("asks for fresh audio for anything else, going by the exact category", () => {
    const others = ["clipping", "Silence", "gaps", "", "constructor", "__proto__"];
    ok(journey.scan(others.map((category, i) => f(`x${i}`, category, 1, 5)), 1));
    others.forEach((_, i) => refused("needs-fresh-audio", () => journey.previewCorrection(`x${i}`)));
    expect(journey.previewCorrection("x0")).toMatchObject({ guidance: expect.stringMatching(/re-record/i) });
  });
  it("goes by the selection unless told which", () => {
    ok(journey.scan([gap, take], 1));
    refused("no-selection", () => journey.previewCorrection());
    ok(journey.select("take"));
    expect(journey.previewCorrection()).toMatchObject({ preview: { findingId: "take" } });
    expect(journey.previewCorrection("gap")).toMatchObject({ preview: { findingId: "gap" } }); // replaces it
    expect(journey.snapshot()).toMatchObject({ selectedId: "gap", preview: { findingId: "gap", kind: "trim-gap" } });
  });
  it("leaves the preview there is, the selection and the edits alone when refused", () => {
    ok(journey.scan([gap, take, clip, f("short", "gap", 50, 50.2), f("b", "gap", 60, 62)], 1));
    apply("take");
    ok(journey.dismiss("b"));
    ok(journey.previewCorrection("gap"));
    refused("needs-fresh-audio", () => journey.previewCorrection("clip"));
    refused("nothing-to-trim", () => journey.previewCorrection("short"));
    refused("unknown-finding", () => journey.previewCorrection("nope"));
    refused("unknown-finding", () => journey.previewCorrection(""));
    refused("not-open", () => journey.previewCorrection("take"));
    refused("not-open", () => journey.previewCorrection("b"));
    expect(journey.snapshot()).toMatchObject({ phase: "previewing", selectedId: "gap", preview: { findingId: "gap" } });
  });
});

describe("applying", () => {
  it("cuts what was previewed and keeps the selection", () => {
    ok(journey.scan([gap, take], 1));
    refused("no-preview", () => journey.applyPreview());
    ok(journey.previewCorrection("take"));
    ok(journey.select("gap"));
    expect(journey.applyPreview()).toEqual({ ok: true });
    expect(journey.snapshot()).toMatchObject({ phase: "corrected", selectedId: "gap", preview: null, canUndo: true, edits: { cuts: [{ start: 20, end: 23 }] } });
    expect(statuses()).toEqual({ gap: "open", take: "applied" });
    refused("no-preview", () => journey.applyPreview());
    apply("gap");
    refused("not-open", () => journey.previewCorrection()); // still selected, but no longer open
  });
  it("keeps cuts sorted and joins the ones that overlap or touch", () => {
    ok(journey.scan([f("late", "repetition", 30, 32), f("early", "repetition", 1, 2), f("touching", "repetition", 2, 3), f("inside", "repetition", 30.5, 31),
      f("across", "repetition", 2.5, 31), f("near", "repetition", 32.0001, 33)], 1));
    apply("late");
    apply("early");
    expect(cuts()).toStrictEqual([{ start: 1, end: 2 }, { start: 30, end: 32 }]);
    apply("touching");
    apply("inside");
    apply("near"); // a tenth of a millisecond is left in between
    expect(cuts()).toStrictEqual([{ start: 1, end: 3 }, { start: 30, end: 32 }, { start: 32.0001, end: 33 }]);
    apply("across");
    expect(cuts()).toStrictEqual([{ start: 1, end: 32 }, { start: 32.0001, end: 33 }]);
  });
  it("joins cuts that touch in decimals though not in binary", () => {
    expect(5.3 - 0.15).toBeLessThan(5.15);
    ok(journey.scan([f("a", "gap", 4, 5.3), f("b", "repetition", 5.15, 6)], 1));
    apply("a");
    apply("b");
    expect(cuts()).toEqual([{ start: 4.15, end: 6 }]);
  });
});

describe("undoing", () => {
  const [a, b, c] = [f("a", "repetition", 1, 3), f("b", "repetition", 2, 5), f("c", "repetition", 8, 9)];

  it("takes corrections back one by one, latest first, to the exact cuts before each", () => {
    ok(journey.scan([a, b, c], 1));
    refused("nothing-to-undo", () => journey.undo());
    apply("a");
    apply("c");
    apply("b"); // joins a's cut
    expect(cuts()).toEqual([{ start: 1, end: 5 }, { start: 8, end: 9 }]);
    expect(journey.undo()).toEqual({ ok: true });
    expect(cuts()).toEqual([{ start: 1, end: 3 }, { start: 8, end: 9 }]);
    expect(journey.snapshot()).toMatchObject({ phase: "corrected", canUndo: true, selectedId: "b" });
    expect(statuses()).toEqual({ a: "applied", b: "open", c: "applied" });
    ok(journey.undo());
    expect(cuts()).toEqual([{ start: 1, end: 3 }]);
    ok(journey.undo());
    expect(journey.snapshot()).toMatchObject({ phase: "reviewing", canUndo: false, edits: { cuts: [] }, summary: { open: 3, applied: 0 } });
    refused("nothing-to-undo", () => journey.undo());
  });
  it("goes back any number of steps", () => {
    ok(journey.scan(Array.from({ length: 300 }, (_, i) => f(`r${i}`, "repetition", i, i + 0.5)), 1));
    for (let i = 0; i < 300; i++) apply(`r${i}`);
    for (let i = 300; i > 0; i--) { expect(cuts()).toHaveLength(i); ok(journey.undo()); }
    refused("nothing-to-undo", () => journey.undo());
  });
  it("does not bring undone corrections back after a new one", () => {
    ok(journey.scan([a, b, c], 1));
    apply("a");
    apply("b");
    ok(journey.undo());
    apply("c");
    ok(journey.undo());
    expect(cuts()).toEqual([{ start: 1, end: 3 }]);
    ok(journey.undo());
    expect(cuts()).toEqual([]);
    refused("nothing-to-undo", () => journey.undo());
    apply("b"); // applying it again is a new correction
    expect(cuts()).toEqual([{ start: 2, end: 5 }]);
  });
  it("closes an open preview, unless there is nothing to undo", () => {
    ok(journey.scan([a, b], 1));
    ok(journey.previewCorrection("a"));
    refused("nothing-to-undo", () => journey.undo());
    ok(journey.applyPreview());
    ok(journey.previewCorrection("b"));
    ok(journey.undo());
    expect(journey.snapshot()).toMatchObject({ phase: "reviewing", preview: null, selectedId: "b" });
  });
});

describe("dismissing and restoring", () => {
  beforeEach(() => ok(journey.scan([gap, take, clip], 1)));

  it("sets a finding aside with its preview and selection, and brings it back without them", () => {
    ok(journey.previewCorrection("gap"));
    expect(journey.dismiss("gap")).toEqual({ ok: true });
    expect(journey.snapshot()).toMatchObject({ phase: "reviewing", preview: null, selectedId: null, summary: { open: 2, dismissed: 1, applied: 0 } });
    refused("not-open", () => journey.previewCorrection("gap"));
    expect(journey.restoreFinding("gap")).toEqual({ ok: true });
    expect(journey.snapshot()).toMatchObject({ phase: "reviewing", preview: null, selectedId: null, summary: { open: 3, dismissed: 0 } });
    ok(journey.previewCorrection("gap"));
  });
  it("leaves another finding's preview and selection alone", () => {
    ok(journey.previewCorrection("gap"));
    ok(journey.dismiss("clip"));
    expect(journey.snapshot()).toMatchObject({ phase: "previewing", preview: { findingId: "gap" }, selectedId: "gap" });
    ok(journey.select("take"));
    ok(journey.dismiss("gap"));
    expect(journey.snapshot()).toMatchObject({ phase: "reviewing", preview: null, selectedId: "take" });
  });
  it("does nothing the second time, or to a finding that was not dismissed", () => {
    apply("take");
    ok(journey.dismiss("clip"));
    ok(journey.previewCorrection("gap"));
    const before = journey.snapshot();
    ok(journey.dismiss("clip"));
    ok(journey.restoreFinding("gap"));
    ok(journey.restoreFinding("take"));
    expect(journey.snapshot()).toEqual(before);
  });
  it("needs a finding there is, and not an applied one to dismiss", () => {
    apply("gap");
    refused("not-open", () => journey.dismiss("gap"));
    refused("unknown-finding", () => journey.dismiss("nope"));
    refused("unknown-finding", () => journey.restoreFinding("nope"));
  });
  it("is not an undo step", () => {
    apply("gap");
    ok(journey.dismiss("take"));
    ok(journey.undo());
    expect(statuses()).toEqual({ gap: "open", take: "dismissed", clip: "open" });
    refused("nothing-to-undo", () => journey.undo());
  });
});

describe("rescanning", () => {
  beforeEach(() => ok(journey.scan([gap, take, clip], 1)));

  it("keeps decisions on findings still there, in the new order and with the new data", () => {
    apply("gap");
    ok(journey.dismiss("clip"));
    const again = [f("new", "gap", 1, 2), { ...clip, severity: "low" }, f("gap", "silence", 10.5, 12)];
    expect(journey.rescan(again, 2)).toEqual({ ok: true });
    expect(journey.snapshot()).toMatchObject({ revision: 2, scanCount: 2, edits: { cuts: [{ start: 10.15, end: 11.85 }] }, canUndo: true });
    expect(journey.snapshot().findings).toEqual([{ ...again[0], status: "open" }, { ...again[1], status: "dismissed" }, { ...again[2], status: "applied" }]);
  });
  it("forgets a finding that is gone: it is new if it comes back", () => {
    apply("gap");
    ok(journey.dismiss("clip"));
    ok(journey.rescan([take], 1));
    expect(journey.snapshot()).toMatchObject({ phase: "reviewing", edits: { cuts: [{ start: 10.15, end: 11.85 }] }, canUndo: true });
    ok(journey.rescan([gap, take, clip], 1));
    expect(statuses()).toEqual({ gap: "open", take: "open", clip: "open" });
  });
  it("keeps a preview on the same revision only, and only while its finding is there", () => {
    ok(journey.previewCorrection("gap"));
    const { preview } = journey.snapshot();
    ok(journey.rescan([clip, gap], 1));
    expect(journey.snapshot()).toMatchObject({ phase: "previewing", preview, selectedId: "gap" });
    ok(journey.rescan([clip, gap], "1")); // another revision: strictly not the same
    expect(journey.snapshot()).toMatchObject({ phase: "reviewing", preview: null, selectedId: "gap" });
    ok(journey.previewCorrection());
    ok(journey.rescan([clip], "1"));
    expect(journey.snapshot()).toMatchObject({ phase: "reviewing", preview: null, selectedId: null });
  });
  it("keeps the selection only on an open finding", () => {
    ok(journey.select("clip"));
    ok(journey.rescan([clip, gap], 2));
    expect(journey.snapshot().selectedId).toBe("clip");
    apply("gap");
    expect(journey.snapshot().selectedId).toBe("gap");
    ok(journey.rescan([clip, gap], 2));
    expect(journey.snapshot().selectedId).toBeNull();
  });
  it("leaves undo as it was, whether the finding is still there or not", () => {
    apply("take");
    apply("gap");
    ok(journey.rescan([gap], 2));
    ok(journey.undo());
    expect(journey.snapshot()).toMatchObject({ phase: "reviewing", edits: { cuts: [{ start: 20, end: 23 }] }, canUndo: true });
    expect(statuses()).toEqual({ gap: "open" });
    ok(journey.undo());
    expect(journey.snapshot()).toMatchObject({ phase: "reviewing", edits: { cuts: [] }, canUndo: false });
  });
  it("lets undo reopen only what is applied", () => {
    apply("gap");
    ok(journey.rescan([take], 1));
    ok(journey.rescan([gap, take], 1)); // back as a new finding
    ok(journey.dismiss("gap"));
    ok(journey.undo());
    expect(statuses()).toEqual({ gap: "dismissed", take: "open" });
  });
});

describe("a snapshot", () => {
  it("is a copy, as are the findings taken in and the previews handed out", () => {
    const findings = [f("gap", "gap", 10, 12, { evidence: { rms: [-60] } }), f("take", "repetition", 20, 23)];
    ok(journey.scan(findings, 1));
    apply("take");
    const outcome = journey.previewCorrection("gap");
    const before = journey.snapshot();

    findings[0]!.interval.endSeconds = 99;
    findings.pop();
    if (outcome.ok) outcome.preview.proposedCuts[0]!.start = 0;
    const scribbled = journey.snapshot();
    Object.assign(scribbled.findings[0]!, { status: "applied", id: "x" }).interval.startSeconds = 0;
    (scribbled.findings[0] as unknown as { evidence: { rms: number[] } }).evidence.rms.push(0);
    scribbled.edits.cuts[0]!.end = 99;
    scribbled.edits.cuts.push({ start: 200, end: 300 });
    scribbled.preview!.proposedCuts.length = 0;
    scribbled.summary.open = 99;

    expect(journey.snapshot()).toEqual(before);
    ok(journey.applyPreview());
    expect(cuts()).toEqual([{ start: 10.15, end: 11.85 }, { start: 20, end: 23 }]);
  });
});

it("holds together through any sequence of steps", () => {
  let seed = 11;
  const random = (n: number) => Math.floor(((seed = (seed * 16807) % 2147483647) / 2147483647) * n);
  const pool = Array.from({ length: 12 }, (_, i) => f(`f${i}`, ["gap", "repetition", "clipping"][i % 3]!, (i * 7) % 20, ((i * 7) % 20) + 0.3 + (i % 5)));
  const some = () => pool.filter(() => random(3)).sort(() => random(3) - 1);
  const id = () => `f${random(13)}`; // f12 is never there
  const applyIt = () => journey.applyPreview();
  const undoIt = () => journey.undo();
  const steps: (() => Outcome)[] = [
    () => journey.rescan(some(), random(2)), () => journey.select(id()), () => journey.previewCorrection(id()), () => journey.previewCorrection(),
    applyIt, applyIt, undoIt, () => journey.dismiss(id()), () => journey.restoreFinding(id()),
  ];
  for (let n = 0; n < 40; n++) {
    journey = new ReviewJourney();
    ok(journey.scan(some(), 0));
    const undoTo: Cut[][] = []; // the cuts before each correction not undone yet
    for (let k = 0; k < 120; k++) {
      const step = steps[random(steps.length)]!;
      const before = journey.snapshot();
      const outcome = step();
      const now = journey.snapshot();
      if (!outcome.ok) expect(now).toEqual(before);
      else if (step === applyIt) undoTo.push(before.edits.cuts);
      else expect(now.edits.cuts).toEqual(step === undoIt ? undoTo.pop() : before.edits.cuts);

      expect(now.canUndo).toBe(undoTo.length > 0);
      now.edits.cuts.forEach((cut, i, all) => {
        expect(cut.end).toBeGreaterThan(cut.start);
        if (i) expect(cut.start).toBeGreaterThan(all[i - 1]!.end);
      });
      const status = (finding: string | undefined) => now.findings.find((x) => x.id === finding)?.status;
      if (now.preview) expect(status(now.preview.findingId)).toBe("open");
      if (now.selectedId !== null) expect(["open", "applied"]).toContain(status(now.selectedId));
      expect(now.phase).toBe(now.preview ? "previewing" : now.summary.applied ? "corrected" : "reviewing");
      expect(now.summary.open + now.summary.dismissed + now.summary.applied).toBe(now.findings.length);
    }
  }
});
