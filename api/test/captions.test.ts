import assert from "node:assert/strict";
import { test } from "node:test";
import { buildPlanSrt, buildSrt, cuesFor, cuesForPlan, srtTime, wrap } from "../src/captions.js";
import { activeInserts, cutsDigest, deletedFromCuts, editsDigest, toEditedTime, type Cut, type Insert } from "../src/edits.js";
import { outputSpan, planReplacementRender, type PlannedReplacement } from "../src/renderPlan.js";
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

test("edits: the digest covers which take plays and how, and is what it was without any", () => {
  const cuts = [{ start: 1.5, end: 2.25 }, { start: 12.4, end: 14.95 }];
  const inserts = [{ at: 3, duration: 0.5 }];
  const retake = { id: "r1", takeId: "k1", original: { start: 4, end: 6.5 }, trim: { start: 0.25, end: 3 }, gainDb: -1.5, fadeInSeconds: 0.02, fadeOutSeconds: 0.05 };
  // The same literals are asserted in web/src/transcript/cuts.test.ts. The first two are from before there were takes.
  assert.equal(editsDigest(cuts, [], []), "d397fd06");
  assert.equal(editsDigest(cuts, inserts, []), "d08b0c46");
  assert.equal(editsDigest(cuts, inserts, [retake]), "f794f674");
  const later = { ...retake, id: "r2", original: { start: 8, end: 9 } };
  assert.equal(editsDigest([], [], [later, retake]), editsDigest([], [], [retake, later]), "the order they are saved in does not matter");
});

/** The plan of a 10 s recording with these edits. */
function planOf(replacements: Partial<PlannedReplacement>[], cuts: Cut[] = [], inserts: Insert[] = []) {
  const plan = planReplacementRender({ durationSeconds: 10, sampleRate: 48000, format: "wav", source: "raw", cuts, inserts,
    replacements: replacements.map((r, i) => ({ id: `r${i}`, takeId: "k", takeDurationSeconds: 9, original: { start: 2, end: 4 }, trim: { start: 0, end: 3 }, ...r })) });
  if (!plan.ok) throw new Error(plan.message);
  return plan;
}

test("srt: words after a take move by how much longer or shorter it is; the words it replaced are gone", () => {
  const words = [w("One.", 0.5, 0.9), w("Two.", 2.1, 2.9), w("Three.", 3.2, 3.9), w("Four.", 4.0, 4.8)];
  assert.equal(buildPlanSrt(words, planOf([{}])), [
    "1", "00:00:00,500 --> 00:00:01,200", "One.", "",
    "2", "00:00:05,000 --> 00:00:05,800", "Four.", "",
  ].join("\n"));
  assert.equal(cuesForPlan(words, planOf([{ trim: { start: 1, end: 1.5 } }]))[1]!.start, 2.5, "a shorter take brings them forward");
  // With a pause added before "Four." and a cut before the take, all three count.
  assert.equal(cuesForPlan(words, planOf([{}], [{ start: 1, end: 1.5 }], [{ at: 4, duration: 0.25 }]))[1]!.start, 4.75);
  assert.equal(buildPlanSrt(words, planOf([{ original: { start: 0, end: 10 } }])), "", "all of it replaced: nothing left to caption");
});

test("srt: a word a take cuts into is timed by what is left of it", () => {
  const plan = planOf([{}]); // 2 to 4 s replaced by 3 s
  assert.deepEqual(outputSpan(plan, 1.5, 2.5), { start: 1.5, end: 2 }, "up to the take");
  assert.deepEqual(outputSpan(plan, 3.5, 4.5), { start: 5, end: 5.5 }, "from where the recording is back");
  assert.deepEqual(outputSpan(plan, 1.5, 4.5), { start: 1.5, end: 5.5 }, "around it");
  assert.equal(outputSpan(plan, 2, 4), undefined);
  assert.equal(outputSpan(plan, 1.9998, 4.0003), undefined, "rounding does not bring a word back");
  // A word with no length is there or it is not.
  assert.deepEqual([outputSpan(plan, 1, 1), outputSpan(plan, 3, 3), outputSpan(plan, 4, 4)], [{ start: 1, end: 1 }, undefined, { start: 5, end: 5 }]);
});

test("srt: a plan without takes gives the captions the edit gives", () => {
  const words = Array.from({ length: 22 }, (_, i) => w(i % 4 === 3 ? `w${i}.` : `w${i}`, i * 0.44 + 0.05, i * 0.44 + 0.4));
  const cuts = [{ start: 0.93, end: 1.81 }, { start: 4, end: 4.2 }, { start: 7.09, end: 8.41 }];
  const inserts = [{ at: 2.25, duration: 1.5 }, { at: 7.5, duration: 3 }, { at: 8.41, duration: 0.3 }];
  assert.equal(buildPlanSrt(words, planOf([], cuts, inserts)), buildSrt(words, cuts, inserts));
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
