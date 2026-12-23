import assert from "node:assert/strict";
import { test } from "node:test";
import { handle, type Deps, type HttpEvent } from "../src/app.js";
import { MAX_TAKE_BYTES, TAKE_CONTENT_TYPES, createTakeService, type Take, type TakeDeps, type TakeService } from "../src/takes.js";

const T0 = "2026-01-01T00:00:00.000Z";
const HOUR = 60 * 60 * 1000;
const plus = (iso: string, ms: number) => new Date(Date.parse(iso) + ms).toISOString();

interface TrackRow { trackId: string; userId: string; revision: number; deleted?: boolean }

function world() {
  const tracks = new Map<string, TrackRow>();
  const takes = new Map<string, Take>();
  const objects = new Map<string, Uint8Array>();
  const referenced = new Set<string>();
  const deletedObjects: string[] = [];
  const decodeBehavior = { fail: false, durationSeconds: 12.5 };
  let decodeCalls = 0;
  let ids = 0;
  let clock = T0;
  const key3 = (userId: string, trackId: string, takeId: string) => `${userId}/${trackId}/${takeId}`;
  const deps: TakeDeps = {
    store: {
      async getTrack(userId, trackId) { return tracks.get(`${userId}/${trackId}`); },
      async getTake(userId, trackId, takeId) { return takes.get(key3(userId, trackId, takeId)); },
      async listTakes(userId, trackId) {
        return [...takes.values()].filter((take) => take.userId === userId && take.trackId === trackId);
      },
      async putTake(take) { takes.set(key3(take.userId, take.trackId, take.takeId), structuredClone(take)); },
      async deleteTake(userId, trackId, takeId) { takes.delete(key3(userId, trackId, takeId)); },
      async referencedTakeIds() { return [...referenced]; },
    },
    storage: {
      async presignUpload(key, contentType) { return { url: `https://upload.example/${key}`, fields: { key, "Content-Type": contentType } }; },
      async presignDownload(key, filename, contentType) { return `https://download.example/${key}?name=${filename}&type=${contentType}`; },
      async head(key) {
        const bytes = objects.get(key);
        return bytes === undefined ? undefined : { sizeBytes: bytes.length };
      },
      async read(key) { return objects.get(key); },
      async delete(key) { deletedObjects.push(key); objects.delete(key); },
    },
    async decode(_bytes, _contentType) {
      decodeCalls++;
      if (decodeBehavior.fail) throw new Error("not decodable");
      return { durationSeconds: decodeBehavior.durationSeconds };
    },
    now: () => clock,
    newId: () => `take-${++ids}`,
  };
  const service = createTakeService(deps);
  const addTrack = (userId = "alice", trackId = "track-1", revision = 1, deleted = false) => {
    tracks.set(`${userId}/${trackId}`, { trackId, userId, revision, ...(deleted ? { deleted: true } : {}) });
  };
  /** A take stored directly, for the cleanup and deletion scenarios. */
  const putTake = (over: Partial<Take> & { takeId: string }): Take => {
    const { takeId, ...rest } = over;
    const take: Take = {
      takeId, trackId: "track-1", userId: "alice", status: "uploading",
      contentType: "audio/wav", sizeBytes: 8, createdAt: T0, expiresAt: plus(T0, HOUR),
      key: `takes/alice/track-1/${takeId}`,
      ...rest,
    };
    takes.set(key3(take.userId, take.trackId, take.takeId), take);
    return take;
  };
  return {
    service, deps, tracks, takes, objects, referenced, deletedObjects, decodeBehavior, addTrack, putTake,
    decodeCalls: () => decodeCalls,
    setClock: (value: string) => { clock = value; },
  };
}

type World = ReturnType<typeof world>;

const begin = (w: World, over: { userId?: string; trackId?: string; contentType?: string; sizeBytes?: number; expectedRevision?: number } = {}) =>
  w.service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 1000, ...over });

/** Begins a take and puts its object in the bucket, so finalize can succeed. */
async function begunWithObject(w: World) {
  w.addTrack();
  const begun = await begin(w);
  assert.ok(begun.ok);
  w.objects.set(begun.take.key, new Uint8Array(8));
  return begun.take;
}

test("takes: the contract constants hold the required values", () => {
  assert.equal(MAX_TAKE_BYTES, 100 * 1024 * 1024);
  for (const type of ["audio/wav", "audio/mpeg", "audio/mp4", "audio/x-m4a", "audio/webm"]) {
    assert.ok(TAKE_CONTENT_TYPES.includes(type), `missing ${type}`);
  }
});

test("takes: beginUpload stores an uploading take scoped under user, track and take, with the presigned upload", async () => {
  const w = world();
  w.addTrack();
  const result = await begin(w);
  assert.ok(result.ok);
  const { take, upload } = result;
  assert.equal(take.status, "uploading");
  assert.equal(take.takeId, "take-1");
  assert.equal(take.userId, "alice");
  assert.equal(take.trackId, "track-1");
  assert.equal(take.contentType, "audio/wav");
  assert.equal(take.sizeBytes, 1000);
  assert.equal(take.createdAt, T0);
  assert.ok(Date.parse(take.expiresAt) - Date.parse(take.createdAt) >= HOUR, "expiresAt at least an hour out");
  assert.ok(take.key.includes("alice") && take.key.includes("track-1") && take.key.includes("take-1"), "key scoped");
  assert.deepEqual(upload, { url: `https://upload.example/${take.key}`, fields: { key: take.key, "Content-Type": "audio/wav" } });
  assert.deepEqual(await w.deps.store.getTake("alice", "track-1", take.takeId), take);
});

test("takes: beginUpload answers 404 for a missing, deleted or foreign track before any other validation", async () => {
  const w = world();
  const missing = await begin(w);
  assert.deepEqual([missing.ok, missing.ok ? 0 : missing.status, missing.ok ? "" : missing.code], [false, 404, "not-found"]);

  w.addTrack("alice", "track-1", 1, true);
  const deleted = await begin(w);
  assert.ok(!deleted.ok && deleted.status === 404);

  w.addTrack("alice", "track-2");
  // Another user's track, with input that would fail validation for the owner: still 404, and it names no ids.
  const foreign = await begin(w, { userId: "bob", trackId: "track-2", contentType: "audio/ogg", sizeBytes: -1 });
  assert.ok(!foreign.ok && foreign.status === 404 && foreign.code === "not-found");
  assert.ok(!foreign.message.includes("track-2") && !foreign.message.includes("bob"));
});

test("takes: beginUpload refuses a stale revision, an unsupported type and bad sizes", async () => {
  const w = world();
  w.addTrack("alice", "track-1", 3);

  const stale = await begin(w, { expectedRevision: 2 });
  assert.ok(!stale.ok && stale.status === 409 && stale.code === "stale-revision");
  assert.ok((await begin(w, { expectedRevision: 3 })).ok);

  const badType = await begin(w, { contentType: "audio/ogg" });
  assert.ok(!badType.ok && badType.status === 415 && badType.code === "unsupported-type");
  const noType = await begin(w, { contentType: undefined as unknown as string });
  assert.ok(!noType.ok && noType.status === 415);

  for (const sizeBytes of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const bad = await begin(w, { sizeBytes });
    assert.ok(!bad.ok && bad.status === 400 && bad.code === "invalid-size", `sizeBytes ${sizeBytes}`);
  }
  const tooLarge = await begin(w, { sizeBytes: MAX_TAKE_BYTES + 1 });
  assert.ok(!tooLarge.ok && tooLarge.status === 413 && tooLarge.code === "too-large");
  assert.ok((await begin(w, { sizeBytes: MAX_TAKE_BYTES })).ok, "exactly the limit is accepted");
});

test("takes: finalize marks the take ready with its decoded duration once the object is there", async () => {
  const w = world();
  const take = await begunWithObject(w);
  const result = await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: take.takeId });
  assert.ok(result.ok);
  assert.equal(result.take.status, "ready");
  assert.equal(result.take.durationSeconds, 12.5);
  assert.equal(w.decodeCalls(), 1);
  assert.deepEqual(await w.deps.store.getTake("alice", "track-1", take.takeId), result.take);
});

test("takes: finalize before the object lands is retryable and leaves the take uploading", async () => {
  const w = world();
  w.addTrack();
  const begun = await begin(w);
  assert.ok(begun.ok);
  const early = await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  assert.ok(!early.ok && early.status === 409 && early.code === "upload-incomplete");
  assert.equal((await w.deps.store.getTake("alice", "track-1", begun.take.takeId))?.status, "uploading");

  w.objects.set(begun.take.key, new Uint8Array(8));
  const retried = await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  assert.ok(retried.ok && retried.take.status === "ready");
});

test("takes: finalize of undecodable media fails the take, and a later finalize can succeed", async () => {
  const w = world();
  const take = await begunWithObject(w);
  w.decodeBehavior.fail = true;
  const bad = await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: take.takeId });
  assert.ok(!bad.ok && bad.status === 422 && bad.code === "invalid-media");
  assert.equal((await w.deps.store.getTake("alice", "track-1", take.takeId))?.status, "failed");

  w.decodeBehavior.fail = false;
  const retried = await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: take.takeId });
  assert.ok(retried.ok && retried.take.status === "ready", "failed is not terminal");
  assert.equal(w.decodeCalls(), 2);
});

test("takes: finalize refuses a non-positive decoded duration and fails the take", async () => {
  const w = world();
  const take = await begunWithObject(w);
  w.decodeBehavior.durationSeconds = 0;
  const bad = await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: take.takeId });
  assert.ok(!bad.ok && bad.status === 422 && bad.code === "invalid-media");
  assert.equal((await w.deps.store.getTake("alice", "track-1", take.takeId))?.status, "failed");
});

test("takes: a duplicate finalize of a ready take is idempotent", async () => {
  const w = world();
  const take = await begunWithObject(w);
  const first = await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: take.takeId });
  assert.ok(first.ok);
  const second = await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: take.takeId });
  assert.ok(second.ok);
  assert.deepEqual(second.take, first.take);
  assert.equal(w.decodeCalls(), 1, "no re-decode");
  assert.deepEqual(await w.deps.store.getTake("alice", "track-1", take.takeId), first.take);
});

test("takes: finalize answers 404 for a missing, foreign or discarded take and 409 for a stale revision", async () => {
  const w = world();
  const take = await begunWithObject(w);

  const missing = await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: "take-999" });
  assert.ok(!missing.ok && missing.status === 404 && missing.code === "not-found");

  w.addTrack("bob", "track-9");
  const foreign = await w.service.finalize({ userId: "bob", trackId: "track-9", takeId: take.takeId });
  assert.ok(!foreign.ok && foreign.status === 404);
  assert.ok(!foreign.message.includes(take.takeId), "the refusal names no ids");

  const stale = await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: take.takeId, expectedRevision: 99 });
  assert.ok(!stale.ok && stale.status === 409 && stale.code === "stale-revision");

  const discarded = await w.service.discard({ userId: "alice", trackId: "track-1", takeId: take.takeId });
  assert.ok(discarded.ok);
  const afterDiscard = await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: take.takeId });
  assert.ok(!afterDiscard.ok && afterDiscard.status === 404);
});

test("takes: finalize validates the actual size of the uploaded object", async () => {
  const w = world();
  w.addTrack();
  const begun = await begin(w);
  assert.ok(begun.ok);

  w.objects.set(begun.take.key, new Uint8Array(MAX_TAKE_BYTES + 1));
  const tooLarge = await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  assert.ok(!tooLarge.ok && tooLarge.status === 413 && tooLarge.code === "too-large");
  assert.equal((await w.deps.store.getTake("alice", "track-1", begun.take.takeId))?.status, "uploading");

  w.objects.set(begun.take.key, new Uint8Array(0));
  const empty = await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  assert.ok(!empty.ok && empty.status === 400 && empty.code === "invalid-size");
});

test("takes: list returns uploading and ready takes only, oldest first", async () => {
  const w = world();
  w.addTrack();
  w.putTake({ takeId: "t1", status: "uploading", createdAt: T0 });
  w.putTake({ takeId: "t2", status: "ready", createdAt: plus(T0, 1000) });
  w.putTake({ takeId: "t3", status: "failed", createdAt: plus(T0, 2000) });
  w.putTake({ takeId: "t4", status: "discarded", createdAt: plus(T0, 3000) });
  w.putTake({ takeId: "t5", status: "uploading", createdAt: plus(T0, 500) });

  const result = await w.service.list({ userId: "alice", trackId: "track-1" });
  assert.ok(result.ok);
  assert.deepEqual(result.takes.map((take) => take.takeId), ["t1", "t5", "t2"]);

  const foreign = await w.service.list({ userId: "bob", trackId: "track-1" });
  assert.ok(!foreign.ok && foreign.status === 404);
  const missing = await w.service.list({ userId: "alice", trackId: "track-999" });
  assert.ok(!missing.ok && missing.status === 404);
});

test("takes: playback answers a presigned URL for a ready take only", async () => {
  const w = world();
  const take = await begunWithObject(w);
  const finalized = await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: take.takeId });
  assert.ok(finalized.ok);

  const playing = await w.service.playback({ userId: "alice", trackId: "track-1", takeId: take.takeId });
  assert.ok(playing.ok);
  assert.equal(playing.url, `https://download.example/${take.key}?name=${take.takeId}.wav&type=audio/wav`);
  assert.deepEqual(playing.take, finalized.take);

  const other = await begunWithObject(w);
  const uploading = await w.service.playback({ userId: "alice", trackId: "track-1", takeId: other.takeId });
  assert.ok(!uploading.ok && uploading.status === 409 && uploading.code === "not-ready");

  w.decodeBehavior.fail = true;
  await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: other.takeId });
  const failed = await w.service.playback({ userId: "alice", trackId: "track-1", takeId: other.takeId });
  assert.ok(!failed.ok && failed.status === 409 && failed.code === "not-ready");

  await w.service.discard({ userId: "alice", trackId: "track-1", takeId: take.takeId });
  const discarded = await w.service.playback({ userId: "alice", trackId: "track-1", takeId: take.takeId });
  assert.ok(!discarded.ok && discarded.status === 404);

  const missing = await w.service.playback({ userId: "alice", trackId: "track-1", takeId: "take-999" });
  assert.ok(!missing.ok && missing.status === 404);
  const foreign = await w.service.playback({ userId: "bob", trackId: "track-1", takeId: other.takeId });
  assert.ok(!foreign.ok && foreign.status === 404);
});

test("takes: discard marks the take discarded and deletes its object, unless referenced", async () => {
  const w = world();
  const take = await begunWithObject(w);

  const discarded = await w.service.discard({ userId: "alice", trackId: "track-1", takeId: take.takeId });
  assert.ok(discarded.ok);
  assert.equal(discarded.take.status, "discarded");
  assert.ok(!w.objects.has(take.key), "object deleted");
  assert.deepEqual(w.deletedObjects, [take.key]);
  assert.equal((await w.deps.store.getTake("alice", "track-1", take.takeId))?.status, "discarded");

  // Idempotent: the same take, and nothing deleted again.
  const again = await w.service.discard({ userId: "alice", trackId: "track-1", takeId: take.takeId });
  assert.ok(again.ok);
  assert.deepEqual(again.take, discarded.take);
  assert.deepEqual(w.deletedObjects, [take.key]);

  const other = await begunWithObject(w);
  w.referenced.add(other.takeId);
  const referenced = await w.service.discard({ userId: "alice", trackId: "track-1", takeId: other.takeId });
  assert.ok(!referenced.ok && referenced.status === 409 && referenced.code === "referenced");
  assert.ok(w.objects.has(other.key), "nothing deleted");
  assert.notEqual((await w.deps.store.getTake("alice", "track-1", other.takeId))?.status, "discarded");

  const foreign = await w.service.discard({ userId: "bob", trackId: "track-1", takeId: other.takeId });
  assert.ok(!foreign.ok && foreign.status === 404);
  const missing = await w.service.discard({ userId: "alice", trackId: "track-1", takeId: "take-999" });
  assert.ok(!missing.ok && missing.status === 404);
});

test("takes: cleanupAbandoned removes only expired uploading or failed takes that are not referenced", async () => {
  const w = world();
  w.addTrack();
  const now = plus(T0, 2 * HOUR);
  const expiredUploading = w.putTake({ takeId: "a", status: "uploading", expiresAt: plus(T0, HOUR) });
  const expiredFailed = w.putTake({ takeId: "b", status: "failed", expiresAt: plus(T0, HOUR) });
  const boundary = w.putTake({ takeId: "c", status: "uploading", expiresAt: now });
  w.putTake({ takeId: "d", status: "uploading", expiresAt: plus(T0, 3 * HOUR) }); // not yet expired
  w.putTake({ takeId: "e", status: "ready", expiresAt: plus(T0, HOUR) });
  const referencedTake = w.putTake({ takeId: "f", status: "uploading", expiresAt: plus(T0, HOUR) });
  w.referenced.add("f");
  w.putTake({ takeId: "g", status: "discarded", expiresAt: plus(T0, HOUR) });
  for (const take of [expiredUploading, expiredFailed, boundary, referencedTake]) w.objects.set(take.key, new Uint8Array(8));

  const result = await w.service.cleanupAbandoned({ userId: "alice", trackId: "track-1", now });
  assert.ok(result.ok);
  assert.deepEqual([...result.deletedTakeIds].sort(), ["a", "b", "c"]);
  for (const id of ["a", "b", "c"]) {
    assert.equal(await w.deps.store.getTake("alice", "track-1", id), undefined, `${id} record removed`);
    assert.ok(!w.objects.has(`takes/alice/track-1/${id}`), `${id} object removed`);
  }
  for (const id of ["d", "e", "f", "g"]) {
    assert.ok(await w.deps.store.getTake("alice", "track-1", id), `${id} kept`);
  }
  assert.ok(w.objects.has(referencedTake.key), "referenced object kept");

  // The now argument defaults to deps.now().
  const late = w.putTake({ takeId: "h", status: "uploading", expiresAt: plus(T0, HOUR) });
  w.setClock(plus(T0, 2 * HOUR));
  const defaulted = await w.service.cleanupAbandoned({ userId: "alice", trackId: "track-1" });
  assert.ok(defaulted.ok);
  assert.deepEqual(defaulted.deletedTakeIds, [late.takeId]);

  const foreign = await w.service.cleanupAbandoned({ userId: "bob", trackId: "track-1", now });
  assert.ok(!foreign.ok && foreign.status === 404);
  const missing = await w.service.cleanupAbandoned({ userId: "alice", trackId: "track-999", now });
  assert.ok(!missing.ok && missing.status === 404);
});

test("takes: handleTrackDeleted removes every take and object of the track, referenced or not", async () => {
  const w = world();
  w.addTrack("alice", "track-1", 1, true); // already deleted: the cleanup still runs
  w.addTrack("alice", "track-2");
  w.addTrack("bob", "track-1");
  const mine = [w.putTake({ takeId: "a", status: "uploading" }), w.putTake({ takeId: "b", status: "ready" }),
    w.putTake({ takeId: "c", status: "failed" }), w.putTake({ takeId: "d", status: "discarded" })];
  w.referenced.add("b");
  for (const take of mine) w.objects.set(take.key, new Uint8Array(8));
  const otherTrack = w.putTake({ takeId: "x", trackId: "track-2", key: "takes/alice/track-2/x" });
  const otherUser = w.putTake({ takeId: "y", userId: "bob", key: "takes/bob/track-1/y" });
  w.objects.set(otherTrack.key, new Uint8Array(8));
  w.objects.set(otherUser.key, new Uint8Array(8));

  const result = await w.service.handleTrackDeleted({ userId: "alice", trackId: "track-1" });
  assert.ok(result.ok);
  assert.deepEqual([...result.deletedTakeIds].sort(), ["a", "b", "c", "d"]);
  for (const take of mine) {
    assert.equal(await w.deps.store.getTake("alice", "track-1", take.takeId), undefined);
    assert.ok(!w.objects.has(take.key));
  }
  assert.ok(await w.deps.store.getTake("alice", "track-2", "x"), "other track untouched");
  assert.ok(await w.deps.store.getTake("bob", "track-1", "y"), "other user untouched");
  assert.ok(w.objects.has(otherTrack.key) && w.objects.has(otherUser.key));
});

/** Calls the API the way the take routes are reached: only the take service injected, or nothing. */
function api(takes: TakeService | undefined) {
  const deps = (takes === undefined ? {} : { takes }) as unknown as Deps;
  return async (user: string | undefined, routeKey: string, options: { trackId?: string; takeId?: string; body?: unknown } = {}) => {
    const event: HttpEvent = {
      routeKey,
      pathParameters: { trackId: options.trackId, takeId: options.takeId },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      requestContext: user === undefined ? {} : { authorizer: { jwt: { claims: { sub: user } } } },
    };
    const result = await handle(deps, event);
    return { status: result.statusCode, body: JSON.parse(result.body) as Record<string, unknown>, raw: result.body };
  };
}

const TAKE_ROUTES = [
  "POST /tracks/{trackId}/takes",
  "POST /tracks/{trackId}/takes/{takeId}/finalize",
  "GET /tracks/{trackId}/takes",
  "GET /tracks/{trackId}/takes/{takeId}/playback",
  "DELETE /tracks/{trackId}/takes/{takeId}",
] as const;

test("takes: all five routes answer 401 before anything else when the sub claim is missing or empty", async () => {
  const w = world();
  for (const call of [api(w.service), api(undefined)]) {
    for (const routeKey of TAKE_ROUTES) {
      for (const user of [undefined, ""]) {
        const result = await call(user, routeKey, { trackId: "track-1", takeId: "take-1" });
        assert.equal(result.status, 401, `${routeKey} user=${JSON.stringify(user)}`);
        assert.deepEqual(Object.keys(result.body), ["message"]);
      }
    }
  }
});

test("takes: all five routes answer 501 when the take service is not wired", async () => {
  const call = api(undefined);
  for (const routeKey of TAKE_ROUTES) {
    const result = await call("alice", routeKey, { trackId: "track-1", takeId: "take-1", body: { contentType: "audio/wav", sizeBytes: 8 } });
    assert.equal(result.status, 501, routeKey);
    assert.deepEqual(Object.keys(result.body), ["message"]);
  }
});

test("takes: the routes work with only the take service injected, taking userId from the sub claim", async () => {
  const w = world();
  w.addTrack();
  const call = api(w.service);

  const begun = await call("alice", "POST /tracks/{trackId}/takes", {
    trackId: "track-1",
    body: { contentType: "audio/wav", sizeBytes: 8, userId: "bob" }, // a body userId is ignored
  });
  assert.equal(begun.status, 201);
  assert.deepEqual(Object.keys(begun.body).sort(), ["take", "upload"]);
  const take = begun.body.take as Take;
  assert.equal(take.status, "uploading");
  assert.equal(take.userId, "alice", "userId comes from the JWT sub, not the body");
  assert.deepEqual(begun.body.upload, { url: `https://upload.example/${take.key}`, fields: { key: take.key, "Content-Type": "audio/wav" } });

  // Finalize before the object lands: the service refusal maps to its HTTP status, with only a message.
  const early = await call("alice", "POST /tracks/{trackId}/takes/{takeId}/finalize", { trackId: "track-1", takeId: take.takeId });
  assert.equal(early.status, 409);
  assert.deepEqual(Object.keys(early.body), ["message"]);

  w.objects.set(take.key, new Uint8Array(8));
  const finalized = await call("alice", "POST /tracks/{trackId}/takes/{takeId}/finalize", { trackId: "track-1", takeId: take.takeId });
  assert.equal(finalized.status, 200);
  assert.deepEqual(Object.keys(finalized.body), ["take"]);
  assert.equal((finalized.body.take as Take).status, "ready");
  const duplicate = await call("alice", "POST /tracks/{trackId}/takes/{takeId}/finalize", { trackId: "track-1", takeId: take.takeId });
  assert.equal(duplicate.status, 200);
  assert.deepEqual(duplicate.body.take, finalized.body.take);

  const listed = await call("alice", "GET /tracks/{trackId}/takes", { trackId: "track-1" });
  assert.equal(listed.status, 200);
  assert.deepEqual(Object.keys(listed.body), ["takes"]);
  assert.deepEqual((listed.body.takes as Take[]).map((t) => t.takeId), [take.takeId]);

  const played = await call("alice", "GET /tracks/{trackId}/takes/{takeId}/playback", { trackId: "track-1", takeId: take.takeId });
  assert.equal(played.status, 200);
  assert.deepEqual(Object.keys(played.body).sort(), ["take", "url"]);
  assert.equal(played.body.url, `https://download.example/${take.key}?name=${take.takeId}.wav&type=audio/wav`);

  const discarded = await call("alice", "DELETE /tracks/{trackId}/takes/{takeId}", { trackId: "track-1", takeId: take.takeId });
  assert.equal(discarded.status, 200, "discard answers 200, not 204");
  assert.equal((discarded.body.take as Take).status, "discarded");
});

test("takes: a service refusal maps to its HTTP status and leaks nothing about other users' takes", async () => {
  const w = world();
  w.addTrack();
  const call = api(w.service);

  const badType = await call("alice", "POST /tracks/{trackId}/takes", { trackId: "track-1", body: { contentType: "audio/ogg", sizeBytes: 8 } });
  assert.equal(badType.status, 415);
  assert.deepEqual(Object.keys(badType.body), ["message"]);

  const begun = await call("alice", "POST /tracks/{trackId}/takes", { trackId: "track-1", body: { contentType: "audio/wav", sizeBytes: 8 } });
  const take = begun.body.take as Take;

  // Another user's track on every route: 404, and the body does not name the take.
  for (const routeKey of TAKE_ROUTES) {
    const result = await call("bob", routeKey, { trackId: "track-1", takeId: take.takeId, body: { contentType: "audio/wav", sizeBytes: 8 } });
    assert.equal(result.status, 404, routeKey);
    assert.deepEqual(Object.keys(result.body), ["message"]);
    assert.ok(!result.raw.includes(take.takeId), `${routeKey} leaked the takeId`);
  }

  const stale = await call("alice", "POST /tracks/{trackId}/takes", { trackId: "track-1", body: { contentType: "audio/wav", sizeBytes: 8, expectedRevision: 42 } });
  assert.equal(stale.status, 409);
  assert.deepEqual(Object.keys(stale.body), ["message"]);
});
