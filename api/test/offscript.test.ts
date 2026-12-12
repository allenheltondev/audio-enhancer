// Off-script detection: ad-libs, false starts and earlier takes are flagged; misheard words, fillers
// and a wrong post are not.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MIN_RUN, findOffScript, misheard } from "../src/offscript.js";
import { markdownToScript } from "../src/script.js";

/** Words from text, one per space-separated piece (times do not matter here). */
const words = (text: string) => text.split(/\s+/).filter(Boolean).map((t, i) => ({ text: t, start: i, end: i + 0.5 }));
const flaggedText = (text: string, script: string) => {
  const ws = words(text);
  return findOffScript(ws, script).map((i) => ws[i]!.text).join(" ");
};

const POST = markdownToScript(`# Studio sound at home

Welcome back. Today we are talking about how to make a home recording sound like it came from a studio.

The trick is not expensive gear. It is a quiet room, a steady distance from the microphone, and a little help from software.

Start with the room. Soft furnishings soak up echo, and a closet full of clothes is the best vocal booth you already own.

Then mind the distance. Keep your mouth about a hand's width from the microphone and stay there for the whole take.`);

test("offscript: a recording that follows the post flags nothing, whatever the case and punctuation", () => {
  const read = POST.replace(/^.*\n\n/, "").toUpperCase().replace(/[.,]/g, " ");
  assert.equal(flaggedText(read, POST), "");
});

test("offscript: an ad-lib is flagged, and only it", () => {
  const text = "Welcome back. Today we are talking about how to make a home recording sound like it came from a studio. "
    + "Hold on, let me check my levels real quick. "
    + "The trick is not expensive gear. It is a quiet room, a steady distance from the microphone, and a little help from software.";
  assert.equal(flaggedText(text, POST), "Hold on, let me check my levels real quick.");
});

test("offscript: a false start is flagged and the take that follows is not", () => {
  const text = "Welcome back. Today we are talking about how to make a home recording sound like it came from a studio. "
    + "The trick is not, the trick is not expensive gear. It is a quiet room, a steady distance from the microphone, and a little help from software.";
  assert.equal(flaggedText(text, POST), "The trick is not,");
});

test("offscript: a passage read twice (or three times): every take but the last is flagged", () => {
  const sentence = "Soft furnishings soak up echo, and a closet full of clothes is the best vocal booth you already own.";
  const twice = `Start with the room. ${sentence} Sorry, again. ${sentence} Then mind the distance.`;
  assert.equal(flaggedText(twice, POST), `${sentence} Sorry, again.`);
  const thrice = `Start with the room. Soft furnishings soak up echo, and a closet. ${sentence} ${sentence} Then mind the distance.`;
  assert.equal(flaggedText(thrice, POST), `Soft furnishings soak up echo, and a closet. ${sentence}`);
});

test("offscript: a retake that starts a few sentences back flags the whole first take", () => {
  const first = "Start with the room. Soft furnishings soak up echo, and a closet full of clothes is the best vocal booth you";
  const text = `${first} Start with the room. Soft furnishings soak up echo, and a closet full of clothes is the best vocal booth you already own. Then mind the distance.`;
  assert.equal(flaggedText(text, POST), first);
});

test("offscript: misheard words inside a matching sentence are not flagged, one or two in a row", () => {
  const one = "The trek is not expensive gear. It is a quite room, a study distance from the micro phone, and a little help from software.";
  assert.equal(flaggedText(one, POST), "");
  const two = "Start with the room. Soft furniture soaks up echo, and a closet full of clothes is the best vocal booth you already own.";
  assert.equal(flaggedText(two, POST), "");
});

test("offscript: a retake whose words were misheard still keeps the last take, and a misheard word next to an ad-lib stays", () => {
  const text = "Welcome back. Today we are talking about how to make a home recording sound like it came from a studio. "
    + "The trek is not, the trek is not expensive gere. Hold on, let me check my levels real quick. "
    + "It is a quiet room, a steady distance from the microphone, and a little help from software.";
  assert.equal(flaggedText(text, POST), "The trek is not, Hold on, let me check my levels real quick.");
  assert.ok(misheard("trek", "trick") && misheard("gere", "gear") && misheard("microphones", "microphone"));
  assert.ok(!misheard("the", "she") && !misheard("room", "boom") && !misheard("quiet", "loud"));
});

test(`offscript: runs shorter than ${MIN_RUN} words are not flagged; fillers neither count nor break a run`, () => {
  assert.equal(MIN_RUN, 3);
  const short = "Start with the room. You know, soft furnishings soak up echo, and a closet full of clothes is the best vocal booth you already own.";
  assert.equal(flaggedText(short, POST), "");
  const fillers = "Start with the room. Um, uh, soft furnishings soak up echo, and a closet full of clothes is the best vocal booth you already own.";
  assert.equal(flaggedText(fillers, POST), "");
  const mixed = "Start with the room. Okay um so uh basically, soft furnishings soak up echo, and a closet full of clothes is the best vocal booth.";
  assert.equal(flaggedText(mixed, POST), "Okay um so uh basically,");
});

test("offscript: an intro and an outro not in the post are flagged; a repeat of the intro at the end does not hide the reading", () => {
  const body = "Start with the room. Soft furnishings soak up echo, and a closet full of clothes is the best vocal booth you already own. "
    + "Then mind the distance. Keep your mouth about a hand's width from the microphone and stay there for the whole take.";
  const text = `Hi everyone, this is episode twelve. ${body} Welcome back. Today we are talking about how to make a home recording.`;
  assert.equal(flaggedText(text, POST), "Hi everyone, this is episode twelve. Welcome back. Today we are talking about how to make a home recording.");
});

test("offscript: the wrong post, or no text, flags nothing", () => {
  const other = markdownToScript("# Serverless costs\n\nLogs you never read, retries that multiply and NAT gateways cost more than the functions.");
  assert.equal(flaggedText("The trick is not expensive gear. It is a quiet room, a steady distance from the microphone.", other), "");
  assert.deepEqual(findOffScript([], POST), []);
  assert.deepEqual(findOffScript(words("anything at all here"), ""), []);
});

test("offscript: words without letters or digits are neutral", () => {
  const text = "The trick is not expensive gear. — It is a quiet room, a steady distance from the microphone, and a little help from software.";
  assert.equal(flaggedText(text, POST), "");
});

test("offscript: a 60-minute transcript is fast", () => {
  // ~9,000 words read from a long post, with an ad-lib every few hundred words and a retake now and then.
  const vocabulary = "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango".split(" ");
  let seed = 7;
  const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const script = Array.from({ length: 9000 }, () => vocabulary[Math.floor(random() * vocabulary.length)]).join(" ");
  const scriptWords = script.split(" ");
  const spoken: string[] = [];
  const expected = new Set<number>();
  for (let i = 0; i < scriptWords.length; i += 300) {
    spoken.push(...scriptWords.slice(i, i + 300));
    if ((i / 300) % 3 === 1) {
      for (const word of "wait let me grab some water".split(" ")) { expected.add(spoken.length); spoken.push(word); }
    }
  }
  const ws = spoken.map((text, i) => ({ text, start: i * 0.4, end: i * 0.4 + 0.3 }));
  const started = performance.now();
  const flagged = findOffScript(ws, script);
  const ms = performance.now() - started;
  assert.ok(ms < 2000, `${ms.toFixed(0)} ms`);
  assert.deepEqual(new Set(flagged), expected);
});
