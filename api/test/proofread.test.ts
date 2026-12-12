import assert from "node:assert/strict";
import { test } from "node:test";
import { applyCorrections, checkCorrection, chunkPrompt, CORRECTION_INSTRUCTIONS, GLOSSARY_INSTRUCTIONS, mergeGlossaries, proofread,
  ranges, revertWords, ProofreadError, SCRIPT_INSTRUCTIONS, type Correction, type Model, type ModelRequest } from "../src/proofread.js";
import { runProofread, type ProofreadDeps } from "../src/proofread-worker.js";
import { SUGGEST_INSTRUCTIONS } from "../src/suggest.js";
import { buildSrt } from "../src/captions.js";
import type { ProofreadJob, Track } from "../src/app.js";
import type { Word } from "../src/transcript.js";

const w = (text: string, start: number, end: number, confidence = 0.95, speaker = "spk_0"): Word => ({ text, start, end, confidence, speaker });
const sentence = (texts: string[], speaker = "spk_0", from = 0) => texts.map((t, i) => w(t, from + i, from + i + 0.8, 0.95, speaker));
const noSleep = async () => {};

/** A model that answers the glossary pass with a fixed glossary and each chunk with `corrections(request)`. */
function fakeModel(corrections: (request: ModelRequest, chunk: number) => unknown, glossary: unknown = { summary: "A show.", terms: [] }) {
  const requests: ModelRequest[] = [];
  const suggest = { requests: [] as ModelRequest[], answer: (): unknown => ({ suggestions: [] }) };
  let chunk = 0;
  const model: Model = {
    async generate(request) {
      // The worker's suggestion pass, after proofreading; kept apart so the proofreading tests count only their own requests.
      if (request.instructions === SUGGEST_INSTRUCTIONS) { suggest.requests.push(request); return suggest.answer(); }
      requests.push(request);
      if (request.instructions === GLOSSARY_INSTRUCTIONS) return typeof glossary === "function" ? glossary(request) : glossary;
      return corrections(request, chunk++);
    },
  };
  return { model, requests, suggest };
}
const answer = (...corrections: Partial<Correction & { reason: string }>[]) => ({ corrections: corrections.map((c) => ({ reason: "", ...c })) });

test("proofread: a word's text changes and Transcribe's text is kept as original; times are untouched", async () => {
  const words = sentence(["we", "use", "post", "grass", "and", "their", "API."]);
  const { model } = fakeModel(() => answer({ first: 5, last: 5, text: "its" }));
  const result = await proofread(words, model, { sleep: noSleep });
  assert.equal(result.corrections, 1);
  assert.deepEqual(result.words[5], { ...words[5], text: "its", original: "their" });
  assert.deepEqual(result.words.map((x) => [x.start, x.end]), words.map((x) => [x.start, x.end]));
  assert.ok(result.words.filter((_, i) => i !== 5).every((x) => x.original === undefined), "unchanged words have no original");
});

test("proofread: a merge takes the first start, last end, lowest confidence and first speaker", async () => {
  const words = [w("we", 0, 0.2), w("love", 0.3, 0.5), w("air", 0.6, 0.8, 0.41), w("table,", 0.85, 1.2, 0.8), w("really", 1.3, 1.6)];
  const { model } = fakeModel(() => answer({ first: 2, last: 3, text: "Airtable" }));
  const result = await proofread(words, model, { sleep: noSleep });
  assert.equal(result.words.length, 4);
  assert.deepEqual(result.words[2], { text: "Airtable,", start: 0.6, end: 1.2, confidence: 0.41, speaker: "spk_0", original: "air table," });
  assert.equal(result.words[3]!.text, "really");
});

test("proofread: trailing punctuation stays unless the correction brings its own; one word may become two", () => {
  const words = [w("alot.", 0, 1), w("iphone?", 1, 2), w("cube", 2, 3), w("control!", 3, 4)];
  assert.deepEqual(checkCorrection(words, 0, 0, "a lot"), { text: "a lot.", original: "alot." });
  assert.deepEqual(checkCorrection(words, 1, 1, "iPhone"), { text: "iPhone?", original: "iphone?" });
  assert.deepEqual(checkCorrection(words, 1, 1, "iPhone!"), { text: "iPhone!", original: "iphone?" }, "the correction's own punctuation wins");
  assert.deepEqual(checkCorrection(words, 2, 3, "kubectl"), { text: "kubectl!", original: "cube control!" });
  const { words: applied } = applyCorrections(words, [{ first: 0, last: 0, text: "a lot" }]);
  assert.equal(applied.length, 4, "still one word entry");
  assert.equal(applied[0]!.text, "a lot.");
});

test("proofread: every kind of invalid correction is dropped and the Transcribe text stands", async () => {
  const words = [
    ...sentence(["one", "two", "three", "four", "five", "six"]),
    w("seven,", 6, 6.5), w("eight", 7, 7.5), w("nine", 8, 8.5, 0.9, "spk_1"), w("ten", 9, 9.5, 0.9, "spk_1"),
  ];
  const bad = [
    { first: -1, last: 0, text: "x" }, { first: 3, last: 2, text: "x" }, { first: 0, last: 10, text: "x" }, // out of range / reversed
    { first: 1.5, last: 2, text: "x" }, { first: "1", last: 1, text: "x" }, {}, "nonsense", null, // malformed
    { first: 0, last: 4, text: "onetwothreefourfive" }, // more than 4 words
    { first: 7, last: 8, text: "eightnine" }, // crosses a speaker change
    { first: 6, last: 7, text: "seveneight" }, // crosses punctuation
    { first: 0, last: 0, text: "" }, { first: 0, last: 0, text: "   " }, { first: 0, last: 0, text: "..." }, { first: 0, last: 0, text: 7 }, // empty / not text
    { first: 0, last: 0, text: "uno\u0007" }, // control character
    { first: 1, last: 1, text: "x".repeat(61) }, // too long
    { first: 1, last: 1, text: "twenty two too" }, // adds words
    { first: 2, last: 2, text: "three hundred and" }, // adds words, much longer
    { first: 4, last: 4, text: "fifty-five-ish" }, // wildly longer than "five"
    { first: 5, last: 5, text: "six" }, // no change
  ];
  const { model } = fakeModel(() => ({ corrections: bad }));
  const logs: string[] = [];
  const result = await proofread(words, model, { sleep: noSleep, log: (m) => logs.push(m) });
  assert.equal(result.corrections, 0);
  assert.deepEqual(result.words, words);
  assert.equal(logs.filter((m) => m.startsWith("Rejected")).length, bad.length);
});

test("proofread: a merge may not join deleted and kept words", async () => {
  const words = sentence(["the", "air", "table", "app"]);
  const { model } = fakeModel(() => answer({ first: 1, last: 2, text: "Airtable" }));
  assert.equal((await proofread(words, model, { sleep: noSleep, deleted: new Set([1]) })).corrections, 0);
  assert.equal((await proofread(words, fakeModel(() => answer({ first: 1, last: 2, text: "Airtable" })).model,
    { sleep: noSleep, deleted: new Set([1, 2]) })).corrections, 1, "all deleted is fine");
});

test("proofread: overlapping corrections, the first valid one wins", () => {
  const words = sentence(["a", "b", "c", "d", "e"]);
  const { words: out, applied } = applyCorrections(words, [
    { first: 1, last: 1, text: "B" }, { first: 1, last: 2, text: "BC" }, { first: 0, last: 0, text: "" }, { first: 0, last: 1, text: "AB" }, { first: 3, last: 4, text: "DE" },
  ]);
  assert.equal(applied, 2);
  assert.deepEqual(out.map((x) => x.text), ["a", "B", "c", "DE"]);
});

test("proofread: chunks are proofread with read-only context, and chunk-relative indices map to the right words", async () => {
  const texts = Array.from({ length: 25 }, (_, i) => `w${i}`);
  const words = sentence(texts);
  const prompts: string[] = [];
  // Every chunk asks to fix its own word 2, and also proposes an index past its end (which must be dropped).
  const { model, requests } = fakeModel((request) => { prompts.push(request.prompt); return answer({ first: 2, last: 2, text: "fixed" }, { first: 9, last: 9, text: "outside" }); },
    { summary: "Numbers.", terms: [{ term: "Postgres", heard: ["post grass"] }] });
  const result = await proofread(words, model, { sleep: noSleep, chunkWords: 9, contextWords: 3 });
  assert.equal(result.chunks, 3);
  assert.deepEqual(ranges(25, 9), [{ start: 0, end: 9 }, { start: 9, end: 18 }, { start: 18, end: 25 }]);
  assert.deepEqual(result.words.flatMap((x, i) => (x.original ? [i] : [])), [2, 11, 20]);
  assert.equal(result.words[11]!.original, "w11");
  // The middle chunk: numbered 0..8 for words 9..17, with words 6-8 before and 18-20 after as plain text.
  const middle = prompts.find((p) => p.includes("0 w9"))!;
  assert.match(middle, /<context_before>\nSpeaker 1: w6 w7 w8\n<\/context_before>/);
  assert.match(middle, /<context_after>\nSpeaker 1: w18 w19 w20\n<\/context_after>/);
  assert.match(middle, /8 w17\n/);
  assert.doesNotMatch(middle, /\d w18/, "context words are not numbered");
  // Every chunk gets the glossary and summary; the glossary pass saw the whole transcript.
  const chunkRequests = requests.filter((r) => r.instructions === CORRECTION_INSTRUCTIONS);
  assert.ok(chunkRequests.every((r) => r.context?.includes("- Postgres (transcribed as: post grass)") && r.context.includes("Numbers.")));
  assert.match(requests[0]!.prompt, /w0 .* w24/);
});

test("proofread: the prompt flags low confidence and speaker changes", () => {
  const words = [w("hi", 0, 1, 0.99), w("there", 1, 2, 0.3), w("hello", 2, 3, 0.9, "spk_1")];
  assert.equal(chunkPrompt(words, 0, 3, 10).split("<words>\n")[1]!.split("\n</words>")[0], "(Speaker 1)\n0 hi\n1 there ?\n(Speaker 2)\n2 hello");
});

test("proofread: long transcripts are read in parts for the glossary, and the parts are merged", async () => {
  const words = sentence(Array.from({ length: 10 }, (_, i) => `w${i}`));
  let part = 0;
  const { model, requests } = fakeModel(() => answer(), () => (part++ === 0
    ? { summary: "Part one.", terms: [{ term: "Airtable", heard: ["air table"] }] }
    : { summary: "Part two.", terms: [{ term: "airtable", heard: ["Air Table", "airtable"] }, { term: "Kafka", heard: [] }] }));
  await proofread(words, model, { sleep: noSleep, partWords: 5 });
  const glossaryRequests = requests.filter((r) => r.instructions === GLOSSARY_INSTRUCTIONS);
  assert.equal(glossaryRequests.length, 2);
  assert.match(glossaryRequests[1]!.prompt, /part 2 of 2/);
  assert.deepEqual(mergeGlossaries([{ summary: "A.", terms: [{ term: "Airtable", heard: ["air table"] }] }, { summary: "B.", terms: [{ term: "airtable", heard: ["Air Table"] }] }]),
    { summary: "A. B.", terms: [{ term: "Airtable", heard: ["air table", "Air Table"] }] });
});

test("proofread: a failing chunk is retried, then left uncorrected while the others apply", async () => {
  const words = sentence(Array.from({ length: 6 }, (_, i) => `w${i}`));
  let calls = 0;
  const { model } = fakeModel((request) => {
    calls++;
    if (request.prompt.includes("0 w3")) throw new Error("throttled");
    return answer({ first: 0, last: 0, text: "fixed" });
  });
  const result = await proofread(words, model, { sleep: noSleep, chunkWords: 3, attempts: 2 });
  assert.equal(calls, 3, "the failing chunk was tried twice");
  assert.equal(result.failedChunks, 1);
  assert.deepEqual(result.words.map((x) => x.text), ["fixed", "w1", "w2", "w3", "w4", "w5"]);
  // A malformed answer counts as a failure too.
  const shapeless = await proofread(words, fakeModel((r) => (r.prompt.includes("0 w0") ? { nope: 1 } : answer())).model, { sleep: noSleep, chunkWords: 3 });
  assert.equal(shapeless.failedChunks, 1);
});

test("proofread: the job fails only when the glossary pass or every chunk fails", async () => {
  const words = sentence(["a", "b", "c"]);
  await assert.rejects(proofread(words, { async generate() { throw new Error("no access"); } }, { sleep: noSleep }), ProofreadError);
  await assert.rejects(proofread(words, fakeModel(() => { throw new Error("down"); }).model, { sleep: noSleep }), ProofreadError);
  assert.deepEqual(await proofread([], fakeModel(() => answer()).model), { words: [], corrections: 0, chunks: 0, failedChunks: 0, scriptChunks: 0 });
});

// With a script (a linked blog post)

const POST = "Serverless apps scale to zero when nobody uses them. I keep every order in Amazon DynamoDB with a single table design, and the partition key is the customer.";
/** Chunk 0 is read from POST (with two misheard names); chunk 1 is an ad-lib that is not in it. */
const narrated = [
  ...sentence(["I", "keep", "every", "order", "in", "amazon", "dynamo", "db", "with", "a", "single", "table", "design,", "and", "the", "partition", "key", "is", "the", "customer."]),
  ...sentence(["my", "dog", "barked", "at", "the", "mailman", "twice", "this", "morning", "so", "sorry", "about", "the", "noise", "in", "the", "background", "here", "folks", "okay."], "spk_0", 20),
];

test("proofread with a script: a chunk that matches gets the excerpt instead of the glossary; one that does not falls back to it", async () => {
  const { model, requests } = fakeModel((request) => request.instructions === SCRIPT_INSTRUCTIONS
    ? answer({ first: 5, last: 5, text: "Amazon" }, { first: 6, last: 7, text: "DynamoDB" })
    : answer({ first: 5, last: 5, text: "mail carrier" }));
  const result = await proofread(narrated, model, { sleep: noSleep, chunkWords: 20, contextWords: 3, script: POST });
  assert.equal(result.scriptChunks, 1);
  const byKind = (instructions: string) => requests.filter((r) => r.instructions === instructions);
  assert.equal(byKind(GLOSSARY_INSTRUCTIONS).length, 1, "the glossary is built for the chunk without an excerpt");
  const [scripted] = byKind(SCRIPT_INSTRUCTIONS);
  assert.ok(scripted);
  assert.match(scripted.prompt, /<script_excerpt>\n.*Amazon DynamoDB with a single table design.*\n<\/script_excerpt>/s);
  assert.match(scripted.prompt, /<words>\n\(Speaker 1\)\n0 I\n/);
  assert.equal(scripted.context, undefined, "no glossary in a scripted chunk");
  const [fallback] = byKind(CORRECTION_INSTRUCTIONS);
  assert.match(fallback!.prompt, /<words>\n\(Speaker 1\)\n0 my\n/);
  assert.match(fallback!.context!, /<glossary>/);
  assert.deepEqual(result.words.slice(5, 7).map((x) => [x.text, x.original]), [["Amazon", "amazon"], ["DynamoDB", "dynamo db"]]);
  assert.equal(result.words[24]!.text, "mail carrier", "the fallback chunk's corrections apply too");
});

test("proofread with a script: every chunk matching skips the glossary, and corrections are still checked word by word", async () => {
  const { model, requests } = fakeModel(() => answer(
    { first: 6, last: 7, text: "DynamoDB" },
    { first: 9, last: 13, text: "single-table design" }, // merges 5 words: too many
    { first: 0, last: 0, text: "I keep every order in Amazon" }, // adds words
  ));
  const result = await proofread(narrated.slice(0, 20), model, { sleep: noSleep, chunkWords: 20, script: POST, log: () => {} });
  assert.equal(requests.filter((r) => r.instructions === GLOSSARY_INSTRUCTIONS).length, 0);
  assert.equal(result.corrections, 1);
  assert.deepEqual(result.words.map((x) => x.text), ["I", "keep", "every", "order", "in", "amazon", "DynamoDB", "with", "a", "single", "table", "design,",
    "and", "the", "partition", "key", "is", "the", "customer."]);
});

test("proofread with a script: a failed glossary only fails the chunks that needed it", async () => {
  const { model } = fakeModel(() => answer({ first: 6, last: 7, text: "DynamoDB" }), () => { throw new Error("glossary down"); });
  const result = await proofread(narrated, model, { sleep: noSleep, chunkWords: 20, script: POST, log: () => {} });
  assert.equal(result.failedChunks, 1);
  assert.equal(result.corrections, 1);
});

test("revertWords: restores text from original; a merged word stays one word", () => {
  const words: Word[] = [{ ...w("Airtable,", 0, 1), original: "air table," }, { ...w("its", 1, 2), original: "their" }, w("ok", 2, 3)];
  const { words: out, reverted } = revertWords(words, [0, 2]);
  assert.equal(reverted, 1);
  assert.deepEqual(out[0], w("air table,", 0, 1));
  assert.deepEqual(out[1], words[1]);
  assert.equal(out.length, 3);
});

// ---------------------------------------------------------------------------------------------
// The worker

function workerWorld(track: Partial<Track> = {}) {
  const stored: Track = {
    userId: "alice", trackId: "t1", filename: "a.wav", contentType: "audio/wav", status: "UPLOADING", rawKey: "raw/a.wav",
    createdAt: "2026-01-01T00:00:00.000Z", transcriptStatus: "READY", proofreadStatus: "RUNNING", proofreadJob: "job-1", ...track,
  };
  const tracks = new Map([["alice/t1", stored]]);
  const json = new Map<string, unknown>();
  const raw = sentence(["we", "love", "air", "table", "a", "lot"]);
  json.set("transcripts/alice/t1/words.raw.json", { words: raw });
  json.set("transcripts/alice/t1/words.json", { words: raw });
  let onModel = async () => {};
  const { model, requests, suggest } = fakeModel(async () => { await onModel(); return answer({ first: 2, last: 3, text: "Airtable" }); });
  const deps: ProofreadDeps = {
    tracks: {
      async get(userId, trackId) { const t = tracks.get(`${userId}/${trackId}`); return t && { ...t }; },
      async finish(t, jobId, outcome) {
        const current = tracks.get(`${t.userId}/${t.trackId}`)!;
        if (current.proofreadJob !== jobId || current.proofreadStatus !== "RUNNING") return false;
        tracks.set(`${t.userId}/${t.trackId}`, { ...current, proofreadStatus: outcome.status,
          ...(outcome.status === "DONE" ? { proofreadCorrections: outcome.corrections, transcriptRevision: (current.transcriptRevision ?? 0) + 1 }
            : { proofreadError: outcome.error }) });
        return true;
      },
    },
    storage: { async getJson(key) { return structuredClone(json.get(key)); }, async putJson(key, value) { json.set(key, structuredClone(value)); } },
    model,
  };
  const job: ProofreadJob = { userId: "alice", trackId: "t1", jobId: "job-1" };
  return { deps, job, tracks, json, raw, requests, suggest, setOnModel: (f: () => Promise<void>) => { onModel = f; } };
}
const quiet = { sleep: noSleep, log: () => {} };

test("worker: proofreads the untouched words into words.json and records DONE with the count", async () => {
  const { deps, job, tracks, json, raw } = workerWorld();
  // words.json already holds an earlier proofread result: re-running starts from the raw words regardless.
  json.set("transcripts/alice/t1/words.json", { words: [{ ...raw[0]!, text: "wee", original: "we" }, ...raw.slice(1)] });
  assert.equal(await runProofread(deps, job, quiet), "DONE");
  const words = (json.get("transcripts/alice/t1/words.json") as { words: Word[] }).words;
  assert.deepEqual(words.map((x) => x.text), ["we", "love", "Airtable", "a", "lot"]);
  assert.equal(words[0]!.original, undefined);
  assert.deepEqual(json.get("transcripts/alice/t1/words.raw.json"), { words: raw }, "the raw words are never changed");
  assert.equal(tracks.get("alice/t1")?.proofreadStatus, "DONE");
  assert.equal(tracks.get("alice/t1")?.proofreadCorrections, 1);
  assert.equal(tracks.get("alice/t1")?.transcriptRevision, 1);
});

test("worker: suggests edits on the proofread words, stored by time; a failure there still records DONE", async () => {
  const { deps, job, tracks, json, suggest } = workerWorld();
  // Proofread words: we love Airtable a lot (Airtable spans the raw words 2..3, so 2.0 to 3.8).
  suggest.answer = () => ({ suggestions: [{ first: 2, last: 3, kind: "false_start", reason: "Restarts" }] });
  assert.equal(await runProofread(deps, job, quiet), "DONE");
  assert.match(suggest.requests[0]!.prompt, /2 Airtable\n3 a\n4 lot/, "the suggestion pass reads the corrected words");
  assert.deepEqual(json.get("transcripts/alice/t1/suggestions.json"), { suggestions: [{ start: 2, end: 4.8, kind: "false_start", reason: "Restarts" }] });

  const again = workerWorld();
  again.json.set("transcripts/alice/t1/suggestions.json", { suggestions: [{ start: 0, end: 1, kind: "aside", reason: "old" }] });
  again.suggest.answer = () => { throw new Error("throttled"); };
  assert.equal(await runProofread(again.deps, again.job, quiet), "DONE");
  assert.deepEqual(again.json.get("transcripts/alice/t1/suggestions.json"), { suggestions: [] }, "stale suggestions do not outlive the words they were for");
  assert.equal(again.tracks.get("alice/t1")?.proofreadCorrections, 1);
  assert.equal(tracks.get("alice/t1")?.proofreadStatus, "DONE");
});

test("worker: avoids merges that would split the user's cuts", async () => {
  const { deps, job, json } = workerWorld({ cuts: [{ start: 2, end: 3 }] }); // "air" (2-2.8) deleted, "table" (3-3.8) kept
  assert.equal(await runProofread(deps, job, quiet), "DONE");
  assert.equal((json.get("transcripts/alice/t1/words.json") as { words: Word[] }).words.length, 6);
});

test("worker: a job that is not current does nothing", async () => {
  for (const track of [{ proofreadJob: "job-2" }, { proofreadStatus: "DONE" as const }]) {
    const { deps, job, requests } = workerWorld(track);
    assert.equal(await runProofread(deps, job, quiet), undefined);
    assert.equal(requests.length, 0);
  }
});

test("worker: a model failure records FAILED and leaves words.json alone", async () => {
  const { deps, job, tracks, json, raw } = workerWorld();
  deps.model = { async generate() { throw new Error("AccessDenied"); } };
  assert.equal(await runProofread(deps, job, quiet), "FAILED");
  assert.equal(tracks.get("alice/t1")?.proofreadStatus, "FAILED");
  assert.match(tracks.get("alice/t1")?.proofreadError ?? "", /failed: \S/, "the reason is kept for the track page");
  assert.deepEqual(json.get("transcripts/alice/t1/words.json"), { words: raw });
});

test("worker: reverted while running, it puts the untouched words back and records nothing", async () => {
  const { deps, job, tracks, json, raw, setOnModel } = workerWorld();
  setOnModel(async () => { tracks.set("alice/t1", { ...tracks.get("alice/t1")!, proofreadStatus: "NONE" }); });
  assert.equal(await runProofread(deps, job, quiet), undefined);
  assert.equal(tracks.get("alice/t1")?.proofreadStatus, "NONE");
  assert.deepEqual(json.get("transcripts/alice/t1/words.json"), { words: raw });
});

test("worker: a linked post's script is used when present", async () => {
  const { deps, job, json, requests } = workerWorld({ post: { contentId: "c-1", title: "Airtable", url: null } });
  const raw = sentence(["we", "love", "air", "table", "a", "lot", "for", "planning", "the", "whole", "team's", "work."]);
  json.set("transcripts/alice/t1/words.raw.json", { words: raw });
  json.set("transcripts/alice/t1/script.json", { contentId: "c-1", script: "Honestly, we love Airtable a lot for planning the whole team's work." });
  assert.equal(await runProofread(deps, job, quiet), "DONE");
  assert.deepEqual(requests.map((r) => r.instructions), [SCRIPT_INSTRUCTIONS]);
  assert.match(requests[0]!.prompt, /<script_excerpt>\nHonestly, we love Airtable a lot for planning the whole team's work\.\n/);
  assert.equal((json.get("transcripts/alice/t1/words.json") as { words: Word[] }).words[2]!.text, "Airtable");
});

test("worker: without a post, or with a missing or mismatched script, it proofreads the old way", async () => {
  const cases: [Partial<Track>, unknown][] = [
    [{}, { contentId: "c-1", script: "Honestly, we love Airtable a lot for planning." }], // not linked: a leftover script is ignored
    [{ post: { contentId: "c-1", title: "T", url: null } }, undefined], // the script object is gone
    [{ post: { contentId: "c-2", title: "T", url: null } }, { contentId: "c-1", script: "Honestly, we love Airtable a lot for planning." }],
  ];
  for (const [track, stored] of cases) {
    const { deps, job, json, requests } = workerWorld(track);
    if (stored) json.set("transcripts/alice/t1/script.json", stored);
    const getJson = deps.storage.getJson;
    deps.storage.getJson = async (key) => { if (!json.has(key)) throw new Error("NoSuchKey"); return getJson(key); };
    assert.equal(await runProofread(deps, job, quiet), "DONE");
    assert.deepEqual(requests.map((r) => r.instructions), [GLOSSARY_INSTRUCTIONS, CORRECTION_INSTRUCTIONS]);
  }
});

test("captions use the proofread words", async () => {
  const { deps, job, json } = workerWorld();
  await runProofread(deps, job, quiet);
  const srt = buildSrt((json.get("transcripts/alice/t1/words.json") as { words: Word[] }).words, []);
  assert.match(srt, /we love Airtable a lot/);
});
