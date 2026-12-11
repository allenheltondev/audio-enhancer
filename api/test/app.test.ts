import assert from "node:assert/strict";
import { test } from "node:test";
import { handle, type Deps, type HttpEvent, type Track } from "../src/app.js";

function world() {
  const tracks = new Map<string, Track>();
  const objects = new Set<string>();
  const started: string[] = [];
  let ids = 0;
  const deps: Deps = {
    tracks: {
      async put(track) { tracks.set(`${track.userId}/${track.trackId}`, track); },
      async get(userId, trackId) { return tracks.get(`${userId}/${trackId}`); },
      async list(userId) { return [...tracks.values()].filter((track) => track.userId === userId); },
    },
    storage: {
      async presignUpload(key, contentType) { return { url: "https://upload.example", fields: { key, "Content-Type": contentType } }; },
      async exists(key) { return objects.has(key); },
      async presignDownload(key, filename) { return `https://download.example/${key}?name=${filename}`; },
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
  return { call, objects, started };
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
