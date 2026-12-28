import assert from "node:assert/strict";
import { test } from "node:test";
import { buildPlanSrt, buildSrt, cuesFor, cuesForPlan, srtTime, wrap } from "../src/captions.js";
import { activeInserts, cutsDigest, deletedFromCuts, editsDigest, toEditedTime } from "../src/edits.js";
import { planReplacementRender, type RenderPlanInput, type Replacement } from "../src/renderPlan.js";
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

test("edits: the digest covers re-recorded passages, and is what it was without them", () => {
  const cuts = [{ start: 1.5, end: 2.25 }, { start: 12.4, end: 14.95 }];
  const passage: Replacement = { id: "r1", takeId: "take-a", takeDurationSeconds: 6, original: { start: 3, end: 5.5 }, trim: { start: 0.25, end: 3.125 }, gainDb: -1.5, fadeInSeconds: 0.01, fadeOutSeconds: 0.02 };
  // The same literals are asserted in web/src/punchroll/exportCheck.test.ts, which also has what changes it.
  assert.equal(editsDigest(cuts, [], [passage]), "0a2c2cbd");
  assert.equal(editsDigest(cuts, [{ at: 8, duration: 0.5 }], [passage]), "2b7a8f6a");
  assert.equal(editsDigest(cuts, [], []), "d397fd06");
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

// ---- Re-recorded passages ----

function planOf(input: Partial<RenderPlanInput>) {
  const plan = planReplacementRender({ durationSeconds: 10, sampleRate: 44100, format: "wav", source: "raw", ...input });
  assert.ok(plan.ok);
  return plan;
}
const passage = (original: [number, number], trim: [number, number], more: Partial<Replacement> = {}): Replacement =>
  ({ id: "r1", takeId: "t1", takeDurationSeconds: 9, original: { start: original[0], end: original[1] }, trim: { start: trim[0], end: trim[1] }, ...more });
const round = (time: number) => Math.round(time * 1000) / 1000;

test("srt: a re-recorded passage has the take's words, and what follows moves by the difference in length", () => {
  const words = [w("Before", 0.5, 1), w("it.", 1.1, 1.5), w("The", 2, 2.2), w("flub.", 2.3, 2.9), w("After", 3.2, 3.6), w("it.", 3.7, 4)];
  // 2-3 becomes 0.5-3 of the take: a second and a half longer. Words outside the trim do not play.
  const takeWords = [{ text: "Um,", start: 0, end: 0.4 }, { text: "the", start: 0.6, end: 0.8 }, { text: "right", start: 0.9, end: 1.4 }, { text: "line.", start: 1.6, end: 2.4 }, { text: "Again?", start: 3.1, end: 3.5 }];
  const replacements = [passage([2, 3], [0.5, 3], { takeWords })];
  assert.equal(buildPlanSrt(words, planOf({ replacements }), replacements), [
    "1", "00:00:00,500 --> 00:00:01,500", "Before it.", "",
    "2", "00:00:02,100 --> 00:00:03,900", "the right line.", "",
    "3", "00:00:04,700 --> 00:00:05,500", "After it.", "",
  ].join("\n"));
  // Without a transcript of the take there is nothing to say it says. The rest is still in its place.
  assert.deepEqual(cuesForPlan(words, planOf({ replacements }), [passage([2, 3], [0.5, 3])]).map((cue) => [cue.lines[0], round(cue.start)]), [["Before it.", 0.5], ["After it.", 4.7]]);
});

test("srt: a sentence that runs on through a re-recorded passage stays one cue, by the same speaker", () => {
  const words = [w("One", 0, 0.4, "spk_1"), w("two", 0.5, 0.9, "spk_1"), w("tree", 1, 1.4, "spk_1"), w("four.", 1.5, 1.9, "spk_1")];
  const replacements = [passage([1, 1.45], [2, 2.5], { takeWords: [{ text: "three", start: 2, end: 2.45 }] })];
  assert.deepEqual(cuesForPlan(words, planOf({ replacements }), replacements).map((cue) => cue.lines), [["One two three four."]]);
});

test("srt: words only partly replaced or cut are captioned while they are heard, clipped to it", () => {
  const words = [w("Partly.", 1, 2), w("Gone.", 2.1, 2.5), w("Late.", 2.6, 3.4), w("Cut.", 5, 6), w("End.", 7, 7.5)];
  const replacements = [passage([1.5, 3], [0, 0.5], { takeWords: [{ text: "New.", start: 0.1, end: 1.2 }] })];
  const cues = cuesForPlan(words, planOf({ replacements, cuts: [{ start: 4.9996, end: 5.9996 }], inserts: [{ at: 7, duration: 2 }] }), replacements);
  // "Partly." is heard 1-1.5, the take 1.5-2, "Late." from 3 at 2.0. "Cut." sticks out of its cut by less than rounding explains.
  assert.deepEqual(cues.map((cue) => [cue.lines[0], round(cue.start)]), [["Partly.", 1], ["New.", 1.6], ["Late.", 2], ["End.", 7]]);
  assert.equal(round(cues[1]!.end), 2, "the take's word ends where the take does");
});

test("srt: by the plan, a recording with nothing re-recorded gets the captions it always has", () => {
  const words = [w("One.", 0.5, 0.9), w("um", 1, 1.3), w("Two", 1.4, 1.9), w("three.", 2.4, 2.9), w("Four.", 4, 4.4), w("Five.", 6, 6.5)];
  const edits = { cuts: [{ start: 1, end: 1.4 }, { start: 3.1, end: 3.8 }], inserts: [{ at: 1.4, duration: 0.5 }, { at: 3.5, duration: 9 }, { at: 6, duration: 1.2 }] };
  assert.equal(buildPlanSrt(words, planOf(edits), []), buildSrt(words, edits.cuts, edits.inserts));
});
