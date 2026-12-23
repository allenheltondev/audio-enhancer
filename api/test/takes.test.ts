import assert from "node:assert/strict";
import { test } from "node:test";
import { handle, type Deps, type HttpEvent, type Track } from "../src/app.js";
import { createTakeService, MAX_TAKE_BYTES, TAKE_CONTENT_TYPES, takeKey, type Take, type TakeDeps } from "../src/takes.js";

// A world with an in-memory store and storage, so the take service and the routes can be tested
// without AWS. Tracks are seeded directly; takes go through the service.
function world() {
  const tracks = new Map<string, { trackId: string; userId: string; revision: number; deleted?: boolean }>();
  const takes = new Map<string, Take>();
  const objects = new Map<string, { bytes: Uint8Array; contentType: string }>();
  const referenced = new Set<string>();
  const deleted: string[] = [];
  let ids = 0;
  let clock = "2026-01-01T00:00:00.000Z";
  /** When set, decode throws for these bytes (undecodable media). */
  const undecodable = new Set<string>();

  const key3 = (userId: string, trackId: string, takeId: string) => `${userId}/${trackId}/${takeId}`;

  const takeDeps: TakeDeps = {
    store: {
      async getTrack(userId, trackId) { return tracks.get(`${userId}/${trackId}`); },
      async getTake(userId, trackId, takeId) { return takes.get(key3(userId, trackId, takeId)); },
      async listTakes(userId, trackId) {
        return [...takes.values()].filter((take) => take.userId === userId && take.trackId === trackId);
      },
      async putTake(take) { takes.set(key3(take.userId, take.trackId, take.takeId), structuredClone(take)); },
      async deleteTake(userId, trackId, takeId) { takes.delete(key3(userId, trackId, takeId)); },
      async referencedTakeIds(userId, trackId) {
        return [...referenced].filter((id) => takes.get(key3(userId, trackId, id)) !== undefined);
      },
    },
    storage: {
      async presignUpload(key, contentType) { return { url: "https://upload.example", fields: { key, "Content-Type": contentType } }; },
      async presignDownload(key, filename, contentType) { return `https://download.example/${key}?name=${filename}&type=${contentType}`; },
      async head(key) {
        const object = objects.get(key);
        return object ? { sizeBytes: object.bytes.length, contentType: object.contentType } : undefined;
      },
      async read(key) { return objects.get(key)?.bytes; },
      async delete(key) { objects.delete(key); deleted.push(key); },
    },
    async decode(bytes, contentType) {
      const text = new TextDecoder().decode(bytes);
      if (undecodable.has(text)) throw new Error("not decodable");
      const match = /^duration:(\d+(?:\.\d+)?)$/.exec(text);
      if (!match) throw new Error("not decodable");
      return { durationSeconds: Number(match[1]) };
    },
    now: () => clock,
    newId: () => `take-${++ids}`,
  };

  const service = createTakeService(takeDeps);

  // The app deps: only `takes` is wired, so the take routes must not need anything else.
  const deps = { takes: service } as unknown as Deps;

  const call = async (user: string | undefined, routeKey: string, options: { trackId?: string; takeId?: string; body?: unknown } = {}) => {
    const event: HttpEvent = {
      routeKey,
      pathParameters: { trackId: options.trackId, takeId: options.takeId },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      requestContext: user === undefined ? {} : { authorizer: { jwt: { claims: { sub: user } } } },
    };
    const result = await handle(deps, event);
    return { status: result.statusCode, body: JSON.parse(result.body) as Record<string, any> };
  };

  const seedTrack = (userId: string, trackId: string, revision = 1, isDeleted = false) => {
    tracks.set(`${userId}/${trackId}`, { trackId, userId, revision, ...(isDeleted ? { deleted: true } : {}) });
  };
  const putObject = (key: string, text: string, contentType = "audio/wav") => {
    objects.set(key, { bytes: new TextEncoder().encode(text), contentType });
  };

  return { call, service, takeDeps, tracks, takes, objects, referenced, deleted, seedTrack, putObject, undecodable,
    setClock: (iso: string) => { clock = iso; }, key3 };
}

const BEGIN = "POST /tracks/{trackId}/takes";
const FINALIZE = "POST /tracks/{trackId}/takes/{takeId}/finalize";
const LIST = "GET /tracks/{trackId}/takes";
const PLAYBACK = "GET /tracks/{trackId}/takes/{takeId}/playback";
const DISCARD = "DELETE /tracks/{trackId}/takes/{takeId}";

test("constants match the contract", () => {
  assert.equal(MAX_TAKE_BYTES, 100 * 1024 * 1024);
  for (const type of ["audio/wav", "audio/mpeg", "audio/mp4", "audio/x-m4a", "audio/webm"]) {
    assert.ok(TAKE_CONTENT_TYPES.includes(type), `TAKE_CONTENT_TYPES includes ${type}`);
  }
  assert.ok(Array.isArray(TAKE_CONTENT_TYPES));
});

test("beginUpload creates an uploading take with a scoped key and a presigned upload", async () => {
  const { service, seedTrack, takes } = world();
  seedTrack("alice", "track-1");
  const result = await service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 1000 });
  assert.ok(result.ok);
  if (!result.ok) return;
  assert.equal(result.take.status, "uploading");
  assert.equal(result.take.contentType, "audio/wav");
  assert.equal(result.take.sizeBytes, 1000);
  assert.equal(result.take.userId, "alice");
  assert.equal(result.take.trackId, "track-1");
  assert.equal(result.take.createdAt, "2026-01-01T00:00:00.000Z");
  // expiresAt is at least 1 hour after createdAt
  assert.ok(Date.parse(result.take.expiresAt) - Date.parse(result.take.createdAt) >= 60 * 60 * 1000);
  // The key contains userId, trackId and takeId
  assert.ok(result.take.key.includes("alice"));
  assert.ok(result.take.key.includes("track-1"));
  assert.ok(result.take.key.includes(result.take.takeId));
  assert.equal(result.take.key, takeKey("alice", "track-1", result.take.takeId));
  // upload is the presignUpload result passed through
  assert.deepEqual(result.upload, { url: "https://upload.example", fields: { key: result.take.key, "Content-Type": "audio/wav" } });
  // The take was stored
  assert.ok(takes.size === 1);
});

test("ownership is indistinguishable from absence on every user-facing method", async () => {
  const { service, seedTrack } = world();
  seedTrack("alice", "track-1");
  const begun = await service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 1000 });
  assert.ok(begun.ok);
  if (!begun.ok) return;
  const takeId = begun.take.takeId;

  // Another user's track: 404 not-found, and no validation error leaks
  for (const result of [
    await service.beginUpload({ userId: "bob", trackId: "track-1", contentType: "audio/wav", sizeBytes: 1000 }),
    await service.beginUpload({ userId: "bob", trackId: "track-1", contentType: "video/mp4", sizeBytes: -1 }),
    await service.list({ userId: "bob", trackId: "track-1" }),
    await service.playback({ userId: "bob", trackId: "track-1", takeId }),
    await service.discard({ userId: "bob", trackId: "track-1", takeId }),
    await service.finalize({ userId: "bob", trackId: "track-1", takeId }),
  ]) {
    assert.equal(result.ok, false);
    if (result.ok) continue;
    assert.equal(result.status, 404);
    assert.equal(result.code, "not-found");
  }

  // A missing track reads the same
  const missing = await service.list({ userId: "alice", trackId: "no-such" });
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.status, 404);

  // A deleted track reads the same
  seedTrack("alice", "track-2", 1, true);
  const deletedTrack = await service.list({ userId: "alice", trackId: "track-2" });
  assert.equal(deletedTrack.ok, false);
  if (!deletedTrack.ok) assert.equal(deletedTrack.status, 404);

  // Another user's take on the right track: 404
  const otherTake = await service.playback({ userId: "alice", trackId: "track-1", takeId: "take-of-bob" });
  assert.equal(otherTake.ok, false);
  if (!otherTake.ok) assert.equal(otherTake.status, 404);
});

test("beginUpload validates revision, content type and size after ownership", async () => {
  const { service, seedTrack } = world();
  seedTrack("alice", "track-1", 3);

  const stale = await service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 1000, expectedRevision: 2 });
  assert.equal(stale.ok, false);
  if (!stale.ok) { assert.equal(stale.status, 409); assert.equal(stale.code, "stale-revision"); }

  const good = await service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 1000, expectedRevision: 3 });
  assert.ok(good.ok);

  const badType = await service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "video/mp4", sizeBytes: 1000 });
  assert.equal(badType.ok, false);
  if (!badType.ok) { assert.equal(badType.status, 415); assert.equal(badType.code, "unsupported-type"); }

  const tooLarge = await service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: MAX_TAKE_BYTES + 1 });
  assert.equal(tooLarge.ok, false);
  if (!tooLarge.ok) { assert.equal(tooLarge.status, 413); assert.equal(tooLarge.code, "too-large"); }

  const exactlyMax = await service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: MAX_TAKE_BYTES });
  assert.ok(exactlyMax.ok);

  for (const sizeBytes of [0, -5]) {
    const invalid = await service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes });
    assert.equal(invalid.ok, false);
    if (!invalid.ok) { assert.equal(invalid.status, 400); assert.equal(invalid.code, "invalid-size"); }
  }
});

test("finalize: missing object is retryable, bad media fails but can be retried, success is idempotent", async () => {
  const { service, seedTrack, putObject, undecodable, takes, key3 } = world();
  seedTrack("alice", "track-1", 1);
  const begun = await service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 100 });
  assert.ok(begun.ok);
  if (!begun.ok) return;
  const { takeId, key } = begun.take;

  // No object yet: 409 upload-incomplete, take stays uploading
  const incomplete = await service.finalize({ userId: "alice", trackId: "track-1", takeId });
  assert.equal(incomplete.ok, false);
  if (!incomplete.ok) { assert.equal(incomplete.status, 409); assert.equal(incomplete.code, "upload-incomplete"); }
  assert.equal(takes.get(key3("alice", "track-1", takeId))?.status, "uploading");

  // Undecodable media: 422 invalid-media, take marked failed
  putObject(key, "garbage");
  undecodable.add("garbage");
  const invalid = await service.finalize({ userId: "alice", trackId: "track-1", takeId });
  assert.equal(invalid.ok, false);
  if (!invalid.ok) { assert.equal(invalid.status, 422); assert.equal(invalid.code, "invalid-media"); }
  assert.equal(takes.get(key3("alice", "track-1", takeId))?.status, "failed");

  // Failed is not terminal: fix the object and finalize again
  undecodable.delete("garbage");
  putObject(key, "duration:12.5");
  const retried = await service.finalize({ userId: "alice", trackId: "track-1", takeId });
  assert.ok(retried.ok);
  if (!retried.ok) return;
  assert.equal(retried.take.status, "ready");
  assert.equal(retried.take.durationSeconds, 12.5);

  // Duplicate finalize is idempotent: same take, no changes
  const again = await service.finalize({ userId: "alice", trackId: "track-1", takeId });
  assert.ok(again.ok);
  if (!again.ok) return;
  assert.deepEqual(again.take, retried.take);

  // Non-positive decoded duration is invalid media too
  const begun2 = await service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 100 });
  assert.ok(begun2.ok);
  if (!begun2.ok) return;
  putObject(begun2.take.key, "duration:0");
  const zero = await service.finalize({ userId: "alice", trackId: "track-1", takeId: begun2.take.takeId });
  assert.equal(zero.ok, false);
  if (!zero.ok) { assert.equal(zero.status, 422); assert.equal(zero.code, "invalid-media"); }
});

test("finalize checks the revision and the actual size", async () => {
  const { service, seedTrack, putObject, objects } = world();
  seedTrack("alice", "track-1", 5);
  const begun = await service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 100 });
  assert.ok(begun.ok);
  if (!begun.ok) return;
  putObject(begun.take.key, "duration:3");

  const stale = await service.finalize({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId, expectedRevision: 4 });
  assert.equal(stale.ok, false);
  if (!stale.ok) { assert.equal(stale.status, 409); assert.equal(stale.code, "stale-revision"); }

  const good = await service.finalize({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId, expectedRevision: 5 });
  assert.ok(good.ok);

  // An object over the limit is refused even when the declared size was fine
  const begun2 = await service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 100 });
  assert.ok(begun2.ok);
  if (!begun2.ok) return;
  objects.set(begun2.take.key, { bytes: new Uint8Array(MAX_TAKE_BYTES + 1), contentType: "audio/wav" });
  const tooLarge = await service.finalize({ userId: "alice", trackId: "track-1", takeId: begun2.take.takeId });
  assert.equal(tooLarge.ok, false);
  if (!tooLarge.ok) { assert.equal(tooLarge.status, 413); assert.equal(tooLarge.code, "too-large"); }

  // An empty object is a non-positive actual size
  const begun3 = await service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 100 });
  assert.ok(begun3.ok);
  if (!begun3.ok) return;
  objects.set(begun3.take.key, { bytes: new Uint8Array(0), contentType: "audio/wav" });
  const empty = await service.finalize({ userId: "alice", trackId: "track-1", takeId: begun3.take.takeId });
  assert.equal(empty.ok, false);
  if (!empty.ok) { assert.equal(empty.status, 400); assert.equal(empty.code, "invalid-size"); }
});

test("list returns uploading and ready takes, oldest first", async () => {
  const { service, seedTrack, putObject, setClock } = world();
  seedTrack("alice", "track-1");

  setClock("2026-01-01T00:00:00.000Z");
  const first = await service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 100 });
  assert.ok(first.ok);
  if (!first.ok) return;

  setClock("2026-01-01T01:00:00.000Z");
  const second = await service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 100 });
  assert.ok(second.ok);
  if (!second.ok) return;
  putObject(second.take.key, "duration:2");
  const finalized = await service.finalize({ userId: "alice", trackId: "track-1", takeId: second.take.takeId });
  assert.ok(finalized.ok);

  // A discarded take is not listed
  const third = await service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 100 });
  assert.ok(third.ok);
  if (!third.ok) return;
  await service.discard({ userId: "alice", trackId: "track-1", takeId: third.take.takeId });

  const listed = await service.list({ userId: "alice", trackId: "track-1" });
  assert.ok(listed.ok);
  if (!listed.ok) return;
  assert.deepEqual(listed.takes.map((take) => take.takeId), [first.take.takeId, second.take.takeId]);
  assert.deepEqual(listed.takes.map((take) => take.status), ["uploading", "ready"]);
});

test("playback serves ready takes only, with the presigned download URL", async () => {
  const { service, seedTrack, putObject } = world();
  seedTrack("alice", "track-1");
  const begun = await service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/mpeg", sizeBytes: 100 });
  assert.ok(begun.ok);
  if (!begun.ok) return;

  // Uploading: 409 not-ready
  const notReady = await service.playback({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  assert.equal(notReady.ok, false);
  if (!notReady.ok) { assert.equal(notReady.status, 409); assert.equal(notReady.code, "not-ready"); }

  putObject(begun.take.key, "duration:4");
  await service.finalize({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });

  const playing = await service.playback({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  assert.ok(playing.ok);
  if (!playing.ok) return;
  assert.equal(playing.take.status, "ready");
  assert.equal(playing.url, `https://download.example/${begun.take.key}?name=${begun.take.takeId}.mp3&type=audio/mpeg`);

  // Discarded: 404 not-found
  await service.discard({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  const discarded = await service.playback({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  assert.equal(discarded.ok, false);
  if (!discarded.ok) assert.equal(discarded.status, 404);

  // Finalize of a discarded take is also 404
  const finalizedDiscarded = await service.finalize({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  assert.equal(finalizedDiscarded.ok, false);
  if (!finalizedDiscarded.ok) assert.equal(finalizedDiscarded.status, 404);
});

test("discard deletes the object, refuses referenced takes, and is idempotent", async () => {
  const { service, seedTrack, putObject, referenced, objects, deleted, takes, key3 } = world();
  seedTrack("alice", "track-1");
  const begun = await service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 100 });
  assert.ok(begun.ok);
  if (!begun.ok) return;
  putObject(begun.take.key, "duration:4");
  await service.finalize({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });

  // Referenced: 409, nothing deleted
  referenced.add(begun.take.takeId);
  const refused = await service.discard({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  assert.equal(refused.ok, false);
  if (!refused.ok) { assert.equal(refused.status, 409); assert.equal(refused.code, "referenced"); }
  assert.ok(objects.has(begun.take.key), "the object is kept");
  assert.equal(takes.get(key3("alice", "track-1", begun.take.takeId))?.status, "ready");

  // Unreferenced: the object is deleted and the take marked discarded
  referenced.delete(begun.take.takeId);
  const discarded = await service.discard({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  assert.ok(discarded.ok);
  if (!discarded.ok) return;
  assert.equal(discarded.take.status, "discarded");
  assert.ok(!objects.has(begun.take.key), "the object is deleted");
  assert.ok(deleted.includes(begun.take.key));

  // Idempotent: discarding again returns the same take
  const again = await service.discard({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  assert.ok(again.ok);
  if (!again.ok) return;
  assert.deepEqual(again.take, discarded.take);
});

test("cleanupAbandoned removes expired uploading/failed takes, never ready or referenced ones", async () => {
  const { service, seedTrack, putObject, referenced, objects, takes, setClock, key3 } = world();
  seedTrack("alice", "track-1");

  setClock("2026-01-01T00:00:00.000Z");
  const expired = await service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 100 });
  assert.ok(expired.ok);
  if (!expired.ok) return;
  putObject(expired.take.key, "duration:4");

  setClock("2026-01-03T00:00:00.000Z"); // past the 24h upload window
  const fresh = await service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 100 });
  assert.ok(fresh.ok);
  if (!fresh.ok) return;
  putObject(fresh.take.key, "duration:4");
  await service.finalize({ userId: "alice", trackId: "track-1", takeId: fresh.take.takeId }); // ready

  const referencedTake = await service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 100 });
  assert.ok(referencedTake.ok);
  if (!referencedTake.ok) return;
  referenced.add(referencedTake.take.takeId);

  // Force the expired take's expiry into the past by rewinding its clock: it was created at 01-01,
  // so at 01-03 it is abandoned. The ready and referenced takes must survive.
  const cleaned = await service.cleanupAbandoned({ userId: "alice", trackId: "track-1", now: "2026-01-03T00:00:00.000Z" });
  assert.ok(cleaned.ok);
  if (!cleaned.ok) return;
  assert.deepEqual(cleaned.deletedTakeIds, [expired.take.takeId]);
  assert.ok(!objects.has(expired.take.key));
  assert.ok(objects.has(fresh.take.key), "ready takes are never cleaned");
  assert.equal(takes.get(key3("alice", "track-1", referencedTake.take.takeId))?.status, "uploading");

  // Defaults to deps.now()
  setClock("2026-01-10T00:00:00.000Z");
  const cleanedAgain = await service.cleanupAbandoned({ userId: "alice", trackId: "track-1" });
  assert.ok(cleanedAgain.ok);
  if (!cleanedAgain.ok) return;
  assert.deepEqual(cleanedAgain.deletedTakeIds, [], "the referenced take is never cleaned");
});

test("handleTrackDeleted removes all of the track's takes and objects", async () => {
  const { service, seedTrack, putObject, referenced, objects, takes } = world();
  seedTrack("alice", "track-1");
  const one = await service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 100 });
  const two = await service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 100 });
  assert.ok(one.ok && two.ok);
  if (!one.ok || !two.ok) return;
  putObject(one.take.key, "duration:4");
  putObject(two.take.key, "duration:5");
  await service.finalize({ userId: "alice", trackId: "track-1", takeId: one.take.takeId });
  referenced.add(two.take.takeId); // referenced or not, all go

  const result = await service.handleTrackDeleted({ userId: "alice", trackId: "track-1" });
  assert.ok(result.ok);
  if (!result.ok) return;
  assert.deepEqual([...result.deletedTakeIds].sort(), [one.take.takeId, two.take.takeId].sort());
  assert.ok(!objects.has(one.take.key));
  assert.ok(!objects.has(two.take.key));
  assert.equal(takes.size, 0);
});

test("handleTrackDeleted still cleans up when the track itself is already deleted", async () => {
  const { service, seedTrack, putObject, objects, takes } = world();
  seedTrack("alice", "track-1");
  const begun = await service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 100 });
  assert.ok(begun.ok);
  if (!begun.ok) return;
  putObject(begun.take.key, "duration:4");

  // The track is gone (or marked deleted) when the cleanup runs
  seedTrack("alice", "track-1", 1, true);
  const result = await service.handleTrackDeleted({ userId: "alice", trackId: "track-1" });
  assert.ok(result.ok);
  if (!result.ok) return;
  assert.deepEqual(result.deletedTakeIds, [begun.take.takeId]);
  assert.ok(!objects.has(begun.take.key));
  assert.equal(takes.size, 0);
});

// --- HTTP routes ---

test("the five take routes answer 401 without a sub, before anything else", async () => {
  const { call, seedTrack } = world();
  seedTrack("alice", "track-1");
  for (const [route, options] of [
    [BEGIN, { trackId: "track-1", body: { contentType: "audio/wav", sizeBytes: 100 } }],
    [FINALIZE, { trackId: "track-1", takeId: "take-1" }],
    [LIST, { trackId: "track-1" }],
    [PLAYBACK, { trackId: "track-1", takeId: "take-1" }],
    [DISCARD, { trackId: "track-1", takeId: "take-1" }],
  ] as const) {
    const result = await call(undefined, route, options);
    assert.equal(result.status, 401, `${route} is 401 unauthenticated`);
    assert.deepEqual(Object.keys(result.body), ["message"]);
  }
});

test("the five take routes answer 501 when deps.takes is not wired", async () => {
  const { call } = world();
  const unwired = { call: async (user: string | undefined, routeKey: string, options: { trackId?: string; takeId?: string; body?: unknown } = {}) => {
    const event: HttpEvent = { routeKey, pathParameters: { trackId: options.trackId, takeId: options.takeId },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      requestContext: { authorizer: { jwt: { claims: { sub: user ?? "alice" } } } } };
    const result = await handle({} as Deps, event);
    return { status: result.statusCode, body: JSON.parse(result.body) as Record<string, any> };
  } };
  for (const [route, options] of [
    [BEGIN, { trackId: "track-1", body: { contentType: "audio/wav", sizeBytes: 100 } }],
    [FINALIZE, { trackId: "track-1", takeId: "take-1" }],
    [LIST, { trackId: "track-1" }],
    [PLAYBACK, { trackId: "track-1", takeId: "take-1" }],
    [DISCARD, { trackId: "track-1", takeId: "take-1" }],
  ] as const) {
    const result = await unwired.call("alice", route, options);
    assert.equal(result.status, 501, `${route} is 501 when takes are not wired`);
    assert.deepEqual(Object.keys(result.body), ["message"]);
  }
});

test("POST /tracks/{trackId}/takes returns 201 with take and upload", async () => {
  const { call, seedTrack } = world();
  seedTrack("alice", "track-1", 7);
  const created = await call("alice", BEGIN, { trackId: "track-1", body: { contentType: "audio/wav", sizeBytes: 1000, expectedRevision: 7 } });
  assert.equal(created.status, 201);
  assert.equal(created.body.take.status, "uploading");
  assert.equal(created.body.take.contentType, "audio/wav");
  assert.equal(typeof created.body.upload.url, "string");
  assert.equal(typeof created.body.upload.fields, "object");

  // Service refusals map to their HTTP status with only a message body
  const stale = await call("alice", BEGIN, { trackId: "track-1", body: { contentType: "audio/wav", sizeBytes: 1000, expectedRevision: 6 } });
  assert.equal(stale.status, 409);
  assert.deepEqual(Object.keys(stale.body), ["message"]);

  const badType = await call("alice", BEGIN, { trackId: "track-1", body: { contentType: "video/mp4", sizeBytes: 1000 } });
  assert.equal(badType.status, 415);

  const tooLarge = await call("alice", BEGIN, { trackId: "track-1", body: { contentType: "audio/wav", sizeBytes: MAX_TAKE_BYTES + 1 } });
  assert.equal(tooLarge.status, 413);

  // Another user's track: 404, and the body names no take
  const foreign = await call("bob", BEGIN, { trackId: "track-1", body: { contentType: "audio/wav", sizeBytes: 1000 } });
  assert.equal(foreign.status, 404);
  assert.ok(!JSON.stringify(foreign.body).includes("take-"));

  // Ownership is decided before validation, even for a malformed body: a non-owner gets 404, not 400/415
  const malformedForeign = await call("bob", BEGIN, { trackId: "track-1", body: { contentType: 123, sizeBytes: "big" } });
  assert.equal(malformedForeign.status, 404);
  assert.deepEqual(Object.keys(malformedForeign.body), ["message"]);
});

test("finalize, list, playback and discard routes map service results to HTTP", async () => {
  const { call, seedTrack, putObject } = world();
  seedTrack("alice", "track-1");
  const created = await call("alice", BEGIN, { trackId: "track-1", body: { contentType: "audio/wav", sizeBytes: 100 } });
  assert.equal(created.status, 201);
  const takeId = created.body.take.takeId as string;
  const key = created.body.take.key as string;

  // Finalize before the object lands: 409
  const early = await call("alice", FINALIZE, { trackId: "track-1", takeId });
  assert.equal(early.status, 409);
  assert.deepEqual(Object.keys(early.body), ["message"]);

  putObject(key, "duration:8");
  const finalized = await call("alice", FINALIZE, { trackId: "track-1", takeId });
  assert.equal(finalized.status, 200);
  assert.equal(finalized.body.take.status, "ready");
  assert.equal(finalized.body.take.durationSeconds, 8);

  // Duplicate finalize: 200 with the same take
  const again = await call("alice", FINALIZE, { trackId: "track-1", takeId });
  assert.equal(again.status, 200);
  assert.deepEqual(again.body.take, finalized.body.take);

  // List: 200 with the takes
  const listed = await call("alice", LIST, { trackId: "track-1" });
  assert.equal(listed.status, 200);
  assert.equal(listed.body.takes.length, 1);
  assert.equal(listed.body.takes[0].takeId, takeId);

  // Playback: 200 with take and url
  const playing = await call("alice", PLAYBACK, { trackId: "track-1", takeId });
  assert.equal(playing.status, 200);
  assert.equal(playing.body.take.takeId, takeId);
  assert.equal(typeof playing.body.url, "string");

  // Discard: 200 with the discarded take (not 204)
  const discarded = await call("alice", DISCARD, { trackId: "track-1", takeId });
  assert.equal(discarded.status, 200);
  assert.equal(discarded.body.take.status, "discarded");

  // Playback of the discarded take: 404
  const gone = await call("alice", PLAYBACK, { trackId: "track-1", takeId });
  assert.equal(gone.status, 404);

  // Another user gets 404 on every take route, with no take id in the body
  for (const [route, options] of [
    [LIST, { trackId: "track-1" }],
    [PLAYBACK, { trackId: "track-1", takeId }],
    [DISCARD, { trackId: "track-1", takeId }],
    [FINALIZE, { trackId: "track-1", takeId }],
  ] as const) {
    const foreign = await call("bob", route, options);
    assert.equal(foreign.status, 404, `${route} is 404 for another user`);
    assert.ok(!JSON.stringify(foreign.body).includes(takeId), `${route} leaks nothing about the take`);
    assert.deepEqual(Object.keys(foreign.body), ["message"]);
  }
});

test("the take routes need no Deps field other than takes", async () => {
  // `world` builds deps as `{ takes }` only; these calls succeed, so nothing else is touched.
  const { call, seedTrack, putObject } = world();
  seedTrack("alice", "track-1");
  const created = await call("alice", BEGIN, { trackId: "track-1", body: { contentType: "audio/wav", sizeBytes: 100 } });
  assert.equal(created.status, 201);
  putObject(created.body.take.key, "duration:1");
  assert.equal((await call("alice", FINALIZE, { trackId: "track-1", takeId: created.body.take.takeId })).status, 200);
  assert.equal((await call("alice", LIST, { trackId: "track-1" })).status, 200);
  assert.equal((await call("alice", PLAYBACK, { trackId: "track-1", takeId: created.body.take.takeId })).status, 200);
  assert.equal((await call("alice", DISCARD, { trackId: "track-1", takeId: created.body.take.takeId })).status, 200);
});
