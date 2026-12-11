import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeTranscript } from "../src/transcript.js";
import { handle, type Deps, type HttpEvent, type Track, type TranscribeJobStatus } from "../src/app.js";

function world() {
  const tracks = new Map<string, Track>();
  const objects = new Set<string>();
  const started: string[] = [];
  const json = new Map<string, unknown>();
  const jobs = new Map<string, TranscribeJobStatus>();
  const transcribed: { jobName: string; mediaKey: string; outputKey: string; maxSpeakers: number }[] = [];
  let ids = 0;
  const deps: Deps = {
    tracks: {
      async put(track) { tracks.set(`${track.userId}/${track.trackId}`, track); },
      async patch(track, fields) {
        const key = `${track.userId}/${track.trackId}`;
        tracks.set(key, { ...tracks.get(key)!, ...fields }); // merge into what is stored, like a partial update
        return { ...track, ...fields };
      },
      async get(userId, trackId) { return tracks.get(`${userId}/${trackId}`); },
      async list(userId) { return [...tracks.values()].filter((track) => track.userId === userId); },
    },
    storage: {
      async presignUpload(key, contentType) { return { url: "https://upload.example", fields: { key, "Content-Type": contentType } }; },
      async exists(key) { return objects.has(key); },
      async presignDownload(key, filename) { return `https://download.example/${key}?name=${filename}`; },
      async presignInline(key) { return `https://inline.example/${key}`; },
      async getJson(key) { return json.get(key); },
      async putJson(key, value) { json.set(key, value); },
    },
    transcriber: {
      async start(jobName, mediaKey, outputKey, maxSpeakers) { transcribed.push({ jobName, mediaKey, outputKey, maxSpeakers }); jobs.set(jobName, "IN_PROGRESS"); },
      async status(jobName) { return jobs.get(jobName) ?? "FAILED"; },
    },
    enhancer: {
      async start(rawKey, _contentType, trackId) { started.push(rawKey); return { enhancedKey: `enhanced/${trackId}.out`, failureKey: `failed/${trackId}-error.out` }; },
    },
    newId: () => `track-${++ids}`,
    now: () => "2026-01-01T00:00:00.000Z",
  };
  const call = async (user: string | undefined, routeKey: string, options: { trackId?: string; body?: unknown } = {}) => {
    const event: HttpEvent = { routeKey, pathParameters: { trackId: options.trackId },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      requestContext: user === undefined ? {} : { authorizer: { jwt: { claims: { sub: user } } } } };
    const result = await handle(deps, event);
    return { status: result.statusCode, body: JSON.parse(result.body) };
  };
  return { call, deps, objects, started, transcribed, json, jobs };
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
