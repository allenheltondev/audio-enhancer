import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSrt, cuesFor, srtTime, wrap } from "../src/captions.js";
import { activeInserts, cutsDigest, deletedFromCuts, editsDigest, toEditedTime, toReplacedTime, type Replacement } from "../src/edits.js";
import type { Word } from "../src/transcript.js";

const w = (text: string, start: number, end: number, speaker = "spk_0"): Word => ({ text, start, end, confidence: 1, speaker });

test("edits: the copies of the web app's cut rules behave the same", () => {
  const cuts = [{ start: 1, end: 2 }, { start: 5, end: 5.5 }];
  assert.equal(toEditedTime(cuts, 0.5), 0.5);
  assert.equal(toEditedTime(cuts, 1.5), 1, "inside a cut maps to where the cut was");
  assert.equal(toEditedTime(cuts, 3), 2);
  assert.equal(toEditedTime(cuts, 6), 4.5);
  const words = [w("a", 0.5, 0.9), w("b", 1, 1.6), w("c", 1.7, 2.0004), w("d", 1.9, 2.5), w("e", 5, 5.5)];
  assert.deepEqual([...deletedFromCuts(words, cuts)], [1, 2, 4], "only words wholly inside a cut (with rounding slack)");
  // The same literal is asserted in web/src/transcript/cuts.test.ts, so the two digests cannot drift apart.
  assert.equal(cutsDigest([{ start: 1.5, end: 2.25 }, { start: 12.4, end: 14.95 }]), "d397fd06");
  assert.equal(cutsDigest([]), cutsDigest([]));
  assert.notEqual(cutsDigest([{ start: 1, end: 2 }]), cutsDigest([{ start: 1, end: 2.001 }]));
});

test("edits: inserts in the copies of the web app's rules: time shift, dropped inside a cut, digest", () => {
  const cuts = [{ start: 1, end: 2 }];
  const inserts = [{ at: 0.5, duration: 1 }, { at: 1.5, duration: 9 }, { at: 2, duration: 0.25 }];
  assert.deepEqual(activeInserts(cuts, inserts), [{ at: 0.5, duration: 1 }, { at: 2, duration: 0.25 }], "inside a cut: dropped; at its edge: kept");
  assert.equal(toEditedTime(cuts, 0.4, inserts), 0.4);
  assert.equal(toEditedTime(cuts, 0.5, inserts), 1.5, "a word starting where silence was added starts after it");
  assert.equal(toEditedTime(cuts, 3, inserts), 3.25);
  // The same literals are asserted in web/src/transcript/pauses.test.ts.
  assert.equal(editsDigest([{ start: 1.5, end: 2.25 }, { start: 12.4, end: 14.95 }], []), "d397fd06", "no inserts: the cut digest");
  assert.notEqual(editsDigest(cuts, [{ at: 3, duration: 0.5 }]), cutsDigest(cuts));
  assert.notEqual(editsDigest(cuts, [{ at: 3, duration: 0.5 }]), editsDigest(cuts, [{ at: 3, duration: 0.6 }]));
});

test("edits: the digest covers everything about a replacement that is heard, and is unchanged without any", () => {
  const cuts = [{ start: 1.5, end: 2.25 }, { start: 12.4, end: 14.95 }];
  const r: Replacement = { id: "r1", takeId: "t1", original: { start: 5, end: 6.5 }, trim: { start: 0.25, end: 2 }, gainDb: -3, fadeInSeconds: 0.05 };
  // The same literals are asserted in web/src/transcript/pauses.test.ts, so the two digests cannot drift apart.
  assert.equal(editsDigest(cuts, [], [r]), "a59a0442");
  assert.equal(editsDigest(cuts, [], []), "d397fd06", "recordings from before punch and roll keep the digest their exports have");
  const changed: Replacement[] = [
    r, { ...r, id: "r2" }, { ...r, takeId: "t2" }, { ...r, takeId: undefined }, { ...r, original: { start: 5, end: 6.6 } }, { ...r, original: { start: 4.9, end: 6.5 } },
    { ...r, trim: { start: 0.2, end: 2 } }, { ...r, trim: { start: 0.25, end: 1.9 } }, { ...r, gainDb: 0 }, { ...r, fadeInSeconds: 0.1 }, { ...r, fadeOutSeconds: 0.05 },
  ];
  assert.equal(new Set(changed.map((one) => editsDigest(cuts, [], [one]))).size, changed.length);
  // What makes no difference to the file makes none here: a level or fade of 0 spelled out, the order they are kept in.
  assert.equal(editsDigest(cuts, [], [{ ...r, fadeOutSeconds: 0 }]), editsDigest(cuts, [], [r]));
  const later = { ...r, id: "r2", original: { start: 8, end: 9 } };
  assert.equal(editsDigest(cuts, [], [later, r]), editsDigest(cuts, [], [r, later]));
});

test("edits: replaced time runs at the take's pace inside a passage and moves everything after it", () => {
  const replaced = [{ original: { start: 6, end: 7 }, trim: { start: 0, end: 0.5 } }, { original: { start: 2, end: 4 }, trim: { start: 1, end: 6 } }]; // in any order
  for (const [time, expected] of [[0, 0], [2, 2], [3, 4.5], [4, 7], [5, 8], [6, 9], [6.5, 9.25], [7, 9.5], [10, 12.5]] as const) {
    assert.ok(Math.abs(toReplacedTime(replaced, time) - expected) < 1e-9, `${time} -> ${toReplacedTime(replaced, time)}, expected ${expected}`);
  }
  assert.equal(toReplacedTime([], 3.21), 3.21);
});

test("srt: captions after a replaced passage move with the take, its own words spread over it, and cuts and pauses still count", () => {
  const words = [w("One.", 0.5, 0.9), w("Two", 2, 2.4), w("three.", 2.6, 3), w("Four.", 4, 4.5), w("Five.", 6, 6.5)];
  const replaced = [{ original: { start: 2, end: 3 }, trim: { start: 0.5, end: 3.5 } }]; // 1 s becomes 3 s
  assert.equal(buildSrt(words, [], [], replaced), [
    "1", "00:00:00,500 --> 00:00:01,200", "One.", "",
    "2", "00:00:02,000 --> 00:00:05,000", "Two three.", "",
    "3", "00:00:06,000 --> 00:00:06,700", "Four.", "",
    "4", "00:00:08,000 --> 00:00:08,700", "Five.", "",
  ].join("\n"));
  // "Four." cut with the pause after it, and a pause before "Five."; one inside the passage has nowhere to play.
  const edited = cuesFor(words, [{ start: 4, end: 6 }], [{ at: 2.5, duration: 4 }, { at: 6, duration: 0.5 }], replaced);
  assert.deepEqual(edited.map((cue) => [cue.lines[0], cue.start]), [["One.", 0.5], ["Two three.", 2], ["Five.", 6.5]]);
  // Pauses at the passage's edges play before and after the take.
  const edges = cuesFor(words, [], [{ at: 2, duration: 0.25 }, { at: 3, duration: 0.25 }], replaced);
  assert.deepEqual(edges.map((cue) => cue.start), [0.5, 2.25, 6.5, 8.5]);
});

test("srt: added pauses shift the captions after them; one inside deleted words does not", () => {
  const words = [w("One.", 0.5, 0.9), w("Two.", 1.4, 1.9), w("Three.", 2.4, 2.9)];
  assert.equal(buildSrt(words, [], [{ at: 1.4, duration: 2 }]), [
    "1", "00:00:00,500 --> 00:00:01,200", "One.", "",
    "2", "00:00:03,400 --> 00:00:04,100", "Two.", "",
    "3", "00:00:04,400 --> 00:00:05,100", "Three.", "",
  ].join("\n"));
  // "Two." deleted (cut 1.4 -> 2.4): silence added before Two is at the cut's start edge and still plays.
  const cuts = [{ start: 1.4, end: 2.4 }];
  assert.equal(cuesFor(words, cuts, [{ at: 1.4, duration: 2 }])[1]!.start, 3.4);
  assert.equal(cuesFor(words, cuts, [{ at: 1.9, duration: 2 }])[1]!.start, 1.4, "strictly inside the cut: dropped");
});

test("srt: timestamps", () => {
  assert.equal(srtTime(0), "00:00:00,000");
  assert.equal(srtTime(3725.5), "01:02:05,500");
  assert.equal(srtTime(59.9996), "00:01:00,000");
});

test("srt: lines wrap evenly at 42 characters, two lines at most", () => {
  assert.deepEqual(wrap(["short", "line"]), ["short line"]);
  const words = "the quick brown fox jumps over the lazy dog and keeps on running".split(" ");
  const lines = wrap(words)!;
  assert.equal(lines.length, 2);
  assert.ok(lines.every((line) => line.length <= 42));
  assert.equal(lines.join(" "), words.join(" "));
  assert.equal(wrap(Array.from({ length: 30 }, () => "word")), undefined, "too long for two lines");
});

test("srt: kept words are timed on the edited timeline and deleted ones are dropped", () => {
  const words = [w("Hello", 0.5, 0.9), w("um", 1.0, 1.3), w("world.", 1.4, 1.9), w("Next", 3.0, 3.4), w("one.", 3.5, 3.9)];
  const cuts = [{ start: 1.0, end: 1.4 }, { start: 2.0, end: 2.8 }]; // "um", and most of the pause
  assert.equal(buildSrt(words, cuts), [
    "1", "00:00:00,500 --> 00:00:01,500", "Hello world.", "",
    "2", "00:00:01,800 --> 00:00:02,700", "Next one.", "",
  ].join("\n"));
});

test("srt: cues break on speaker change, long pauses, sentence ends, 7 seconds and length", () => {
  const speakers = cuesFor([w("Hi", 0, 0.3, "spk_0"), w("there", 0.4, 0.7, "spk_0"), w("Hey", 0.8, 1, "spk_1")], []);
  assert.deepEqual(speakers.map((cue) => cue.lines), [["Hi there"], ["Hey"]]);

  const pause = cuesFor([w("one", 0, 0.3), w("two", 1.4, 1.7)], []);
  assert.equal(pause.length, 2);
  const pauseCut = cuesFor([w("one", 0, 0.3), w("two", 1.4, 1.7)], [{ start: 0.4, end: 1.3 }]);
  assert.equal(pauseCut.length, 1, "a pause removed by the edit does not split the cue");

  const sentence = cuesFor([w("Yes.", 0, 0.3), w("And", 0.4, 0.6), w("so?", 0.7, 0.9), w("Right", 1.0, 1.2)], []);
  assert.deepEqual(sentence.map((cue) => cue.lines), [["Yes."], ["And so?"], ["Right"]]);

  const steady = Array.from({ length: 40 }, (_, i) => w("word", i * 0.4, i * 0.4 + 0.3));
  const cues = cuesFor(steady, []);
  assert.ok(cues.length > 1);
  for (const cue of cues) {
    assert.ok(cue.end - cue.start <= 7, "at most 7 seconds");
    assert.ok(cue.lines.length <= 2 && cue.lines.every((line) => line.length <= 42), "at most two lines of 42");
  }
  assert.equal(cues.flatMap((cue) => cue.lines.join(" ").split(" ")).length, 40, "no word lost");
  for (let i = 1; i < cues.length; i++) assert.ok(cues[i]!.start >= cues[i - 1]!.end, "cues do not overlap");
});

test("srt: a short cue is held a little, but not over the next one", () => {
  const cues = cuesFor([w("Hi.", 0, 0.2), w("Yo.", 0.5, 0.6), w("End.", 5, 5.1)], []);
  assert.deepEqual(cues.map((cue) => [cue.start, cue.end]), [[0, 0.5], [0.5, 1.2], [5, 5.7]]);
});

test("srt: nothing when every word was cut, or there are no words", () => {
  assert.equal(buildSrt([w("gone", 1, 2)], [{ start: 0, end: 3 }]), "");
  assert.equal(buildSrt([], []), "");
});
