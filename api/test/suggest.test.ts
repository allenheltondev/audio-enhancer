import assert from "node:assert/strict";
import { test } from "node:test";
import type { Model, ModelRequest } from "../src/proofread.js";
import { MAX_SUGGESTION_WORDS, parseSuggestions, suggestEdits, suggestPrompt } from "../src/suggest.js";
import type { Word } from "../src/transcript.js";

const words = (n: number): Word[] => Array.from({ length: n }, (_, i) => ({ text: `w${i}`, start: i, end: i + 0.5, confidence: 0.9 }));
const s = (first: number, last: number, kind = "false_start", reason = "Restarts the sentence") => ({ first, last, kind, reason });

test("suggestions: valid ones map to times across chunks; chunk-relative numbers are offset", async () => {
  const requests: ModelRequest[] = [];
  const model: Model = { async generate(request) { requests.push(request); return { suggestions: [s(1, 2), s(4, 4, "stumble")] }; } };
  const result = await suggestEdits(words(20), model, { chunkWords: 10, contextWords: 3, concurrency: 1 });
  assert.equal(requests.length, 2);
  assert.match(requests[1]!.prompt, /<context_before>\nw7 w8 w9\n<\/context_before>/);
  assert.match(requests[1]!.prompt, /<words>\n0 w10\n/);
  assert.deepEqual(result, [
    { start: 1, end: 2.5, kind: "false_start", reason: "Restarts the sentence" }, { start: 4, end: 4.5, kind: "stumble", reason: "Restarts the sentence" },
    { start: 11, end: 12.5, kind: "false_start", reason: "Restarts the sentence" }, { start: 14, end: 14.5, kind: "stumble", reason: "Restarts the sentence" },
  ]);
});

test("suggestions: every kind of invalid suggestion is dropped", () => {
  const parsed = parseSuggestions({ suggestions: [
    s(-1, 2), s(3, 2), s(0, 400), s(1.5, 2), "nonsense", null,
    s(2, 3, "rewrite"),                      // unknown kind
    s(4, 6, "retake", "Earlier\u0000 take  of the next sentence"),
    s(6, 8),                                  // overlaps the one before
    s(9, 9 + MAX_SUGGESTION_WORDS),           // too long
    s(300, 301, "aside", "x".repeat(500)),
  ] }, 1000, 1400);
  assert.deepEqual(parsed.map((p) => [p.first, p.last, p.kind]), [[1004, 1006, "retake"], [1300, 1301, "aside"]]);
  assert.equal(parsed[0]!.reason, "Earlier take of the next sentence");
  assert.equal(parsed[1]!.reason.length, 160);
  assert.deepEqual(parseSuggestions({ suggestions: [s(0, 4)] }, 0, 5), [], "a suggestion may not cut the whole chunk");
  assert.throws(() => parseSuggestions({ corrections: [] }, 0, 5));
});

test("suggestions: a failing chunk contributes nothing; only every chunk failing throws; the script excerpt is shown when it matches", async () => {
  let n = 0;
  const flaky: Model = { async generate() { if (n++ === 0) throw new Error("throttled"); return { suggestions: [s(0, 0, "aside")] }; } };
  assert.deepEqual((await suggestEdits(words(20), flaky, { chunkWords: 10, concurrency: 1, log: () => {} })).map((x) => x.start), [10]);
  await assert.rejects(suggestEdits(words(20), { async generate() { throw new Error("no access"); } }, { chunkWords: 10, log: () => {} }), /no access/);
  assert.deepEqual(await suggestEdits([], flaky), []);
  assert.match(suggestPrompt(words(4), 0, 4, 2, "The post."), /^<script_excerpt>\nThe post.\n<\/script_excerpt>/);
  assert.doesNotMatch(suggestPrompt(words(4), 0, 4, 2), /script_excerpt/);
});
