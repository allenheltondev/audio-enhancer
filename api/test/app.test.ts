import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeTranscript } from "../src/transcript.js";
import { CLAIM_STALE_MS, digestOf, handle, resendNarrations, type Deps, type ExportJob, type HttpEvent, type NarrationUpdate, type ProofreadJob, type Track, type TranscribeJobStatus } from "../src/app.js";
import { cutsDigest, editsDigest } from "../src/edits.js";
import { BookedError, type Booked, type BlogPostWithText } from "../src/booked.js";

function world() {
  const tracks = new Map<string, Track>();
  const objects = new Set<string>();
  const started: string[] = [];
  const json = new Map<string, unknown>();
  const jobs = new Map<string, TranscribeJobStatus>();
  const transcribed: { jobName: string; mediaKey: string; outputKey: string; maxSpeakers: number }[] = [];
  const exported: ExportJob[] = [];
  const proofreads: ProofreadJob[] = [];
  const activities: { userId: string; action: string; id: string }[] = [];
  const narrations: NarrationUpdate[] = [];
  const failing = { activity: false, narration: false };
  /** Runs once, between a guarded write being decided and landing: where another request can get in first. */
  const hooks: { beforeCommit?: () => Promise<void> } = {};
  let ids = 0;
  const deps: Deps = {
    tracks: {
      async put(track) { tracks.set(`${track.userId}/${track.trackId}`, track); },
      async patch(track, fields) {
        const key = `${track.userId}/${track.trackId}`;
        tracks.set(key, { ...tracks.get(key)!, ...fields }); // merge into what is stored, like a partial update
        return { ...track, ...fields };
      },
      async patchIf(track, fields, seq) {
        const key = `${track.userId}/${track.trackId}`;
        await hooks.beforeCommit?.();
        const stored = tracks.get(key)!;
        if (stored.narrated?.seq !== seq) return undefined;
        const next = { ...stored, ...fields };
        for (const name of Object.keys(fields) as (keyof Track)[]) if (fields[name] === undefined) delete next[name];
        tracks.set(key, next);
        return structuredClone(next); // the committed row, as ReturnValues ALL_NEW gives it
      },
      async get(userId, trackId) { return tracks.get(`${userId}/${trackId}`); },
      async list(userId) { return [...tracks.values()].filter((track) => track.userId === userId); },
      async unsent(limit) {
        return [...tracks.values()].filter((track) => track.unsent).slice(0, limit).map(({ userId, trackId }) => ({ userId, trackId }));
      },
    },
    storage: {
      async presignUpload(key, contentType) { return { url: "https://upload.example", fields: { key, "Content-Type": contentType } }; },
      async exists(key) { return objects.has(key) || json.has(key); },
      async presignDownload(key, filename) { return `https://download.example/${key}?name=${filename}`; },
      async presignInline(key) { return `https://inline.example/${key}`; },
      async getJson(key) { return structuredClone(json.get(key)); },
      async putJson(key, value) { json.set(key, structuredClone(value)); },
    },
    transcriber: {
      async start(jobName, mediaKey, outputKey, maxSpeakers) { transcribed.push({ jobName, mediaKey, outputKey, maxSpeakers }); jobs.set(jobName, "IN_PROGRESS"); },
      async status(jobName) { return jobs.get(jobName) ?? "FAILED"; },
    },
    enhancer: {
      async start(rawKey, _contentType, trackId) { started.push(rawKey); return { enhancedKey: `enhanced/${trackId}.out`, failureKey: `failed/${trackId}-error.out` }; },
    },
    exporter: {
      async start(job) { exported.push(job); },
    },
    proofreader: {
      async start(job) { proofreads.push(job); },
    },
    activity: {
      async track(userId, action, id) {
        if (failing.activity) throw new Error("EventBridge is down");
        activities.push({ userId, action, id });
      },
    },
    narration: {
      async report(update) {
        if (failing.narration) throw new Error("EventBridge is down");
        narrations.push(update);
      },
    },
    newId: () => `track-${++ids}`,
    now: () => "2026-01-01T00:00:00.000Z",
  };
  const call = async (user: string | undefined, routeKey: string, options: { trackId?: string; contentId?: string; body?: unknown } = {}) => {
    const event: HttpEvent = { routeKey, pathParameters: { trackId: options.trackId, contentId: options.contentId }, headers: { authorization: `Bearer token-of-${user}` },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      requestContext: user === undefined ? {} : { authorizer: { jwt: { claims: { sub: user } } } } };
    const result = await handle(deps, event);
    return { status: result.statusCode, body: JSON.parse(result.body) };
  };
  return { call, deps, objects, started, transcribed, json, jobs, exported, proofreads, tracks, activities, narrations, failing, hooks };
}
const upload = { filename: "my episode.m4a", contentType: "audio/mp4" };

test("upload, enhance, then download the result", async () => {
  const { call, objects, started } = world();
  const created = await call("alice", "POST /tracks", { body: upload });
  assert.equal(created.status, 201);
  assert.equal(created.body.track.status, "UPLOADING");
  assert.equal(created.body.upload.fields.key, "raw/alice/track-1/my_episode.m4a");

  assert.equal((await call("alice", "POST /tracks/{trackId}/enhance", { trackId: "track-1" })).status, 409);

  objects.add("raw/alice/track-1/my_episode.m4a");
  const enhancing = await call("alice", "POST /tracks/{trackId}/enhance", { trackId: "track-1" });
  assert.equal(enhancing.status, 202);
  assert.equal(enhancing.body.track.status, "ENHANCING");
  assert.equal(enhancing.body.track.enhancedUrl, undefined);

  await call("alice", "POST /tracks/{trackId}/enhance", { trackId: "track-1" });
  assert.equal(started.length, 1, "a second request while enhancing does not start another job");

  objects.add("enhanced/track-1.out");
  const done = await call("alice", "GET /tracks/{trackId}", { trackId: "track-1" });
  assert.equal(done.body.track.status, "ENHANCED");
  assert.match(done.body.track.enhancedUrl, /enhanced\/track-1\.out\?name=my episode-enhanced\.flac$/);
  assert.match(done.body.track.rawUrl, /raw\/alice\/track-1/);
  assert.deepEqual((await call("alice", "GET /tracks")).body.tracks.map((track: Track) => track.status), ["ENHANCED"]);
});

test("reporting the upload starts transcription and enhancement by itself, once", async () => {
  const { call, objects, started, transcribed } = world();
  await call("alice", "POST /tracks", { body: upload });
  assert.equal((await call("alice", "POST /tracks/{trackId}/uploaded", { trackId: "track-1" })).status, 409, "nothing is in S3 yet");
  assert.equal((await call("bob", "POST /tracks/{trackId}/uploaded", { trackId: "track-1" })).status, 404);

  objects.add("raw/alice/track-1/my_episode.m4a");
  const begun = await call("alice", "POST /tracks/{trackId}/uploaded", { trackId: "track-1" });
  assert.equal(begun.status, 200);
  assert.equal(begun.body.track.status, "ENHANCING");
  assert.equal(begun.body.track.transcriptStatus, "TRANSCRIBING");
  assert.match(begun.body.track.rawUrl, /raw\/alice\/track-1/, "the original is playable as soon as it is uploaded");

  await call("alice", "POST /tracks/{trackId}/uploaded", { trackId: "track-1" });
  await call("alice", "GET /tracks/{trackId}", { trackId: "track-1" });
  assert.equal(started.length, 1);
  assert.equal(transcribed.length, 1);
});

test("reading a track whose upload was never reported starts it too", async () => {
  const { call, objects, started, transcribed } = world();
  await call("alice", "POST /tracks", { body: upload });
  assert.equal((await call("alice", "GET /tracks/{trackId}", { trackId: "track-1" })).body.track.status, "UPLOADING");
  assert.equal(started.length, 0);

  objects.add("raw/alice/track-1/my_episode.m4a");
  const read = await call("alice", "GET /tracks/{trackId}", { trackId: "track-1" });
  assert.equal(read.body.track.status, "ENHANCING");
  assert.equal(read.body.track.transcriptStatus, "TRANSCRIBING");
  assert.equal(started.length, 1);
  assert.equal(transcribed.length, 1);
});

test("when the enhancement service cannot be reached the track says why, and the transcript still starts", async () => {
  const { call, deps, objects, transcribed } = world();
  const working = deps.enhancer.start;
  deps.enhancer.start = async () => { throw new Error("Endpoint audio-enhancer-production not found"); };
  await call("alice", "POST /tracks", { body: upload });
  objects.add("raw/alice/track-1/my_episode.m4a");

  const begun = await call("alice", "POST /tracks/{trackId}/uploaded", { trackId: "track-1" });
  assert.equal(begun.status, 200);
  assert.equal(begun.body.track.status, "FAILED");
  assert.match(begun.body.track.enhanceError, /enhancement service is not available/);
  assert.equal(begun.body.track.transcriptStatus, "TRANSCRIBING");
  assert.equal(transcribed.length, 1);

  const retry = await call("alice", "POST /tracks/{trackId}/enhance", { trackId: "track-1" });
  assert.equal(retry.status, 503, "a clear answer, not an internal error");
  assert.match(retry.body.message, /enhancement service is not available/);

  deps.enhancer.start = working;
  const enhancing = await call("alice", "POST /tracks/{trackId}/enhance", { trackId: "track-1" });
  assert.equal(enhancing.status, 202);
  assert.equal(enhancing.body.track.status, "ENHANCING");
  assert.equal(enhancing.body.track.enhanceError, undefined);
});

test("a second enhancement that cannot start keeps the enhanced version", async () => {
  const { call, deps, objects } = world();
  await call("alice", "POST /tracks", { body: upload });
  objects.add("raw/alice/track-1/my_episode.m4a");
  await call("alice", "POST /tracks/{trackId}/uploaded", { trackId: "track-1" });
  objects.add("enhanced/track-1.out");
  assert.equal((await call("alice", "GET /tracks/{trackId}", { trackId: "track-1" })).body.track.status, "ENHANCED");

  deps.enhancer.start = async () => { throw new Error("down"); };
  assert.equal((await call("alice", "POST /tracks/{trackId}/enhance", { trackId: "track-1" })).status, 503);
  const after = await call("alice", "GET /tracks/{trackId}", { trackId: "track-1" });
  assert.equal(after.body.track.status, "ENHANCED");
  assert.match(after.body.track.enhancedUrl, /enhanced\/track-1\.out/);
});

test("when Transcribe refuses the job the transcript is FAILED and enhancement still starts", async () => {
  const { call, deps, objects, started } = world();
  deps.transcriber.start = async () => { throw new Error("AccessDenied"); };
  await call("alice", "POST /tracks", { body: upload });
  objects.add("raw/alice/track-1/my_episode.m4a");
  const begun = await call("alice", "POST /tracks/{trackId}/uploaded", { trackId: "track-1" });
  assert.equal(begun.body.track.transcriptStatus, "FAILED");
  assert.equal(begun.body.track.status, "ENHANCING");
  assert.equal(started.length, 1);
  assert.equal((await call("alice", "POST /tracks/{trackId}/transcribe", { trackId: "track-1" })).status, 503);
});

test("a failure object marks the track failed, and it can be retried", async () => {
  const { call, objects, started } = world();
  await call("alice", "POST /tracks", { body: upload });
  objects.add("raw/alice/track-1/my_episode.m4a");
  await call("alice", "POST /tracks/{trackId}/enhance", { trackId: "track-1" });
  objects.add("failed/track-1-error.out");
  assert.equal((await call("alice", "GET /tracks/{trackId}", { trackId: "track-1" })).body.track.status, "FAILED");
  assert.equal((await call("alice", "POST /tracks/{trackId}/enhance", { trackId: "track-1" })).status, 202);
  assert.equal(started.length, 2);
});

test("tracks are private to their owner", async () => {
  const { call } = world();
  await call("alice", "POST /tracks", { body: upload });
  assert.equal((await call("bob", "GET /tracks/{trackId}", { trackId: "track-1" })).status, 404);
  assert.equal((await call("bob", "POST /tracks/{trackId}/enhance", { trackId: "track-1" })).status, 404);
  assert.deepEqual((await call("bob", "GET /tracks")).body.tracks, []);
  assert.equal((await call(undefined, "GET /tracks")).status, 401);
});

test("bad uploads are rejected", async () => {
  const { call } = world();
  assert.equal((await call("alice", "POST /tracks", { body: { filename: "a.exe", contentType: "application/x-msdownload" } })).status, 400);
  assert.equal((await call("alice", "POST /tracks", { body: { contentType: "audio/wav" } })).status, 400);
  assert.equal((await call("alice", "POST /tracks")).status, 400);
  const sneaky = await call("alice", "POST /tracks", { body: { filename: "../../etc/passwd.wav", contentType: "audio/wav" } });
  assert.equal(sneaky.body.upload.fields.key, "raw/alice/track-1/_.._etc_passwd.wav");
});

const providerOutput = { results: { items: [
  { type: "pronunciation", start_time: "0.42", end_time: "0.71", speaker_label: "spk_0", alternatives: [{ confidence: "0.99", content: "Hello" }] },
  { type: "punctuation", alternatives: [{ confidence: "0.0", content: "," }] },
  { type: "pronunciation", start_time: "0.80", end_time: "1.10", speaker_label: "spk_0", alternatives: [{ confidence: "0.87", content: "world" }] },
  { type: "punctuation", alternatives: [{ confidence: "0.0", content: "." }] },
  { type: "pronunciation", start_time: "1.50", end_time: "1.90", speaker_label: "spk_1", alternatives: [{ confidence: "0.95", content: "Hi" }] },
  { type: "pronunciation", start_time: "2.00", end_time: "2.30", alternatives: [{ confidence: "0.5", content: "there" }] },
] } };

test("the normalizer attaches punctuation to words and keeps speakers", () => {
  assert.deepEqual(normalizeTranscript(providerOutput), { words: [
    { text: "Hello,", start: 0.42, end: 0.71, confidence: 0.99, speaker: "spk_0" },
    { text: "world.", start: 0.8, end: 1.1, confidence: 0.87, speaker: "spk_0" },
    { text: "Hi", start: 1.5, end: 1.9, confidence: 0.95, speaker: "spk_1" },
    { text: "there", start: 2, end: 2.3, confidence: 0.5 },
  ] });
  assert.deepEqual(normalizeTranscript({}), { words: [] });
});

test("transcribe starts once, then refreshes to READY with a fetchable words file", async () => {
  const { call, objects, transcribed, json, jobs } = world();
  await call("alice", "POST /tracks", { body: upload });
  assert.equal((await call("alice", "GET /tracks/{trackId}", { trackId: "track-1" })).body.track.transcriptStatus, "NONE");
  assert.equal((await call("alice", "POST /tracks/{trackId}/transcribe", { trackId: "track-1" })).status, 409);

  objects.add("raw/alice/track-1/my_episode.m4a");
  const started = await call("alice", "POST /tracks/{trackId}/transcribe", { trackId: "track-1" });
  assert.equal(started.status, 202);
  assert.equal(started.body.track.transcriptStatus, "TRANSCRIBING");
  assert.equal(started.body.track.transcriptUrl, undefined);
  assert.equal(started.body.track.transcriptJob, undefined);
  assert.equal(transcribed[0]?.mediaKey, "raw/alice/track-1/my_episode.m4a");
  assert.equal(transcribed[0]?.outputKey, "transcripts/alice/track-1/provider.json");
  assert.equal(transcribed[0]?.maxSpeakers, 2);

  assert.equal((await call("alice", "POST /tracks/{trackId}/transcribe", { trackId: "track-1" })).status, 202);
  assert.equal(transcribed.length, 1, "no second job while transcribing");

  json.set("transcripts/alice/track-1/provider.json", providerOutput);
  jobs.set(transcribed[0]!.jobName, "COMPLETED");
  const done = await call("alice", "GET /tracks/{trackId}", { trackId: "track-1" });
  assert.equal(done.body.track.transcriptStatus, "READY");
  assert.equal(done.body.track.transcriptUrl, "https://inline.example/transcripts/alice/track-1/words.json");
  assert.deepEqual(json.get("transcripts/alice/track-1/words.json"), normalizeTranscript(providerOutput));
  assert.deepEqual(json.get("transcripts/alice/track-1/words.raw.json"), normalizeTranscript(providerOutput), "the untouched words are kept");

  assert.equal((await call("alice", "POST /tracks/{trackId}/transcribe", { trackId: "track-1" })).status, 202);
  assert.equal(transcribed.length, 2, "re-running after READY starts a new job");
  assert.notEqual(transcribed[0]!.jobName, transcribed[1]!.jobName);
});

test("a failed transcription job marks the transcript FAILED and can be retried", async () => {
  const { call, objects, transcribed, jobs } = world();
  await call("alice", "POST /tracks", { body: upload });
  objects.add("raw/alice/track-1/my_episode.m4a");
  await call("alice", "POST /tracks/{trackId}/transcribe", { trackId: "track-1" });
  jobs.set(transcribed[0]!.jobName, "FAILED");
  const failed = await call("alice", "GET /tracks/{trackId}", { trackId: "track-1" });
  assert.equal(failed.body.track.transcriptStatus, "FAILED");
  assert.equal(failed.body.track.transcriptUrl, undefined);
  assert.equal((await call("alice", "POST /tracks/{trackId}/transcribe", { trackId: "track-1" })).status, 202);
  assert.equal(transcribed.length, 2);
});

test("another user cannot transcribe a track", async () => {
  const { call, objects, transcribed } = world();
  await call("alice", "POST /tracks", { body: upload });
  objects.add("raw/alice/track-1/my_episode.m4a");
  assert.equal((await call("bob", "POST /tracks/{trackId}/transcribe", { trackId: "track-1" })).status, 404);
  assert.equal(transcribed.length, 0);
});

test("edits: a saved cut list comes back on the track", async () => {
  const { call } = world();
  await call("alice", "POST /tracks", { body: upload });
  assert.deepEqual((await call("alice", "GET /tracks/{trackId}", { trackId: "track-1" })).body.track.cuts, []);

  const cuts = [{ start: 1.5, end: 2.25 }, { start: 2.25, end: 3 }, { start: 12.4, end: 14.95 }];
  const saved = await call("alice", "PUT /tracks/{trackId}/edits", { trackId: "track-1", body: { cuts } });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.track.cuts, cuts);
  assert.deepEqual((await call("alice", "GET /tracks/{trackId}", { trackId: "track-1" })).body.track.cuts, cuts);

  assert.equal((await call("alice", "PUT /tracks/{trackId}/edits", { trackId: "track-1", body: { cuts: [] } })).status, 200);
  assert.deepEqual((await call("alice", "GET /tracks/{trackId}", { trackId: "track-1" })).body.track.cuts, []);
});

test("edits: invalid cut lists are rejected with a reason and change nothing", async () => {
  const { call } = world();
  await call("alice", "POST /tracks", { body: upload });
  const kept = [{ start: 1, end: 2 }];
  await call("alice", "PUT /tracks/{trackId}/edits", { trackId: "track-1", body: { cuts: kept } });
  const bad: [string, unknown][] = [
    ["no body", undefined],
    ["not an object", [1, 2]],
    ["missing cuts", {}],
    ["cuts not an array", { cuts: { start: 1, end: 2 } }],
    ["too many", { cuts: Array.from({ length: 5001 }, (_, i) => ({ start: i, end: i + 0.5 })) }],
    ["item not an object", { cuts: [3] }],
    ["string times", { cuts: [{ start: "1", end: "2" }] }],
    ["missing end", { cuts: [{ start: 1 }] }],
    ["non-finite (null after JSON)", { cuts: [{ start: 1, end: Infinity }] }],
    ["negative start", { cuts: [{ start: -0.5, end: 1 }] }],
    ["empty range", { cuts: [{ start: 2, end: 2 }] }],
    ["reversed range", { cuts: [{ start: 3, end: 2 }] }],
    ["unsorted", { cuts: [{ start: 5, end: 6 }, { start: 1, end: 2 }] }],
    ["overlapping", { cuts: [{ start: 1, end: 3 }, { start: 2.5, end: 4 }] }],
  ];
  for (const [name, body] of bad) {
    const result = await call("alice", "PUT /tracks/{trackId}/edits", { trackId: "track-1", body });
    assert.equal(result.status, 400, name);
    assert.equal(typeof result.body.message, "string", name);
  }
  assert.deepEqual((await call("alice", "GET /tracks/{trackId}", { trackId: "track-1" })).body.track.cuts, kept);
  const big = Array.from({ length: 5000 }, (_, i) => ({ start: i, end: i + 0.5 }));
  assert.equal((await call("alice", "PUT /tracks/{trackId}/edits", { trackId: "track-1", body: { cuts: big } })).status, 200, "5000 is allowed");
});

test("edits: another user cannot read or save a track's cuts", async () => {
  const { call } = world();
  await call("alice", "POST /tracks", { body: upload });
  await call("alice", "PUT /tracks/{trackId}/edits", { trackId: "track-1", body: { cuts: [{ start: 1, end: 2 }] } });
  assert.equal((await call("bob", "PUT /tracks/{trackId}/edits", { trackId: "track-1", body: { cuts: [] } })).status, 404);
  assert.equal((await call("bob", "GET /tracks/{trackId}", { trackId: "track-1" })).status, 404);
  assert.equal((await call(undefined, "PUT /tracks/{trackId}/edits", { trackId: "track-1", body: { cuts: [] } })).status, 401);
  assert.deepEqual((await call("alice", "GET /tracks/{trackId}", { trackId: "track-1" })).body.track.cuts, [{ start: 1, end: 2 }]);
});

test("edits: inserts are saved with the cuts, default to none, and old bodies with only cuts still work", async () => {
  const { call, tracks } = world();
  await call("alice", "POST /tracks", { body: upload });
  assert.deepEqual((await call("alice", "GET /tracks/{trackId}", { trackId: "track-1" })).body.track.inserts, []);
  const cuts = [{ start: 1.15, end: 2.65 }];
  const inserts = [{ at: 0.7, duration: 0.5 }, { at: 6, duration: 5 }];
  const saved = await call("alice", "PUT /tracks/{trackId}/edits", { trackId: "track-1", body: { cuts, inserts } });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.track.inserts, inserts);
  assert.deepEqual((await call("alice", "GET /tracks/{trackId}", { trackId: "track-1" })).body.track.inserts, inserts);
  // A track stored before inserts existed has none; a body without them clears them (the body is the whole edit).
  tracks.set("alice/track-1", { ...tracks.get("alice/track-1")!, inserts: undefined });
  assert.deepEqual((await call("alice", "GET /tracks/{trackId}", { trackId: "track-1" })).body.track.inserts, []);
  await call("alice", "PUT /tracks/{trackId}/edits", { trackId: "track-1", body: { cuts, inserts } });
  assert.equal((await call("alice", "PUT /tracks/{trackId}/edits", { trackId: "track-1", body: { cuts } })).status, 200);
  assert.deepEqual(tracks.get("alice/track-1")!.inserts, []);
});

test("edits: invalid insert lists are rejected with a reason and change nothing", async () => {
  const { call } = world();
  await call("alice", "POST /tracks", { body: upload });
  const kept = [{ at: 2, duration: 1 }];
  await call("alice", "PUT /tracks/{trackId}/edits", { trackId: "track-1", body: { cuts: [], inserts: kept } });
  const bad: [string, unknown][] = [
    ["not an array", { at: 1, duration: 1 }],
    ["too many", Array.from({ length: 1001 }, (_, i) => ({ at: i, duration: 0.5 }))],
    ["item not an object", [3]],
    ["string values", [{ at: "1", duration: 1 }]],
    ["missing duration", [{ at: 1 }]],
    ["negative at", [{ at: -1, duration: 1 }]],
    ["too short", [{ at: 1, duration: 0.05 }]],
    ["too long", [{ at: 1, duration: 5.5 }]],
    ["zero", [{ at: 1, duration: 0 }]],
    ["unsorted", [{ at: 5, duration: 1 }, { at: 1, duration: 1 }]],
    ["two at one point", [{ at: 1, duration: 1 }, { at: 1, duration: 2 }]],
  ];
  for (const [name, inserts] of bad) {
    const result = await call("alice", "PUT /tracks/{trackId}/edits", { trackId: "track-1", body: { cuts: [{ start: 9, end: 10 }], inserts } });
    assert.equal(result.status, 400, name);
    assert.match(result.body.message, /inserts/, name);
  }
  const track = (await call("alice", "GET /tracks/{trackId}", { trackId: "track-1" })).body.track;
  assert.deepEqual([track.cuts, track.inserts], [[], kept]);
});

const passage = (more: Record<string, unknown> = {}) => ({ id: "r1", takeId: "take-1", takeDurationSeconds: 5, original: { start: 2, end: 4 }, trim: { start: 0.5, end: 3.5 }, ...more });
const editsRoute = "PUT /tracks/{trackId}/edits";

test("edits: re-recorded passages are saved with the cuts, and a save that does not mention them leaves them alone", async () => {
  const { call } = world();
  await call("alice", "POST /tracks", { body: upload });
  const shown = async () => (await call("alice", "GET /tracks/{trackId}", { trackId: "track-1" })).body.track.replacements;
  assert.deepEqual(await shown(), [], "none on a track from before they existed");
  const replacements = [passage({ gainDb: -3, fadeInSeconds: 0.02, fadeOutSeconds: 0, takeWords: [{ text: "Hi.", start: 0.6, end: 1 }] }), passage({ id: "r2", original: { start: 4, end: 5 } })];
  const saved = await call("alice", editsRoute, { trackId: "track-1", body: { cuts: [], replacements: [{ ...replacements[0], extra: "dropped" }, replacements[1]] } });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.track.replacements, replacements);
  // The editor saves cuts and pauses only. A cut over a passage is saved too: it is the export that says so.
  await call("alice", editsRoute, { trackId: "track-1", body: { cuts: [{ start: 3, end: 6 }], inserts: [] } });
  assert.deepEqual(await shown(), replacements);
  await call("alice", editsRoute, { trackId: "track-1", body: { cuts: [], replacements: [] } });
  assert.deepEqual(await shown(), []);
});

test("edits: invalid re-recorded passages are rejected with a reason and change nothing", async () => {
  const { call } = world();
  await call("alice", "POST /tracks", { body: upload });
  await call("alice", editsRoute, { trackId: "track-1", body: { cuts: [], replacements: [passage()] } });
  const word = { text: "Hi", start: 1, end: 2 };
  const bad: [string, unknown][] = [
    ["not an array", passage()],
    ["too many", Array.from({ length: 201 }, (_, i) => passage({ id: `r${i}`, original: { start: i, end: i + 1 } }))],
    ["item not an object", ["r1"]],
    ["no id", [passage({ id: "" })]],
    ["a take id that would leave the track's folder", [passage({ takeId: "../../bob/track-9/take-1" })]],
    ["two with one id", [passage(), passage({ original: { start: 5, end: 6 } })]],
    ["no original", [passage({ original: undefined })]],
    ["empty original", [passage({ original: { start: 2, end: 2 } })]],
    ["reversed trim", [passage({ trim: { start: 3, end: 1 } })]],
    ["negative trim", [passage({ trim: { start: -1, end: 1 } })]],
    ["trim outside the take", [passage({ trim: { start: 1, end: 5.1 } })]],
    ["a take of unknown length", [passage({ takeDurationSeconds: undefined })]],
    ["unsorted", [passage({ original: { start: 6, end: 7 } }), passage({ id: "r2" })]],
    ["overlapping", [passage(), passage({ id: "r2", original: { start: 3.5, end: 5 } })]],
    ["gain not a number", [passage({ gainDb: "loud" })]],
    ["too loud", [passage({ gainDb: 24.1 })]],
    ["negative fade", [passage({ fadeOutSeconds: -0.1 })]],
    ["words not a list", [passage({ takeWords: "Hi" })]],
    ["a word without a time", [passage({ takeWords: [{ text: "Hi" }] })]],
    ["too many words", [passage({ takeWords: Array(1001).fill(word) }), passage({ id: "r2", original: { start: 5, end: 6 }, takeWords: Array(1000).fill(word) })]],
  ];
  for (const [name, replacements] of bad) {
    const result = await call("alice", editsRoute, { trackId: "track-1", body: { cuts: [{ start: 9, end: 10 }], replacements } });
    assert.equal(result.status, 400, name);
    assert.match(result.body.message, /replacements/, name);
  }
  const track = (await call("alice", "GET /tracks/{trackId}", { trackId: "track-1" })).body.track;
  assert.deepEqual([track.cuts, track.replacements], [[], [passage()]]);
});

test("export: another take, trim, gain or fade makes the export and the published file out of date", async () => {
  const w = bookedWorld();
  await w.call("alice", "POST /tracks", { body: upload });
  w.objects.add("raw/alice/track-1/my_episode.m4a");
  w.deps.publisher = { async publish(_source, name) { return `https://pub.example/${name}`; } };
  const track = () => w.tracks.get("alice/track-1")!;
  const save = (more: Record<string, unknown>) => w.call("alice", editsRoute, { trackId: "track-1", body: { cuts: [{ start: 6, end: 7 }], replacements: [passage(more)] } });
  await save({});
  w.tracks.set("alice/track-1", { ...track(), status: "UPLOADED", duration: 10, post: { contentId: "c-2", title: "T", url: null, slug: "my-post" } });
  const publish = () => w.call("alice", "POST /tracks/{trackId}/publish", { trackId: "track-1" });
  await publish();
  assert.equal(track().export!.cutsDigest, digestOf(track()));
  assert.notEqual(track().export!.cutsDigest, cutsDigest([{ start: 6, end: 7 }]));
  w.tracks.set("alice/track-1", { ...track(), export: { ...track().export!, status: "READY" } });
  await w.call("alice", "GET /tracks/{trackId}", { trackId: "track-1" }); // publishes it

  const row = async () => (await w.call("alice", "GET /tracks")).body.tracks[0];
  const first = await row();
  assert.deepEqual([first.exportCurrent, first.publishCurrent, first.edited], [true, true, true]);
  assert.equal(first.editedDuration, 10 - 1 - 2 + 3, "a second cut, and two seconds that became three");
  for (const change of [{ takeId: "take-2" }, { trim: { start: 0.5, end: 3 } }, { gainDb: 2 }, { fadeInSeconds: 0.1 }, { fadeOutSeconds: 0.1 }]) {
    await save(change);
    const changed = await row();
    assert.deepEqual([changed.exportCurrent, changed.publishCurrent], [false, false], JSON.stringify(change));
    await save({});
    assert.equal((await row()).exportCurrent, true, "and back");
  }
  // Publishing uses the export there is only while it has the takes as they are now.
  assert.equal((await publish()).status, 200);
  assert.equal(w.exported.length, 1);
  await save({ takeId: "take-2" });
  assert.equal((await publish()).status, 202);
  assert.equal(w.exported.length, 2);

  // The worker could not play that take: its reason is shown, for the export and for the publication that waited for it.
  const error = "The passage re-recorded at 0:02.0 has no take that can be played.";
  w.tracks.set("alice/track-1", { ...track(), export: { ...track().export!, status: "FAILED", error } });
  const failed = (await w.call("alice", "GET /tracks/{trackId}", { trackId: "track-1" })).body.track;
  assert.deepEqual([failed.export.status, failed.export.error, failed.publication.status, failed.publication.error], ["FAILED", error, "FAILED", error]);
});

test("export: the digest covers inserts, and equals the cut digest without them", async () => {
  const { call } = await uploaded();
  const cuts = [{ start: 1, end: 2 }];
  await call("alice", "PUT /tracks/{trackId}/edits", { trackId: "track-1", body: { cuts, inserts: [{ at: 3, duration: 0.5 }] } });
  const started = await call("alice", exportRoute, { trackId: "track-1", body: { format: "wav" } });
  assert.equal(started.body.track.export.cutsDigest, editsDigest(cuts, [{ at: 3, duration: 0.5 }]));
  assert.notEqual(started.body.track.export.cutsDigest, cutsDigest(cuts));
  assert.equal(editsDigest(cuts, []), cutsDigest(cuts));
});

test("saving edits while a status refresh is in flight keeps both changes", async () => {
  const { call, objects, deps } = world();
  await call("alice", "POST /tracks", { body: upload });
  objects.add("raw/alice/track-1/my_episode.m4a");
  await call("alice", "POST /tracks/{trackId}/enhance", { trackId: "track-1" });
  objects.add("enhanced/track-1.out");
  // A poll reads the track, then an edit is saved before the poll writes the new status.
  const exists = deps.storage.exists;
  let saved = false;
  deps.storage.exists = async (key) => {
    if (!saved) { saved = true; await call("alice", "PUT /tracks/{trackId}/edits", { trackId: "track-1", body: { cuts: [{ start: 1, end: 2 }] } }); }
    return exists(key);
  };
  await call("alice", "GET /tracks/{trackId}", { trackId: "track-1" });
  const after = await call("alice", "GET /tracks/{trackId}", { trackId: "track-1" });
  assert.equal(after.body.track.status, "ENHANCED");
  assert.deepEqual(after.body.track.cuts, [{ start: 1, end: 2 }]);
});

const exportRoute = "POST /tracks/{trackId}/export";
async function uploaded() {
  const w = world();
  await w.call("alice", "POST /tracks", { body: upload });
  w.objects.add("raw/alice/track-1/my_episode.m4a");
  return w;
}

test("export: validates the body, needs the upload and the enhanced audio it asks for", async () => {
  const w = world();
  await w.call("alice", "POST /tracks", { body: upload });
  assert.equal((await w.call("alice", exportRoute, { trackId: "track-1", body: { format: "mp3" } })).status, 409, "upload not finished");
  w.objects.add("raw/alice/track-1/my_episode.m4a");
  for (const body of [undefined, {}, { format: "ogg" }, { format: "mp3", source: "studio" }]) {
    assert.equal((await w.call("alice", exportRoute, { trackId: "track-1", body })).status, 400, JSON.stringify(body));
  }
  const notEnhanced = await w.call("alice", exportRoute, { trackId: "track-1", body: { format: "mp3", source: "enhanced" } });
  assert.equal(notEnhanced.status, 409);
  assert.equal(w.exported.length, 0);
});

test("export: defaults to the original before enhancement, starts the worker once, and hides storage details", async () => {
  const { call, exported, tracks } = await uploaded();
  await call("alice", "PUT /tracks/{trackId}/edits", { trackId: "track-1", body: { cuts: [{ start: 1, end: 2 }] } });
  const started = await call("alice", exportRoute, { trackId: "track-1", body: { format: "wav" } });
  assert.equal(started.status, 202);
  assert.deepEqual(exported, [{ userId: "alice", trackId: "track-1", exportId: "track-2" }]);
  assert.deepEqual(started.body.track.export, {
    status: "RUNNING", format: "wav", source: "raw", startedAt: "2026-01-01T00:00:00.000Z", cutsDigest: cutsDigest([{ start: 1, end: 2 }]),
  });
  assert.deepEqual(tracks.get("alice/track-1")?.export, {
    exportId: "track-2", status: "RUNNING", format: "wav", source: "raw", startedAt: "2026-01-01T00:00:00.000Z",
    audioKey: "exports/alice/track-1/track-2.wav", cutsDigest: cutsDigest([{ start: 1, end: 2 }]),
  });

  const again = await call("alice", exportRoute, { trackId: "track-1", body: { format: "mp3" } });
  assert.equal(again.status, 202);
  assert.equal(again.body.track.export.format, "wav", "the running export is reported, not replaced");
  assert.equal(exported.length, 1, "no second worker while one is running");
});

test("export: defaults to the enhanced audio once there is some, and raw can still be asked for", async () => {
  const { call, objects, exported, deps } = await uploaded();
  await call("alice", "POST /tracks/{trackId}/enhance", { trackId: "track-1" });
  objects.add("enhanced/track-1.out");
  const started = await call("alice", exportRoute, { trackId: "track-1", body: { format: "mp3" } });
  assert.equal(started.body.track.export.source, "enhanced", "the enhancement finishing is noticed by the export request itself");
  const track = (await deps.tracks.get("alice", "track-1"))!;
  await deps.tracks.patch(track, { export: { ...track.export!, status: "READY" } });
  const raw = await call("alice", exportRoute, { trackId: "track-1", body: { format: "mp3", source: "raw" } });
  assert.equal(raw.body.track.export.source, "raw");
  assert.equal(exported.length, 2);
});

test("export: a finished export has download links named after the track", async () => {
  const { call, deps } = await uploaded();
  await call("alice", exportRoute, { trackId: "track-1", body: { format: "mp3" } });
  const track = (await deps.tracks.get("alice", "track-1"))!;
  await deps.tracks.patch(track, { export: { ...track.export!, status: "READY" } });
  const ready = (await call("alice", "GET /tracks/{trackId}", { trackId: "track-1" })).body.track.export;
  assert.equal(ready.status, "READY");
  assert.equal(ready.audioUrl, "https://download.example/exports/alice/track-1/track-2.mp3?name=my episode-edited.mp3");
  assert.equal(ready.captionsUrl, undefined, "no captions without a transcript");

  await deps.tracks.patch(track, { export: { ...track.export!, status: "READY", captionsKey: "exports/alice/track-1/track-2.srt" } });
  const withCaptions = (await call("alice", "GET /tracks/{trackId}", { trackId: "track-1" })).body.track.export;
  assert.equal(withCaptions.captionsUrl, "https://download.example/exports/alice/track-1/track-2.srt?name=my episode.srt");

  await deps.tracks.patch(track, { export: { ...track.export!, status: "FAILED", captionsKey: "exports/alice/track-1/track-2.srt" } });
  const failed = (await call("alice", "GET /tracks/{trackId}", { trackId: "track-1" })).body.track.export;
  assert.equal(failed.audioUrl, undefined);
  assert.equal(failed.captionsUrl, undefined);
});

test("export: one RUNNING for more than 20 minutes is reported and stored as FAILED, and can be retried", async () => {
  const { call, deps, exported, tracks } = await uploaded();
  await call("alice", exportRoute, { trackId: "track-1", body: { format: "mp3" } });
  deps.now = () => "2026-01-01T00:19:59.000Z";
  assert.equal((await call("alice", "GET /tracks/{trackId}", { trackId: "track-1" })).body.track.export.status, "RUNNING");
  deps.now = () => "2026-01-01T00:20:01.000Z";
  assert.equal((await call("alice", "GET /tracks/{trackId}", { trackId: "track-1" })).body.track.export.status, "FAILED");
  assert.equal(tracks.get("alice/track-1")?.export?.status, "FAILED");
  const retried = await call("alice", exportRoute, { trackId: "track-1", body: { format: "mp3" } });
  assert.equal(retried.body.track.export.status, "RUNNING");
  assert.equal(exported.length, 2);
});

test("export: a stale RUNNING export does not block a new one even without a poll in between", async () => {
  const { call, deps, exported } = await uploaded();
  await call("alice", exportRoute, { trackId: "track-1", body: { format: "mp3" } });
  deps.now = () => "2026-01-01T01:00:00.000Z";
  assert.equal((await call("alice", exportRoute, { trackId: "track-1", body: { format: "wav" } })).body.track.export.format, "wav");
  assert.equal(exported.length, 2);
});

test("export: if the worker cannot be invoked the export is FAILED rather than stuck", async () => {
  const { deps, tracks } = await uploaded();
  deps.exporter.start = async () => { throw new Error("throttled"); };
  await assert.rejects(handle(deps, { routeKey: exportRoute, pathParameters: { trackId: "track-1" }, body: JSON.stringify({ format: "mp3" }),
    requestContext: { authorizer: { jwt: { claims: { sub: "alice" } } } } }), /throttled/);
  assert.equal(tracks.get("alice/track-1")?.export?.status, "FAILED");
});

test("export: another user cannot export or see a track", async () => {
  const { call, exported } = await uploaded();
  assert.equal((await call("bob", exportRoute, { trackId: "track-1", body: { format: "mp3" } })).status, 404);
  assert.equal((await call(undefined, exportRoute, { trackId: "track-1", body: { format: "mp3" } })).status, 401);
  assert.equal(exported.length, 0);
});

// ---------------------------------------------------------------------------------------------
// Proofreading

const proofreadRoute = "POST /tracks/{trackId}/proofread";
const revertAllRoute = "DELETE /tracks/{trackId}/proofread";
const revertRoute = "POST /tracks/{trackId}/proofread/revert";
const wordsKey = "transcripts/alice/track-1/words.json";
const rawKey = "transcripts/alice/track-1/words.raw.json";

/** A track whose transcription has just completed (not yet noticed by a poll). */
async function transcribed() {
  const w = await uploaded();
  await w.call("alice", "POST /tracks/{trackId}/transcribe", { trackId: "track-1" });
  w.json.set("transcripts/alice/track-1/provider.json", providerOutput);
  w.jobs.set(w.transcribed[0]!.jobName, "COMPLETED");
  return w;
}
const get = async (w: { call: ReturnType<typeof world>["call"] }) => (await w.call("alice", "GET /tracks/{trackId}", { trackId: "track-1" })).body.track;

/** What the worker would leave behind: words.json with "world." corrected to "word." and DONE. */
async function proofreadDone(w: Awaited<ReturnType<typeof transcribed>>) {
  await get(w);
  const words = normalizeTranscript(providerOutput).words;
  words[1] = { ...words[1]!, text: "word.", original: "world." };
  words[3] = { ...words[3]!, text: "their", original: "there" };
  w.json.set(wordsKey, { words });
  const track = w.tracks.get("alice/track-1")!;
  w.tracks.set("alice/track-1", { ...track, proofreadStatus: "DONE", proofreadCorrections: 2, transcriptRevision: (track.transcriptRevision ?? 0) + 1 });
}

test("list: each recording says where it stands and how long it is, and finished work is noticed there", async () => {
  const w = await transcribed();
  // Nothing has opened the track since transcription finished: the list itself notices.
  const [first] = (await w.call("alice", "GET /tracks")).body.tracks;
  const length = normalizeTranscript(providerOutput).words.at(-1)!.end;
  assert.equal(first.transcriptStatus, "READY");
  assert.equal(first.proofreadStatus, "RUNNING");
  assert.equal(first.duration, length);
  assert.equal(first.editedDuration, length);
  assert.equal(first.edited, false);
  assert.equal(first.exportCurrent, false);
  assert.equal(first.postTitle, undefined);
  assert.equal(first.userId, undefined, "summaries carry no storage details");
  assert.equal(first.rawKey, undefined);

  const cut = { start: 0, end: Math.min(0.25, length / 2) };
  assert.equal((await w.call("alice", "PUT /tracks/{trackId}/edits", { trackId: "track-1", body: { cuts: [cut] } })).status, 200);
  const [edited] = (await w.call("alice", "GET /tracks")).body.tracks;
  assert.equal(edited.edited, true);
  assert.ok(Math.abs(edited.editedDuration - (length - cut.end)) < 1e-9);
});

test("proofread: starts automatically when the transcript becomes READY", async () => {
  const w = await transcribed();
  const before = (await w.call("alice", "GET /tracks/{trackId}", { trackId: "track-1" })).body.track;
  assert.equal(before.transcriptStatus, "READY");
  assert.equal(before.proofreadStatus, "RUNNING");
  assert.equal(before.corrections, 0);
  assert.equal(before.transcriptRevision, 1);
  assert.equal(before.proofreadJob, undefined, "the job id is not shown");
  assert.equal(w.proofreads.length, 1);
  assert.deepEqual(w.proofreads[0], { userId: "alice", trackId: "track-1", jobId: w.tracks.get("alice/track-1")!.proofreadJob });
  await get(w);
  assert.equal(w.proofreads.length, 1, "later polls do not start another");
});

test("proofread: if the worker cannot be invoked the transcript is still READY and proofreading is FAILED", async () => {
  const w = await transcribed();
  w.deps.proofreader.start = async () => { throw new Error("throttled"); };
  const track = await get(w);
  assert.equal(track.transcriptStatus, "READY");
  assert.equal(track.transcriptUrl, "https://inline.example/transcripts/alice/track-1/words.json");
  assert.equal(track.proofreadStatus, "FAILED");
  // An explicit retry that also cannot invoke says so.
  assert.equal((await w.call("alice", proofreadRoute, { trackId: "track-1" })).status, 503);
  w.deps.proofreader.start = async (job) => { w.proofreads.push(job); };
  const retried = await w.call("alice", proofreadRoute, { trackId: "track-1" });
  assert.equal(retried.status, 202);
  assert.equal(retried.body.track.proofreadStatus, "RUNNING");
});

test("proofread: needs a READY transcript, and does not start twice while running", async () => {
  const w = await uploaded();
  assert.equal((await w.call("alice", proofreadRoute, { trackId: "track-1" })).status, 409);
  assert.equal((await w.call("alice", revertAllRoute, { trackId: "track-1" })).status, 409);
  const t = await transcribed();
  const running = await t.call("alice", proofreadRoute, { trackId: "track-1" }); // the request itself notices the transcript is done
  assert.equal(running.status, 202);
  assert.equal(running.body.track.proofreadStatus, "RUNNING");
  assert.equal(t.proofreads.length, 1, "the automatic start only");
  assert.equal((await t.call("alice", proofreadRoute, { trackId: "track-1" })).status, 202);
  assert.equal(t.proofreads.length, 1);
});

test("proofread: running again after DONE starts a new job, keeping the untouched words", async () => {
  const w = await transcribed();
  await proofreadDone(w);
  const done = await get(w);
  assert.equal(done.proofreadStatus, "DONE");
  assert.equal(done.corrections, 2);
  const again = await w.call("alice", proofreadRoute, { trackId: "track-1" });
  assert.equal(again.body.track.proofreadStatus, "RUNNING");
  assert.equal(w.proofreads.length, 2);
  assert.notEqual(w.proofreads[0]!.jobId, w.proofreads[1]!.jobId);
  assert.deepEqual(w.json.get(rawKey), normalizeTranscript(providerOutput));
});

test("proofread: tracks transcribed before proofreading existed get their words kept as the untouched copy first", async () => {
  const w = await transcribed();
  await get(w);
  w.json.delete(rawKey);
  const track = w.tracks.get("alice/track-1")!;
  w.tracks.set("alice/track-1", { ...track, proofreadStatus: undefined });
  assert.equal((await get(w)).proofreadStatus, "NONE");
  await w.call("alice", proofreadRoute, { trackId: "track-1" });
  assert.deepEqual(w.json.get(rawKey), normalizeTranscript(providerOutput));
});

test("proofread: one RUNNING for more than 20 minutes is reported and stored as FAILED, and can be run again", async () => {
  const w = await transcribed();
  await get(w);
  w.deps.now = () => "2026-01-01T00:19:59.000Z";
  assert.equal((await get(w)).proofreadStatus, "RUNNING");
  w.deps.now = () => "2026-01-01T00:20:01.000Z";
  assert.equal((await get(w)).proofreadStatus, "FAILED");
  assert.equal(w.tracks.get("alice/track-1")?.proofreadStatus, "FAILED");
  w.deps.now = () => "2026-01-01T02:00:00.000Z";
  assert.equal((await w.call("alice", proofreadRoute, { trackId: "track-1" })).body.track.proofreadStatus, "RUNNING");
  assert.equal(w.proofreads.length, 2);
});

test("proofread: revert all puts the untouched words back and sets NONE", async () => {
  const w = await transcribed();
  await proofreadDone(w);
  const revision = (await get(w)).transcriptRevision;
  const reverted = await w.call("alice", revertAllRoute, { trackId: "track-1" });
  assert.equal(reverted.status, 200);
  assert.equal(reverted.body.track.proofreadStatus, "NONE");
  assert.equal(reverted.body.track.corrections, 0);
  assert.equal(reverted.body.track.transcriptRevision, revision + 1, "tells the web app to fetch the words again");
  assert.deepEqual(w.json.get(wordsKey), normalizeTranscript(providerOutput));
  // Reverting while a run is in progress cancels it: the worker's job is no longer RUNNING.
  await w.call("alice", proofreadRoute, { trackId: "track-1" });
  await w.call("alice", revertAllRoute, { trackId: "track-1" });
  assert.equal(w.tracks.get("alice/track-1")?.proofreadStatus, "NONE");
});

test("proofread: reverting single corrections restores Transcribe's text and keeps the indices", async () => {
  const w = await transcribed();
  assert.equal((await w.call("alice", revertRoute, { trackId: "track-1", body: { indices: [1] } })).status, 409, "nothing to revert while running");
  await proofreadDone(w);
  const revision = (await get(w)).transcriptRevision;
  const result = await w.call("alice", revertRoute, { trackId: "track-1", body: { indices: [1, 2] } }); // word 2 was never corrected
  assert.equal(result.status, 200);
  assert.equal(result.body.track.corrections, 1);
  assert.equal(result.body.track.transcriptRevision, revision + 1);
  const words = (w.json.get(wordsKey) as { words: { text: string; original?: string }[] }).words;
  assert.equal(words.length, 4);
  assert.deepEqual(words.map((x) => x.text), ["Hello,", "world.", "Hi", "their"]);
  assert.equal(words[1]!.original, undefined);
  assert.equal(words[3]!.original, "there");
  const again = await w.call("alice", revertRoute, { trackId: "track-1", body: { indices: [1] } });
  assert.equal(again.status, 200, "reverting again changes nothing");
  assert.equal(again.body.track.transcriptRevision, revision + 1);
});

test("proofread: invalid revert requests are rejected and change nothing", async () => {
  const w = await transcribed();
  await proofreadDone(w);
  const before = structuredClone(w.json.get(wordsKey));
  for (const body of [undefined, {}, { indices: [] }, { indices: "1" }, { indices: [4] }, { indices: [-1] }, { indices: [1.5] }, { indices: ["1"] }]) {
    assert.equal((await w.call("alice", revertRoute, { trackId: "track-1", body })).status, 400, JSON.stringify(body));
  }
  assert.deepEqual(w.json.get(wordsKey), before);
});

test("proofread: another user cannot start, revert or see it", async () => {
  const w = await transcribed();
  await proofreadDone(w);
  for (const [route, body] of [[proofreadRoute, undefined], [revertAllRoute, undefined], [revertRoute, { indices: [1] }]] as const) {
    assert.equal((await w.call("bob", route, { trackId: "track-1", body })).status, 404, route);
    assert.equal((await w.call(undefined, route, { trackId: "track-1", body })).status, 401, route);
  }
  assert.equal(w.proofreads.length, 1);
  assert.equal((await get(w)).corrections, 2);
});

test("activity: finishing enhancement is reported once, with a stable id, and not again on later refreshes", async () => {
  const { call, objects, activities } = world();
  await call("alice", "POST /tracks", { body: upload });
  objects.add("raw/alice/track-1/my_episode.m4a");
  await call("alice", "POST /tracks/{trackId}/enhance", { trackId: "track-1" });
  await call("alice", "GET /tracks/{trackId}", { trackId: "track-1" });
  assert.deepEqual(activities, [], "still enhancing");
  objects.add("enhanced/track-1.out");
  for (let i = 0; i < 3; i++) await call("alice", "GET /tracks/{trackId}", { trackId: "track-1" });
  assert.deepEqual(activities, [{ userId: "alice", action: "recording.enhanced", id: "audio-enhancer:recording.enhanced:track-1:enhanced/track-1.out" }]);
});

test("activity: a failed enhancement reports nothing", async () => {
  const { call, objects, activities } = world();
  await call("alice", "POST /tracks", { body: upload });
  objects.add("raw/alice/track-1/my_episode.m4a");
  await call("alice", "POST /tracks/{trackId}/enhance", { trackId: "track-1" });
  objects.add("failed/track-1-error.out");
  await call("alice", "GET /tracks/{trackId}", { trackId: "track-1" });
  assert.deepEqual(activities, []);
});

test("activity: a ready transcript is reported once per job, and a failed one not at all", async () => {
  const { call, objects, transcribed, json, jobs, activities } = world();
  await call("alice", "POST /tracks", { body: upload });
  objects.add("raw/alice/track-1/my_episode.m4a");
  await call("alice", "POST /tracks/{trackId}/transcribe", { trackId: "track-1" });
  const first = transcribed[0]!.jobName;
  jobs.set(first, "FAILED");
  await call("alice", "GET /tracks/{trackId}", { trackId: "track-1" });
  assert.deepEqual(activities, []);

  await call("alice", "POST /tracks/{trackId}/transcribe", { trackId: "track-1" });
  const second = transcribed[1]!.jobName;
  assert.notEqual(second, first);
  assert.deepEqual(activities, [], "still transcribing");
  json.set("transcripts/alice/track-1/provider.json", providerOutput);
  jobs.set(second, "COMPLETED");
  for (let i = 0; i < 3; i++) await call("alice", "GET /tracks/{trackId}", { trackId: "track-1" });
  assert.deepEqual(activities, [{ userId: "alice", action: "recording.transcribed", id: `audio-enhancer:recording.transcribed:track-1:${second}` }]);
});

test("activity: a failure to report it does not fail the request or lose the transition", async () => {
  const { call, objects, activities, failing, transcribed, json, jobs } = world();
  failing.activity = true;
  await call("alice", "POST /tracks", { body: upload });
  objects.add("raw/alice/track-1/my_episode.m4a");
  await call("alice", "POST /tracks/{trackId}/enhance", { trackId: "track-1" });
  objects.add("enhanced/track-1.out");
  const enhanced = await call("alice", "GET /tracks/{trackId}", { trackId: "track-1" });
  assert.equal(enhanced.status, 200);
  assert.equal(enhanced.body.track.status, "ENHANCED");

  await call("alice", "POST /tracks/{trackId}/transcribe", { trackId: "track-1" });
  json.set("transcripts/alice/track-1/provider.json", providerOutput);
  jobs.set(transcribed[0]!.jobName, "COMPLETED");
  const transcript = await call("alice", "GET /tracks/{trackId}", { trackId: "track-1" });
  assert.equal(transcript.status, 200);
  assert.equal(transcript.body.track.transcriptStatus, "READY");
  assert.equal(transcript.body.track.proofreadStatus, "RUNNING", "proofreading still starts");
  assert.deepEqual(activities, []);
});

// ---------------------------------------------------------------------------------------------
// Linking a Booked blog post

const postRoute = "PUT /tracks/{trackId}/post";
const unlinkRoute = "DELETE /tracks/{trackId}/post";
const scriptKey = "transcripts/alice/track-1/script.json";
const POSTS: BlogPostWithText[] = [
  { contentId: "c-2", title: "Studio sound at home", publishDate: "2026-11-02", status: "draft", url: "https://blog.example/studio", slug: "studio", markdown: "# Studio sound\n\nA **quiet** room, and [a mic](https://x.example).\n\n```sh\nffmpeg -i in.wav\n```" },
  { contentId: "c-1", title: "Only code", publishDate: "2026-10-01", status: "published", url: null, slug: null, markdown: "```\nnothing to read\n```" },
];

/** A world with Booked turned on; `failWith` makes every Booked call fail. */
function bookedWorld() {
  const w = world();
  const calls: { op: string; authorization: string }[] = [];
  const state: { failWith?: BookedError } = {};
  const booked: Booked = {
    async listPosts(authorization) {
      calls.push({ op: "list", authorization });
      if (state.failWith) throw state.failWith;
      return POSTS.map(({ markdown: _m, ...post }) => post);
    },
    async getPost(authorization, contentId) {
      calls.push({ op: `get ${contentId}`, authorization });
      if (state.failWith) throw state.failWith;
      const post = POSTS.find((p) => p.contentId === contentId);
      if (!post) throw new BookedError("not_found", "no such post");
      return post;
    },
  };
  w.deps.booked = booked;
  return { ...w, calls, state };
}

test("booked: lists posts with the caller's own token, and says the feature is on", async () => {
  const w = bookedWorld();
  const listed = await w.call("alice", "GET /posts");
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.posts.map((p: { contentId: string }) => p.contentId), ["c-2", "c-1"]);
  assert.equal(listed.body.posts[0].markdown, undefined);
  assert.deepEqual(w.calls, [{ op: "list", authorization: "Bearer token-of-alice" }]);
  await w.call("alice", "POST /tracks", { body: upload });
  assert.equal((await get(w)).bookedEnabled, true);
});

test("booked: a post's spoken text can be read before any recording exists, for the recorder", async () => {
  const w = bookedWorld();
  const read = await w.call("alice", "GET /posts/{contentId}/script", { contentId: "c-2" });
  assert.equal(read.status, 200);
  assert.deepEqual({ ...read.body, markdown: undefined }, { contentId: "c-2", title: "Studio sound at home", script: "Studio sound\n\nA quiet room, and a mic.", markdown: undefined });
  assert.equal(typeof read.body.markdown, "string");
  assert.doesNotMatch(read.body.markdown, /\{\{/, "no Hugo shortcodes in what the recorder renders");
  assert.match(read.body.markdown, /A \*\*quiet\*\* room/);
  assert.deepEqual(w.calls, [{ op: "get c-2", authorization: "Bearer token-of-alice" }]);
  w.state.failWith = new BookedError("not_found", "gone");
  assert.equal((await w.call("alice", "GET /posts/{contentId}/script", { contentId: "nope" })).status, 404);
  assert.equal((await world().call("alice", "GET /posts/{contentId}/script", { contentId: "c-2" })).status, 404, "off without Booked");
});

test("booked: linking stores the post on the track and its spoken text next to the transcript", async () => {
  const w = bookedWorld();
  await w.call("alice", "POST /tracks", { body: upload });
  const linked = await w.call("alice", postRoute, { trackId: "track-1", body: { contentId: "c-2" } });
  assert.equal(linked.status, 200);
  assert.deepEqual(linked.body.track.post, { contentId: "c-2", title: "Studio sound at home", url: "https://blog.example/studio", slug: "studio" });
  assert.deepEqual(w.json.get(scriptKey), { contentId: "c-2", script: "Studio sound\n\nA quiet room, and a mic." });
  assert.deepEqual(w.calls, [{ op: "get c-2", authorization: "Bearer token-of-alice" }]);
  assert.equal(w.proofreads.length, 0, "no transcript yet: the run after transcription reads the script");
  assert.deepEqual((await get(w)).post, linked.body.track.post);

  const unlinked = await w.call("alice", unlinkRoute, { trackId: "track-1" });
  assert.equal(unlinked.status, 200);
  assert.equal(unlinked.body.track.post, undefined);
  assert.equal(w.tracks.get("alice/track-1")!.post, undefined);
  assert.equal((await w.call("alice", unlinkRoute, { trackId: "track-1" })).status, 200, "unlinking twice is fine");
  assert.equal(w.proofreads.length, 0);
});

test("booked: linking keeps fields another request changed meanwhile (a partial update)", async () => {
  const w = bookedWorld();
  await w.call("alice", "POST /tracks", { body: upload });
  const getPost = w.deps.booked!.getPost;
  w.deps.booked!.getPost = async (authorization, id) => {
    await w.call("alice", "PUT /tracks/{trackId}/edits", { trackId: "track-1", body: { cuts: [{ start: 1, end: 2 }] } });
    return getPost(authorization, id);
  };
  await w.call("alice", postRoute, { trackId: "track-1", body: { contentId: "c-2" } });
  const track = w.tracks.get("alice/track-1")!;
  assert.deepEqual(track.cuts, [{ start: 1, end: 2 }]);
  assert.equal(track.post?.contentId, "c-2");
});

test("booked: bad requests, missing posts, posts with nothing to read and other users' tracks change nothing", async () => {
  const w = bookedWorld();
  await w.call("alice", "POST /tracks", { body: upload });
  assert.equal((await w.call("alice", postRoute, { trackId: "track-1", body: {} })).status, 400);
  assert.equal((await w.call("alice", postRoute, { trackId: "track-1", body: { contentId: "nope" } })).status, 404);
  assert.equal((await w.call("alice", postRoute, { trackId: "track-1", body: { contentId: "c-1" } })).status, 422);
  assert.equal((await w.call("bob", postRoute, { trackId: "track-1", body: { contentId: "c-2" } })).status, 404);
  assert.equal((await w.call("bob", unlinkRoute, { trackId: "track-1" })).status, 404);
  assert.equal(w.tracks.get("alice/track-1")!.post, undefined);
  assert.equal(w.json.has(scriptKey), false);
});

test("booked: a token Booked refuses is a 403 the app can explain (never our own 401), and an outage is a 502", async () => {
  const w = bookedWorld();
  await w.call("alice", "POST /tracks", { body: upload });
  w.state.failWith = new BookedError("unauthorized", "refused");
  for (const [route, options] of [["GET /posts", {}], [postRoute, { trackId: "track-1", body: { contentId: "c-2" } }]] as const) {
    const refused = await w.call("alice", route, options);
    assert.equal(refused.status, 403);
    assert.equal(refused.body.code, "BOOKED_UNAUTHORIZED");
    assert.match(refused.body.message, /Booked doesn't accept this app's sign-in yet/);
  }
  w.state.failWith = new BookedError("unavailable", "down");
  const down = await w.call("alice", "GET /posts");
  assert.equal(down.status, 502);
  assert.equal(down.body.code, "BOOKED_UNAVAILABLE");
  assert.equal(w.tracks.get("alice/track-1")!.post, undefined);
});

test("booked: with no Booked API URL the feature is off: no posts, no linking, and the track says so", async () => {
  const w = world();
  await w.call("alice", "POST /tracks", { body: upload });
  assert.equal((await get(w)).bookedEnabled, false);
  assert.equal((await w.call("alice", "GET /posts")).status, 404);
  assert.equal((await w.call("alice", postRoute, { trackId: "track-1", body: { contentId: "c-2" } })).status, 404);
  assert.equal((await w.call("alice", unlinkRoute, { trackId: "track-1" })).status, 200, "unlinking needs no Booked");
});

// Off-script audio

const offScriptRoute = "GET /tracks/{trackId}/offscript";

test("booked: linking a post to a transcribed track proofreads again, replacing a run in progress", async () => {
  const w = await transcribed();
  w.deps.booked = bookedWorld().deps.booked;
  await get(w); // notices the finished transcription, which starts the first run
  const first = w.tracks.get("alice/track-1")!.proofreadJob;
  assert.equal(w.proofreads.length, 1, "the run that followed transcription, without a post");

  const linked = await w.call("alice", postRoute, { trackId: "track-1", body: { contentId: "c-2" } });
  assert.equal(linked.status, 200);
  assert.equal(linked.body.track.proofreadStatus, "RUNNING");
  assert.equal(w.proofreads.length, 2);
  const second = w.tracks.get("alice/track-1")!.proofreadJob;
  assert.notEqual(second, first, "a new job, so the earlier run's result is ignored");
  assert.deepEqual(w.proofreads[1], { userId: "alice", trackId: "track-1", jobId: second });

  await w.call("alice", unlinkRoute, { trackId: "track-1" });
  assert.equal(w.proofreads.length, 2, "unlinking does not start one");
});

test("booked: a recording started from a post is linked before any audio arrives", async () => {
  const w = bookedWorld();
  const created = await w.call("alice", "POST /tracks", { body: { ...upload, contentId: "c-2" } });
  assert.equal(created.status, 201);
  assert.equal(created.body.track.post.contentId, "c-2");
  assert.equal(w.tracks.get("alice/track-1")!.post!.contentId, "c-2");
  assert.ok([...w.json.keys()].some((key) => key.includes("track-1") && key.includes("script")), "the post's text is saved for proofreading");
  const list = await w.call("alice", "GET /tracks");
  assert.equal(list.body.bookedEnabled, true);
  assert.equal(list.body.tracks[0].postTitle, created.body.track.post.title);

  const missing = await w.call("alice", "POST /tracks", { body: { ...upload, contentId: "nope" } });
  assert.equal(missing.status, 404);
  assert.equal(w.tracks.size, 1, "no recording is created when the post cannot be read");

  const off = world();
  assert.equal((await off.call("alice", "POST /tracks", { body: { ...upload, contentId: "c-2" } })).status, 404, "Booked is not connected");
  assert.equal((await off.call("alice", "GET /tracks")).body.bookedEnabled, false);
});

test("publish: copies a current MP3 export to the public bucket under the post's slug, starting the export when there is none", async () => {
  const route = "POST /tracks/{trackId}/publish";
  const w = bookedWorld();
  await w.call("alice", "POST /tracks", { body: upload });
  assert.equal((await w.call("alice", route, { trackId: "track-1" })).status, 404, "no public bucket configured");
  const published: { sourceKey: string; name: string }[] = [];
  let fail = false;
  w.deps.publisher = { async publish(sourceKey, name) {
    if (fail) throw new Error("AccessDenied");
    published.push({ sourceKey, name });
    return `https://pub.example/${name}`;
  } };
  w.objects.add(w.tracks.get("alice/track-1")!.rawKey);
  const unlinked = await w.call("alice", route, { trackId: "track-1" });
  assert.equal(unlinked.status, 409);
  assert.match(unlinked.body.message, /Link the blog post/);

  // Linked before slugs were kept: the name comes from the post's URL.
  const track = () => w.tracks.get("alice/track-1")!;
  w.tracks.set("alice/track-1", { ...track(), status: "UPLOADED", post: { contentId: "c-2", title: "T", url: "https://blog.example/posts/My-Post/" } });
  const started = await w.call("alice", route, { trackId: "track-1" });
  assert.equal(started.status, 202);
  assert.equal(started.body.track.publication.status, "PENDING");
  assert.equal(started.body.track.publishName, "my_post.mp3");
  assert.deepEqual([track().export!.format, track().export!.source, track().export!.status], ["mp3", "raw", "RUNNING"]);
  assert.equal(w.exported.length, 1);
  assert.equal((await w.call("alice", route, { trackId: "track-1" })).status, 202, "asking again while it waits changes nothing");
  assert.equal(w.exported.length, 1);
  assert.equal(published.length, 0);

  // The worker finishes; the next look at the track publishes it.
  w.tracks.set("alice/track-1", { ...track(), export: { ...track().export!, status: "READY" } });
  const seen = await w.call("alice", "GET /tracks/{trackId}", { trackId: "track-1" });
  assert.deepEqual(published, [{ sourceKey: track().export!.audioKey, name: "my_post.mp3" }]);
  assert.equal(seen.body.track.publication.status, "DONE");
  assert.equal(seen.body.track.publication.url, "https://pub.example/my_post.mp3");
  const [row] = (await w.call("alice", "GET /tracks")).body.tracks;
  assert.deepEqual([row.publishStatus, row.publishCurrent], ["DONE", true]);

  // Nothing changed: publishing again reuses the export. A slug from Booked wins over the URL.
  w.tracks.set("alice/track-1", { ...track(), post: { ...track().post!, slug: "booked-slug" } });
  assert.equal((await w.call("alice", route, { trackId: "track-1" })).status, 200);
  assert.equal(w.exported.length, 1);
  assert.equal(published[1]!.name, "booked_slug.mp3");

  // New edits: the published file is out of date, and publishing renders again.
  await w.call("alice", "PUT /tracks/{trackId}/edits", { trackId: "track-1", body: { cuts: [{ start: 1, end: 2 }] } });
  assert.equal((await w.call("alice", "GET /tracks")).body.tracks[0].publishCurrent, false);
  assert.equal((await w.call("alice", route, { trackId: "track-1" })).status, 202);
  assert.equal(w.exported.length, 2);
  // The copy fails: the reason is kept for the page.
  fail = true;
  w.tracks.set("alice/track-1", { ...track(), export: { ...track().export!, status: "READY" } });
  const failed = (await w.call("alice", "GET /tracks/{trackId}", { trackId: "track-1" })).body.track.publication;
  assert.equal(failed.status, "FAILED");
  assert.match(failed.error, /AccessDenied/);
  // The export fails: so does a publication waiting for it.
  fail = false;
  await w.call("alice", "PUT /tracks/{trackId}/edits", { trackId: "track-1", body: { cuts: [] } });
  await w.call("alice", route, { trackId: "track-1" });
  w.tracks.set("alice/track-1", { ...track(), export: { ...track().export!, status: "FAILED" } });
  assert.equal((await w.call("alice", "GET /tracks/{trackId}", { trackId: "track-1" })).body.track.publication.status, "FAILED");
});

test("suggestions: read from what the proofreading worker stored, and only for a finished run", async () => {
  const w = await transcribed();
  const route = "GET /tracks/{trackId}/suggestions";
  assert.equal((await w.call("bob", route, { trackId: "track-1" })).status, 404);
  assert.deepEqual((await w.call("alice", route, { trackId: "track-1" })).body.suggestions, [], "none before a run finishes");
  const stored = [{ start: 1, end: 2.5, kind: "false_start", reason: "Restarts" }];
  w.json.set("transcripts/alice/track-1/suggestions.json", { suggestions: stored });
  assert.deepEqual((await w.call("alice", route, { trackId: "track-1" })).body.suggestions, [], "a run in progress has not written its own yet");
  w.tracks.set("alice/track-1", { ...w.tracks.get("alice/track-1")!, transcriptStatus: "READY", proofreadStatus: "DONE", transcriptRevision: 4 });
  const done = await w.call("alice", route, { trackId: "track-1" });
  assert.deepEqual(done.body, { transcriptRevision: 4, suggestions: stored });
});

test("offscript: flags what the linked post does not have, for the words on screen, and follows new words and posts", async () => {
  const w = bookedWorld();
  await w.call("alice", "POST /tracks", { body: upload });
  assert.equal((await w.call("alice", offScriptRoute, { trackId: "track-1" })).status, 409, "no transcript yet");
  const track = w.tracks.get("alice/track-1")!;
  w.tracks.set("alice/track-1", { ...track, transcriptStatus: "READY", transcriptRevision: 3 });
  const text = "A quiet room, hold on let me check, and a mic.";
  w.json.set(wordsKey, { words: text.split(" ").map((t, i) => ({ text: t, start: i, end: i + 0.5 })) });
  const unlinked = await w.call("alice", offScriptRoute, { trackId: "track-1" });
  assert.equal(unlinked.status, 409);
  assert.match(unlinked.body.message, /No blog post/);

  await w.call("alice", postRoute, { trackId: "track-1", body: { contentId: "c-2" } }); // "Studio sound. A quiet room, and a mic."
  const checked = await w.call("alice", offScriptRoute, { trackId: "track-1" });
  assert.equal(checked.status, 200);
  assert.deepEqual(checked.body.offScript, { transcriptRevision: 3, contentId: "c-2", wordCount: 11, words: [3, 4, 5, 6, 7] });

  // New words (proofreading, a revert) are read again: the result is always for the current words.json.
  w.json.set(wordsKey, { words: "A quiet room, and a mic.".split(" ").map((t, i) => ({ text: t, start: i, end: i + 0.5 })) });
  w.tracks.set("alice/track-1", { ...w.tracks.get("alice/track-1")!, transcriptRevision: 4 });
  assert.deepEqual((await w.call("alice", offScriptRoute, { trackId: "track-1" })).body.offScript,
    { transcriptRevision: 4, contentId: "c-2", wordCount: 6, words: [] });

  assert.equal((await w.call("bob", offScriptRoute, { trackId: "track-1" })).status, 404);
  await w.call("alice", unlinkRoute, { trackId: "track-1" });
  assert.equal((await w.call("alice", offScriptRoute, { trackId: "track-1" })).status, 409);
});

test("offscript: a post whose text is missing or belongs to another post is a 409, not a guess", async () => {
  const w = bookedWorld();
  await w.call("alice", "POST /tracks", { body: upload });
  w.tracks.set("alice/track-1", { ...w.tracks.get("alice/track-1")!, transcriptStatus: "READY", post: { contentId: "c-2", title: "t", url: null } });
  w.json.set(wordsKey, { words: [] });
  const missing = await w.call("alice", offScriptRoute, { trackId: "track-1" });
  assert.equal(missing.status, 409);
  assert.match(missing.body.message, /Link the post again/);
  w.json.set(scriptKey, { contentId: "c-9", script: "Other text." });
  assert.equal((await w.call("alice", offScriptRoute, { trackId: "track-1" })).status, 409);
  // Storage that throws for a missing object (S3's NoSuchKey) reads as missing too.
  w.json.delete(scriptKey);
  const getJson = w.deps.storage.getJson;
  w.deps.storage.getJson = async (key) => { if (key === scriptKey) throw new Error("NoSuchKey"); return getJson(key); };
  const originalError = console.error;
  console.error = () => {};
  try {
    assert.equal((await w.call("alice", offScriptRoute, { trackId: "track-1" })).status, 409);
  } finally {
    console.error = originalError;
  }
});

/** A Booked world with one more post to move a recording to, kept out of POSTS so the listing tests are unchanged. */
function twoPostWorld() {
  const w = bookedWorld();
  const { getPost } = w.deps.booked!;
  w.deps.booked!.getPost = async (authorization, contentId) => contentId === "c-3"
    ? { contentId: "c-3", title: "Second post", publishDate: null, status: "draft", url: null, slug: "second", markdown: "Words to read." }
    : getPost(authorization, contentId);
  return w;
}

/** Makes the world's clock move a second on every reading, so each change has its own time. */
function ticking(w: ReturnType<typeof world>) {
  let seconds = 0;
  w.deps.now = () => new Date(Date.UTC(2026, 0, 1) + ++seconds * 1000).toISOString();
}

/** A recording of c-2 whose audio has landed and which Booked has been told about. */
async function narrated(w: ReturnType<typeof twoPostWorld>) {
  await w.call("alice", "POST /tracks", { body: { ...upload, contentId: "c-2" } });
  w.objects.add(w.tracks.get("alice/track-1")!.rawKey);
  await w.call("alice", "GET /tracks/{trackId}", { trackId: "track-1" });
}

/** The same, enhanced: publishing waits for an enhancement that is running. */
async function enhancedNarration(w: ReturnType<typeof twoPostWorld>) {
  await narrated(w);
  w.objects.add("enhanced/track-1.out");
  await w.call("alice", "GET /tracks/{trackId}", { trackId: "track-1" });
  w.narrations.length = 0;
}

const brief = (updates: NarrationUpdate[]) => updates.map((n) => [n.contentId, n.status]);
const increasing = (updates: NarrationUpdate[]) => updates.every((n, i) => i === 0 || n.occurredAt >= updates[i - 1]!.occurredAt);

test("narration: Booked hears of a recording once its audio has landed, not when the upload is only promised", async () => {
  const w = twoPostWorld();
  ticking(w);
  await w.call("alice", "POST /tracks", { body: { ...upload, contentId: "c-2" } });
  assert.deepEqual(w.narrations, [], "an upload that may never arrive is not a narration");
  // Moving or dropping the link before any audio exists says nothing either.
  await w.call("alice", "PUT /tracks/{trackId}/post", { trackId: "track-1", body: { contentId: "c-3" } });
  await w.call("alice", "DELETE /tracks/{trackId}/post", { trackId: "track-1" });
  await w.call("alice", "PUT /tracks/{trackId}/post", { trackId: "track-1", body: { contentId: "c-2" } });
  assert.deepEqual(w.narrations, []);

  w.objects.add(w.tracks.get("alice/track-1")!.rawKey);
  for (let i = 0; i < 2; i++) await w.call("alice", "GET /tracks/{trackId}", { trackId: "track-1" });
  assert.deepEqual(brief(w.narrations), [["c-2", "recorded"]], "once, when the upload is seen");
  assert.deepEqual(w.narrations[0], { userId: "alice", contentId: "c-2", trackId: "track-1", status: "recorded", occurredAt: w.tracks.get("alice/track-1")!.narrated!.at });
});

test("narration: Booked is told when a recording is enhanced, moved to another post and unlinked", async () => {
  const w = twoPostWorld();
  ticking(w);
  await narrated(w);
  w.objects.add("enhanced/track-1.out");
  for (let i = 0; i < 2; i++) await w.call("alice", "GET /tracks/{trackId}", { trackId: "track-1" });
  assert.deepEqual(brief(w.narrations), [["c-2", "recorded"], ["c-2", "enhanced"]], "once, not on every refresh");

  // Linking the same post again repeats its state; a different post takes the recording from the first.
  await w.call("alice", "PUT /tracks/{trackId}/post", { trackId: "track-1", body: { contentId: "c-2" } });
  await w.call("alice", "PUT /tracks/{trackId}/post", { trackId: "track-1", body: { contentId: "c-3" } });
  await w.call("alice", "DELETE /tracks/{trackId}/post", { trackId: "track-1" });
  await w.call("alice", "DELETE /tracks/{trackId}/post", { trackId: "track-1" });
  assert.deepEqual(brief(w.narrations).slice(2), [["c-2", "enhanced"], ["c-2", "unlinked"], ["c-3", "enhanced"], ["c-3", "unlinked"]], "an unlinked recording reports nothing more");
  assert.ok(increasing(w.narrations));

  // A recording with no post, and a link that fails, say nothing.
  w.narrations.length = 0;
  await w.call("alice", "POST /tracks", { body: upload });
  await w.call("alice", "PUT /tracks/{trackId}/post", { trackId: "track-2", body: { contentId: "nope" } });
  assert.deepEqual(w.narrations, []);
});

test("narration: every change of a recording carries a later time, even when the clock stands still", async () => {
  const w = twoPostWorld(); // its clock never moves
  await narrated(w);
  await w.call("alice", "PUT /tracks/{trackId}/post", { trackId: "track-1", body: { contentId: "c-3" } });
  await w.call("alice", "DELETE /tracks/{trackId}/post", { trackId: "track-1" });
  const times = [...new Set(w.narrations.map((n) => n.occurredAt))];
  assert.deepEqual(times, ["2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.001Z", "2026-01-01T00:00:00.002Z"]);
  assert.deepEqual(brief(w.narrations), [["c-2", "recorded"], ["c-2", "unlinked"], ["c-3", "recorded"], ["c-3", "unlinked"]]);
});

test("narration: a publication keeps its own time, however often and however late it is reported", async () => {
  const w = twoPostWorld();
  ticking(w);
  w.deps.publisher = { async publish(_sourceKey, name) { return `https://pub.example/${name}`; } };
  await enhancedNarration(w);
  const track = () => w.tracks.get("alice/track-1")!;
  assert.equal((await w.call("alice", "POST /tracks/{trackId}/publish", { trackId: "track-1" })).status, 202);
  assert.equal(w.narrations.length, 0, "nothing is public yet");
  w.tracks.set("alice/track-1", { ...track(), export: { ...track().export!, status: "READY" } });
  for (let i = 0; i < 2; i++) await w.call("alice", "GET /tracks/{trackId}", { trackId: "track-1" });
  const publishedAt = track().publication!.publishedAt!;
  assert.deepEqual(w.narrations, [{ userId: "alice", contentId: "c-2", trackId: "track-1", status: "published",
    audioUrl: "https://pub.example/studio.mp3", publishedAt, occurredAt: track().narrated!.at }]);

  // Linked again much later: the link is new, the file is as old as it was.
  w.narrations.length = 0;
  await w.call("alice", "PUT /tracks/{trackId}/post", { trackId: "track-1", body: { contentId: "c-2" } });
  assert.deepEqual(w.narrations.map((n) => [n.status, n.audioUrl, n.publishedAt]), [["published", "https://pub.example/studio.mp3", publishedAt]]);
  assert.ok(w.narrations[0]!.occurredAt > publishedAt);

  // Moved to another post: the first keeps its file and loses the recording; the second does not inherit the file.
  w.narrations.length = 0;
  await w.call("alice", "PUT /tracks/{trackId}/post", { trackId: "track-1", body: { contentId: "c-3" } });
  assert.deepEqual(w.narrations.map((n) => [n.contentId, n.status, n.audioUrl, n.publishedAt]),
    [["c-2", "unlinked", "https://pub.example/studio.mp3", publishedAt], ["c-3", "enhanced", undefined, undefined]]);
});

for (const [what, leave] of [["moved to another post", { route: "PUT /tracks/{trackId}/post", body: { contentId: "c-3" } }], ["unlinked", { route: "DELETE /tracks/{trackId}/post", body: undefined }]] as const) {
  test(`narration: a publication started for one post is reported for that post when the recording is ${what} before it finishes`, async () => {
    const w = twoPostWorld();
    ticking(w);
    const copied: string[] = [];
    w.deps.publisher = { async publish(_sourceKey, name) { copied.push(name); return `https://pub.example/${name}`; } };
    await enhancedNarration(w);
    const track = () => w.tracks.get("alice/track-1")!;
    assert.equal((await w.call("alice", "POST /tracks/{trackId}/publish", { trackId: "track-1" })).status, 202);
    assert.equal(track().publication!.contentId, "c-2", "the publication remembers its post");

    await w.call("alice", leave.route, { trackId: "track-1", body: leave.body });
    w.narrations.length = 0;
    w.tracks.set("alice/track-1", { ...track(), export: { ...track().export!, status: "READY" } });
    await w.call("alice", "GET /tracks/{trackId}", { trackId: "track-1" });

    assert.deepEqual(copied, ["studio.mp3"], "the file goes out under the first post's name");
    const first = w.narrations.filter((n) => n.contentId === "c-2");
    assert.deepEqual(first.map((n) => [n.status, n.audioUrl, n.publishedAt]), [["unlinked", "https://pub.example/studio.mp3", track().publication!.publishedAt]],
      "the first post learns of its public file though the recording has left it");
    assert.ok(w.narrations.every((n) => n.contentId === "c-2" || n.audioUrl === undefined), "no other post is given the file");
    assert.deepEqual(w.narrations.filter((n) => n.contentId === "c-3").map((n) => n.status), what === "unlinked" ? [] : ["enhanced"]);
  });
}

test("narration: an enhancement check that was overtaken by an unlink does not bring the recording back", async () => {
  const w = twoPostWorld();
  ticking(w);
  await narrated(w);
  assert.equal(w.tracks.get("alice/track-1")!.status, "ENHANCING");
  w.objects.add("enhanced/track-1.out");
  // The check has read the linked track and seen the file; the unlink lands before its write does.
  w.hooks.beforeCommit = async () => {
    w.hooks.beforeCommit = undefined;
    await w.call("alice", "DELETE /tracks/{trackId}/post", { trackId: "track-1" });
  };
  const seen = await w.call("alice", "GET /tracks/{trackId}", { trackId: "track-1" });
  assert.equal(seen.body.track.status, "ENHANCED", "the enhancement is still recorded");
  assert.equal(seen.body.track.post, undefined, "and the unlink is not undone");
  assert.deepEqual(brief(w.narrations), [["c-2", "recorded"], ["c-2", "unlinked"]], "nothing says enhanced for the post it left");
});

test("narration: an enhancement check that was overtaken by a relink reports the post that is linked now", async () => {
  const w = twoPostWorld();
  ticking(w);
  await narrated(w);
  w.objects.add("enhanced/track-1.out");
  w.hooks.beforeCommit = async () => {
    w.hooks.beforeCommit = undefined;
    await w.call("alice", "PUT /tracks/{trackId}/post", { trackId: "track-1", body: { contentId: "c-3" } });
  };
  await w.call("alice", "GET /tracks/{trackId}", { trackId: "track-1" });
  assert.deepEqual(brief(w.narrations), [["c-2", "recorded"], ["c-2", "unlinked"], ["c-3", "recorded"], ["c-3", "enhanced"]]);
  assert.ok(increasing(w.narrations));
  assert.equal(w.tracks.get("alice/track-1")!.post!.contentId, "c-3");
});

test("narration: two link changes at once are applied one after the other, each on what the other left", async () => {
  const w = twoPostWorld();
  ticking(w);
  await narrated(w);
  // A move to c-3 is decided on the track linked to c-2; an unlink lands first.
  w.hooks.beforeCommit = async () => {
    w.hooks.beforeCommit = undefined;
    await w.call("alice", "DELETE /tracks/{trackId}/post", { trackId: "track-1" });
  };
  assert.equal((await w.call("alice", "PUT /tracks/{trackId}/post", { trackId: "track-1", body: { contentId: "c-3" } })).status, 200);
  assert.deepEqual(brief(w.narrations), [["c-2", "recorded"], ["c-2", "unlinked"], ["c-3", "recorded"]], "c-2 is told once that it lost the recording");
  assert.ok(new Set(w.narrations.map((n) => n.occurredAt)).size === 3 && increasing(w.narrations));
  assert.equal(w.tracks.get("alice/track-1")!.narrated!.seq, 3);
});

test("narration: what Booked could not be told is kept and sent on the next look at the recording", async () => {
  const w = twoPostWorld();
  ticking(w);
  w.failing.narration = true;
  await narrated(w);
  // The unlink's update names the post the track no longer knows about, so it must be kept as it was.
  assert.equal((await w.call("alice", "DELETE /tracks/{trackId}/post", { trackId: "track-1" })).status, 200);
  assert.equal(w.tracks.get("alice/track-1")!.post, undefined, "the change itself is saved");
  assert.deepEqual(w.narrations, []);
  const kept = w.tracks.get("alice/track-1")!.outbox!;
  assert.deepEqual(brief(kept), [["c-2", "recorded"], ["c-2", "unlinked"]]);

  w.failing.narration = false;
  const seen = await w.call("alice", "GET /tracks/{trackId}", { trackId: "track-1" });
  assert.deepEqual(w.narrations, kept, "sent in order, with the times of the changes, not of the sending");
  assert.equal(w.tracks.get("alice/track-1")!.outbox, undefined);
  assert.equal(seen.body.track.outbox, undefined);
  assert.equal(seen.body.track.narrated, undefined, "bookkeeping is not shown to the web app");
  await w.call("alice", "GET /tracks/{trackId}", { trackId: "track-1" });
  assert.equal(w.narrations.length, 2, "and not sent again");
});

test("narration: a later change sends what an earlier failure left behind", async () => {
  const w = twoPostWorld();
  ticking(w);
  w.failing.narration = true;
  await narrated(w);
  w.failing.narration = false;
  await w.call("alice", "PUT /tracks/{trackId}/post", { trackId: "track-1", body: { contentId: "c-3" } });
  assert.deepEqual(brief(w.narrations), [["c-2", "recorded"], ["c-2", "unlinked"], ["c-3", "recorded"]]);
  assert.equal(w.tracks.get("alice/track-1")!.outbox, undefined);
});

/** A publisher whose copies finish only when the test lets them. */
function deferredPublisher(w: ReturnType<typeof world>) {
  const copies: { name: string; finish: () => void }[] = [];
  w.deps.publisher = { publish: (_sourceKey, name) => new Promise((resolve) => {
    copies.push({ name, finish: () => resolve(`https://pub.example/${name}`) });
  }) };
  return copies;
}
/** Lets everything that can run without the test's help do so. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const exportReady = (w: ReturnType<typeof world>) => {
  const track = w.tracks.get("alice/track-1")!;
  w.tracks.set("alice/track-1", { ...track, export: { ...track.export!, status: "READY" } });
};

test("publish: two looks at a publication whose export is ready copy and report the file once", async () => {
  const w = twoPostWorld();
  ticking(w);
  await enhancedNarration(w);
  const copies = deferredPublisher(w);
  assert.equal((await w.call("alice", "POST /tracks/{trackId}/publish", { trackId: "track-1" })).status, 202);
  exportReady(w);

  const detail = w.call("alice", "GET /tracks/{trackId}", { trackId: "track-1" });
  const list = w.call("alice", "GET /tracks");
  await settle();
  assert.equal(copies.length, 1, "only the look that claimed the publication copies its file");
  copies[0]!.finish();
  const states = [(await detail).body.track.publication.status, (await list).body.tracks[0].publishStatus].sort();
  assert.deepEqual(states, ["DONE", "PENDING"], "one look published it; the other left it waiting");
  assert.equal(copies.length, 1);
  assert.deepEqual(w.narrations.map((n) => [n.contentId, n.status, n.audioUrl]), [["c-2", "published", "https://pub.example/studio.mp3"]]);
});

test("publish: a copy that finishes after its publication was replaced leaves the newer one waiting", async () => {
  const w = twoPostWorld();
  let time = Date.UTC(2026, 0, 1);
  w.deps.now = () => new Date(time += 1000).toISOString();
  await enhancedNarration(w);
  const copies = deferredPublisher(w);
  const track = () => w.tracks.get("alice/track-1")!;
  await w.call("alice", "POST /tracks/{trackId}/publish", { trackId: "track-1" });
  const first = track().publication!.jobId;
  exportReady(w);

  // One look claims the copy and stalls. Its claim goes stale, and a second look takes over and finishes.
  const stalled = w.call("alice", "GET /tracks/{trackId}", { trackId: "track-1" });
  await settle();
  const again = w.call("alice", "GET /tracks/{trackId}", { trackId: "track-1" });
  await settle();
  assert.equal(copies.length, 1, "a live claim is respected");
  await again;
  time += CLAIM_STALE_MS;
  const takeover = w.call("alice", "GET /tracks/{trackId}", { trackId: "track-1" });
  await settle();
  copies[1]!.finish();
  assert.equal((await takeover).body.track.publication.status, "DONE");
  assert.deepEqual(brief(w.narrations), [["c-2", "published"]]);

  // The recording moves to another post, is edited, and is published again: a new request, waiting for a new export.
  await w.call("alice", "PUT /tracks/{trackId}/post", { trackId: "track-1", body: { contentId: "c-3" } });
  await w.call("alice", "PUT /tracks/{trackId}/edits", { trackId: "track-1", body: { cuts: [{ start: 1, end: 2 }] } });
  assert.equal((await w.call("alice", "POST /tracks/{trackId}/publish", { trackId: "track-1" })).status, 202);
  const second = track().publication!;
  assert.notEqual(second.jobId, first);
  assert.deepEqual([second.status, second.contentId, second.exportId], ["PENDING", "c-3", track().export!.exportId]);
  w.narrations.length = 0;

  // Now the stalled copy of the first request finishes. It no longer holds the publication, so it records nothing.
  copies[0]!.finish();
  await stalled;
  assert.deepEqual(track().publication, second, "the newer request is still waiting, untouched");
  assert.equal(w.narrations.length, 0, "and Booked is told nothing twice");

  // The newer request then publishes for its own post.
  exportReady(w);
  const done = w.call("alice", "GET /tracks/{trackId}", { trackId: "track-1" });
  await settle();
  copies[2]!.finish();
  assert.deepEqual([(await done).body.track.publication.status, track().publication!.contentId, track().publication!.jobId], ["DONE", "c-3", second.jobId]);
  assert.deepEqual(w.narrations.map((n) => [n.contentId, n.status, n.audioUrl]), [["c-3", "published", "https://pub.example/second.mp3"]]);
});

test("publish: a failure seen for a publication that has been replaced does not fail the newer one", async () => {
  const w = twoPostWorld();
  ticking(w);
  await enhancedNarration(w);
  let fail = true;
  w.deps.publisher = { async publish(_sourceKey, name) { if (fail) throw new Error("AccessDenied"); return `https://pub.example/${name}`; } };
  const track = () => w.tracks.get("alice/track-1")!;
  await w.call("alice", "POST /tracks/{trackId}/publish", { trackId: "track-1" });
  const stale = structuredClone(track()); // what a slow look read
  w.tracks.set("alice/track-1", { ...track(), export: { ...track().export!, status: "FAILED" } });
  assert.equal((await w.call("alice", "GET /tracks/{trackId}", { trackId: "track-1" })).body.track.publication.status, "FAILED");

  fail = false;
  assert.equal((await w.call("alice", "POST /tracks/{trackId}/publish", { trackId: "track-1" })).status, 202);
  const second = track().publication!;
  // The slow look's export is the old one, now failed. Its verdict is about a request that is gone.
  w.deps.tracks.get = async () => ({ ...stale, export: { ...stale.export!, status: "FAILED" } });
  const get = w.deps.tracks.get;
  w.deps.tracks.get = async (userId, trackId, options) => (options?.consistent ? track() : get(userId, trackId));
  await w.call("alice", "GET /tracks/{trackId}", { trackId: "track-1" });
  assert.deepEqual(track().publication, second);

  // An export that replaced the one a publication waits for fails it, instead of being published in its place.
  w.tracks.set("alice/track-1", { ...track(), export: { ...track().export!, exportId: "another", status: "READY" } });
  w.deps.tracks.get = async () => track();
  const replaced = (await w.call("alice", "GET /tracks/{trackId}", { trackId: "track-1" })).body.track.publication;
  assert.equal(replaced.status, "FAILED");
  assert.match(replaced.error, /replaced/);
  assert.deepEqual(w.narrations, []);
});

test("narration: a change that lost its turn decides again from a read of the row as last written", async () => {
  const w = twoPostWorld();
  ticking(w);
  await narrated(w);
  const reads: boolean[] = [];
  const get = w.deps.tracks.get;
  w.deps.tracks.get = async (userId, trackId, options) => { reads.push(options?.consistent === true); return get(userId, trackId, options); };
  w.hooks.beforeCommit = async () => {
    w.hooks.beforeCommit = undefined;
    await w.call("alice", "DELETE /tracks/{trackId}/post", { trackId: "track-1" });
    reads.length = 0;
  };
  await w.call("alice", "PUT /tracks/{trackId}/post", { trackId: "track-1", body: { contentId: "c-3" } });
  assert.deepEqual(reads, [true], "the one read after losing is a consistent one");
  assert.equal(w.tracks.get("alice/track-1")!.post!.contentId, "c-3");
});

test("narration: an update that could not be sent goes out on the schedule, without the recording being opened", async () => {
  const w = twoPostWorld();
  ticking(w);
  await narrated(w);
  const second: string = (await w.call("alice", "POST /tracks", { body: { ...upload, contentId: "c-3" } })).body.track.trackId;
  w.objects.add(w.tracks.get(`alice/${second}`)!.rawKey);
  await w.call("alice", "GET /tracks/{trackId}", { trackId: second });
  w.narrations.length = 0;
  assert.equal(await resendNarrations(w.deps), 0, "nothing is waiting");

  // EventBridge is down while both recordings change.
  w.failing.narration = true;
  await w.call("alice", "DELETE /tracks/{trackId}/post", { trackId: "track-1" });
  await w.call("alice", "DELETE /tracks/{trackId}/post", { trackId: second });
  assert.deepEqual([...w.tracks.values()].map((track) => [track.outbox?.length, track.unsent]), [[1, "1"], [1, "1"]]);
  assert.equal(await resendNarrations(w.deps), 0, "still down: they stay");
  assert.equal(w.narrations.length, 0);

  w.failing.narration = false;
  assert.equal(await resendNarrations(w.deps), 2);
  assert.deepEqual(brief(w.narrations).sort(), [["c-2", "unlinked"], ["c-3", "unlinked"]]);
  assert.deepEqual([...w.tracks.values()].map((track) => [track.outbox, track.unsent]), [[undefined, undefined], [undefined, undefined]]);
  assert.equal(await resendNarrations(w.deps), 0, "and nothing is sent twice");
  assert.equal(w.narrations.length, 2);
  const shown = (await w.call("alice", "GET /tracks/{trackId}", { trackId: "track-1" })).body.track;
  assert.equal(shown.unsent, undefined);
});
