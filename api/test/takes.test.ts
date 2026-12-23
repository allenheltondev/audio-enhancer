import assert from "node:assert/strict";
import { test } from "node:test";
import { handle, type Deps, type HttpEvent, type Track } from "../src/app.js";
import { MAX_TAKE_BYTES, TAKE_CONTENT_TYPES, createTakeService, type Take, type TakeDeps } from "../src/takes.js";

/** An in-memory world for the take service: tracks, takes and objects, all in maps. */
function world() {
  const tracks = new Map<string, { trackId: string; userId: string; revision: number; deleted?: boolean }>();
  const takes = new Map<string, Take>();
  const objects = new Map<string, { bytes: Uint8Array; contentType: string }>();
  const referenced = new Set<string>();
  const deletedObjects: string[] = [];
  let ids = 0;
  let clock = "2026-01-01T00:00:00.000Z";
  const decodes: { key: string; contentType: string }[] = [];
  let decodeError: Error | undefined;
  let decodeDuration = 12.5;

  const deps: TakeDeps = {
    store: {
      async getTrack(userId, trackId) { return tracks.get(`${userId}/${trackId}`); },
      async getTake(userId, trackId, takeId) { return takes.get(`${userId}/${trackId}/${takeId}`); },
      async listTakes(userId, trackId) {
        return [...takes.values()].filter((take) => take.userId === userId && take.trackId === trackId);
      },
      async putTake(take) { takes.set(`${take.userId}/${take.trackId}/${take.takeId}`, structuredClone(take)); },
      async deleteTake(userId, trackId, takeId) { takes.delete(`${userId}/${trackId}/${takeId}`); },
      async referencedTakeIds(userId, trackId) {
        return [...referenced].filter((id) => takes.get(`${userId}/${trackId}/${id}`));
      },
    },
    storage: {
      async presignUpload(key, contentType) { return { url: `https://upload.example/${key}`, fields: { key, "Content-Type": contentType } }; },
      async presignDownload(key, filename, contentType) { return `https://download.example/${key}?name=${filename}&type=${contentType}`; },
      async head(key) {
        const object = objects.get(key);
        return object ? { sizeBytes: object.bytes.length, contentType: object.contentType } : undefined;
      },
      async read(key) { return objects.get(key)?.bytes; },
      async delete(key) { deletedObjects.push(key); objects.delete(key); },
    },
    async decode(bytes, contentType) {
      decodes.push({ key: "", contentType });
      if (decodeError) throw decodeError;
      return { durationSeconds: decodeDuration };
    },
    now: () => clock,
    newId: () => `take-${++ids}`,
  };

  const service = createTakeService(deps);
  const addTrack = (userId: string, trackId: string, revision = 1, deleted = false) =>
    tracks.set(`${userId}/${trackId}`, { trackId, userId, revision, ...(deleted ? { deleted: true } : {}) });
  const addObject = (key: string, size = 1000, contentType = "audio/wav") =>
    objects.set(key, { bytes: new Uint8Array(size), contentType });
  const setClock = (iso: string) => { clock = iso; };
  const failDecode = (error: Error | undefined) => { decodeError = error; };
  const setDuration = (duration: number) => { decodeDuration = duration; };
  const reference = (userId: string, trackId: string, takeId: string) => {
    takes.set(`${userId}/${trackId}/${takeId}`, takes.get(`${userId}/${trackId}/${takeId}`)!);
    referenced.add(takeId);
  };
  return { service, deps, tracks, takes, objects, referenced, deletedObjects, decodes, addTrack, addObject, setClock, failDecode, setDuration, reference };
}

test("beginUpload creates an uploading take with a scoped key and a presigned upload", async () => {
  const w = world();
  w.addTrack("alice", "track-1");
  const result = await w.service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 5000 });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.take.status, "uploading");
  assert.equal(result.take.contentType, "audio/wav");
  assert.equal(result.take.sizeBytes, 5000);
  assert.equal(result.take.createdAt, "2026-01-01T00:00:00.000Z");
  assert.ok(Date.parse(result.take.expiresAt) >= Date.parse(result.take.createdAt) + 60 * 60 * 1000, "expiresAt is at least an hour out");
  assert.ok(result.take.key.includes("alice"), "key contains the userId");
  assert.ok(result.take.key.includes("track-1"), "key contains the trackId");
  assert.ok(result.take.key.includes(result.take.takeId), "key contains the takeId");
  assert.equal(result.upload.url, `https://upload.example/${result.take.key}`);
  assert.equal(result.upload.fields.key, result.take.key);
});

test("beginUpload refuses another user's track, a deleted track and a missing track identically", async () => {
  const w = world();
  w.addTrack("alice", "track-1");
  w.addTrack("alice", "track-2", 1, true);
  for (const trackId of ["track-1", "track-2", "track-3"]) {
    const result = await w.service.beginUpload({ userId: "bob", trackId, contentType: "audio/wav", sizeBytes: 5000 });
    assert.deepEqual(result, { ok: false, status: 404, code: "not-found", message: "Not found." });
  }
});

test("beginUpload checks ownership before validation, so a non-owner learns nothing", async () => {
  const w = world();
  w.addTrack("alice", "track-1");
  // An unsupported type and a bad size would fail validation for the owner; for a non-owner it is still 404.
  const result = await w.service.beginUpload({ userId: "bob", trackId: "track-1", contentType: "video/mp4", sizeBytes: -1 });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.status, 404);
  assert.equal(result.code, "not-found");
});

test("beginUpload checks the expected revision", async () => {
  const w = world();
  w.addTrack("alice", "track-1", 3);
  const stale = await w.service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 5000, expectedRevision: 2 });
  assert.equal(stale.ok, false);
  if (stale.ok) return;
  assert.equal(stale.status, 409);
  assert.equal(stale.code, "stale-revision");
  const current = await w.service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 5000, expectedRevision: 3 });
  assert.equal(current.ok, true);
});

test("beginUpload refuses unsupported types and bad sizes", async () => {
  const w = world();
  w.addTrack("alice", "track-1");
  const type = await w.service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "video/mp4", sizeBytes: 5000 });
  assert.equal(type.ok, false);
  if (type.ok) return;
  assert.equal(type.status, 415);
  assert.equal(type.code, "unsupported-type");

  const zero = await w.service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 0 });
  assert.equal(zero.ok, false);
  if (zero.ok) return;
  assert.equal(zero.status, 400);
  assert.equal(zero.code, "invalid-size");

  const negative = await w.service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: -100 });
  assert.equal(negative.ok, false);
  if (negative.ok) return;
  assert.equal(negative.status, 400);

  const huge = await w.service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: MAX_TAKE_BYTES + 1 });
  assert.equal(huge.ok, false);
  if (huge.ok) return;
  assert.equal(huge.status, 413);
  assert.equal(huge.code, "too-large");

  const exact = await w.service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: MAX_TAKE_BYTES });
  assert.equal(exact.ok, true, "exactly MAX_TAKE_BYTES is allowed");
});

test("TAKE_CONTENT_TYPES contains at least the required types", () => {
  for (const type of ["audio/wav", "audio/mpeg", "audio/mp4", "audio/x-m4a", "audio/webm"]) {
    assert.ok(TAKE_CONTENT_TYPES.includes(type), `includes ${type}`);
  }
  assert.equal(MAX_TAKE_BYTES, 100 * 1024 * 1024);
});

test("finalize marks an uploading take ready once its object has landed", async () => {
  const w = world();
  w.addTrack("alice", "track-1");
  const begun = await w.service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 5000 });
  assert.equal(begun.ok, true);
  if (!begun.ok) return;
  w.addObject(begun.take.key, 5000);
  const finalized = await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  assert.equal(finalized.ok, true);
  if (!finalized.ok) return;
  assert.equal(finalized.take.status, "ready");
  assert.equal(finalized.take.durationSeconds, 12.5);
  assert.equal(finalized.take.sizeBytes, 5000);
});

test("finalize before the object lands is 409 upload-incomplete and stays retryable", async () => {
  const w = world();
  w.addTrack("alice", "track-1");
  const begun = await w.service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 5000 });
  if (!begun.ok) return;
  const early = await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  assert.equal(early.ok, false);
  if (early.ok) return;
  assert.equal(early.status, 409);
  assert.equal(early.code, "upload-incomplete");
  const stillUploading = await w.deps.store.getTake("alice", "track-1", begun.take.takeId);
  assert.equal(stillUploading?.status, "uploading", "the take stays uploading");

  w.addObject(begun.take.key, 5000);
  const retry = await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  assert.equal(retry.ok, true, "a later finalize succeeds once the object is there");
});

test("finalize of undecodable media marks the take failed, and a later finalize can succeed", async () => {
  const w = world();
  w.addTrack("alice", "track-1");
  const begun = await w.service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 5000 });
  if (!begun.ok) return;
  w.addObject(begun.take.key, 5000);
  w.failDecode(new Error("not audio"));
  const bad = await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  assert.equal(bad.ok, false);
  if (bad.ok) return;
  assert.equal(bad.status, 422);
  assert.equal(bad.code, "invalid-media");
  assert.equal((await w.deps.store.getTake("alice", "track-1", begun.take.takeId))?.status, "failed");

  // Failed is not terminal: fixing the object and finalizing again succeeds.
  w.failDecode(undefined);
  const fixed = await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  assert.equal(fixed.ok, true);
  if (!fixed.ok) return;
  assert.equal(fixed.take.status, "ready");
});

test("finalize of a non-positive decoded duration is invalid-media", async () => {
  const w = world();
  w.addTrack("alice", "track-1");
  const begun = await w.service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 5000 });
  if (!begun.ok) return;
  w.addObject(begun.take.key, 5000);
  w.setDuration(0);
  const result = await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.status, 422);
  assert.equal(result.code, "invalid-media");
});

test("finalize checks the actual object size against MAX_TAKE_BYTES", async () => {
  const w = world();
  w.addTrack("alice", "track-1");
  const begun = await w.service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 5000 });
  if (!begun.ok) return;
  w.addObject(begun.take.key, MAX_TAKE_BYTES + 1);
  const result = await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.status, 413);
  assert.equal(result.code, "too-large");
});

test("duplicate finalize of a ready take is idempotent", async () => {
  const w = world();
  w.addTrack("alice", "track-1");
  const begun = await w.service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 5000 });
  if (!begun.ok) return;
  w.addObject(begun.take.key, 5000);
  const first = await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  assert.equal(first.ok, true);
  if (!first.ok) return;
  const decodesAfterFirst = w.decodes.length;
  const second = await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  assert.equal(second.ok, true);
  if (!second.ok) return;
  assert.deepEqual(second.take, first.take, "the same take comes back, unchanged");
  assert.equal(w.decodes.length, decodesAfterFirst, "no re-decode side effects");
});

test("finalize checks the expected revision", async () => {
  const w = world();
  w.addTrack("alice", "track-1", 2);
  const begun = await w.service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 5000 });
  if (!begun.ok) return;
  w.addObject(begun.take.key, 5000);
  const stale = await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId, expectedRevision: 1 });
  assert.equal(stale.ok, false);
  if (stale.ok) return;
  assert.equal(stale.status, 409);
  assert.equal(stale.code, "stale-revision");
  const current = await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId, expectedRevision: 2 });
  assert.equal(current.ok, true);
});

test("list returns uploading and ready takes, oldest first", async () => {
  const w = world();
  w.addTrack("alice", "track-1");
  w.setClock("2026-01-01T00:00:00.000Z");
  const first = await w.service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 100 });
  if (!first.ok) return;
  w.setClock("2026-01-01T00:01:00.000Z");
  const second = await w.service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 100 });
  if (!second.ok) return;
  w.addObject(first.take.key, 100);
  await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: first.take.takeId });
  // A discarded take is not listed.
  await w.service.discard({ userId: "alice", trackId: "track-1", takeId: second.take.takeId });
  const third = await w.service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 100 });
  if (!third.ok) return;

  const listed = await w.service.list({ userId: "alice", trackId: "track-1" });
  assert.equal(listed.ok, true);
  if (!listed.ok) return;
  assert.deepEqual(listed.takes.map((take) => take.takeId), [first.take.takeId, third.take.takeId]);
  assert.deepEqual(listed.takes.map((take) => take.status), ["ready", "uploading"]);
});

test("list of another user's track is 404", async () => {
  const w = world();
  w.addTrack("alice", "track-1");
  const result = await w.service.list({ userId: "bob", trackId: "track-1" });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.status, 404);
});

test("playback of a ready take returns a presigned download URL", async () => {
  const w = world();
  w.addTrack("alice", "track-1");
  const begun = await w.service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/mpeg", sizeBytes: 5000 });
  if (!begun.ok) return;
  w.addObject(begun.take.key, 5000);
  await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  const result = await w.service.playback({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.take.status, "ready");
  assert.ok(result.url.includes(begun.take.key));
  assert.ok(result.url.includes("audio/mpeg"));
});

test("playback of an uploading or failed take is 409 not-ready", async () => {
  const w = world();
  w.addTrack("alice", "track-1");
  const begun = await w.service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 5000 });
  if (!begun.ok) return;
  const uploading = await w.service.playback({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  assert.equal(uploading.ok, false);
  if (uploading.ok) return;
  assert.equal(uploading.status, 409);
  assert.equal(uploading.code, "not-ready");

  w.addObject(begun.take.key, 5000);
  w.failDecode(new Error("bad"));
  await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  const failed = await w.service.playback({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  assert.equal(failed.ok, false);
  if (failed.ok) return;
  assert.equal(failed.status, 409);
  assert.equal(failed.code, "not-ready");
});

test("playback of a discarded take is 404", async () => {
  const w = world();
  w.addTrack("alice", "track-1");
  const begun = await w.service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 5000 });
  if (!begun.ok) return;
  w.addObject(begun.take.key, 5000);
  await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  await w.service.discard({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  const result = await w.service.playback({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.status, 404);
  assert.equal(result.code, "not-found");
});

test("finalize of a discarded take is 404", async () => {
  const w = world();
  w.addTrack("alice", "track-1");
  const begun = await w.service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 5000 });
  if (!begun.ok) return;
  await w.service.discard({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  const result = await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.status, 404);
});

test("playback of another user's take is 404 and leaks nothing", async () => {
  const w = world();
  w.addTrack("alice", "track-1");
  const begun = await w.service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 5000 });
  if (!begun.ok) return;
  w.addObject(begun.take.key, 5000);
  await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  const result = await w.service.playback({ userId: "bob", trackId: "track-1", takeId: begun.take.takeId });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.status, 404);
  assert.ok(!result.message.includes(begun.take.takeId), "the message does not identify the take");
});

test("discard marks a take discarded and deletes its object", async () => {
  const w = world();
  w.addTrack("alice", "track-1");
  const begun = await w.service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 5000 });
  if (!begun.ok) return;
  w.addObject(begun.take.key, 5000);
  await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  const result = await w.service.discard({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.take.status, "discarded");
  assert.ok(w.deletedObjects.includes(begun.take.key), "the object is deleted");
  assert.equal(w.objects.has(begun.take.key), false);
});

test("discard is idempotent for an already-discarded take", async () => {
  const w = world();
  w.addTrack("alice", "track-1");
  const begun = await w.service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 5000 });
  if (!begun.ok) return;
  w.addObject(begun.take.key, 5000);
  const first = await w.service.discard({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  assert.equal(first.ok, true);
  const deletesAfterFirst = w.deletedObjects.length;
  const second = await w.service.discard({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  assert.equal(second.ok, true);
  if (!second.ok) return;
  assert.equal(second.take.status, "discarded");
  assert.equal(w.deletedObjects.length, deletesAfterFirst, "the object is not deleted twice");
});

test("discard of a referenced take is 409 referenced and deletes nothing", async () => {
  const w = world();
  w.addTrack("alice", "track-1");
  const begun = await w.service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 5000 });
  if (!begun.ok) return;
  w.addObject(begun.take.key, 5000);
  await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  w.reference("alice", "track-1", begun.take.takeId);
  const result = await w.service.discard({ userId: "alice", trackId: "track-1", takeId: begun.take.takeId });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.status, 409);
  assert.equal(result.code, "referenced");
  assert.equal(w.deletedObjects.length, 0, "nothing is deleted");
  assert.equal((await w.deps.store.getTake("alice", "track-1", begun.take.takeId))?.status, "ready", "the take is unchanged");
});

test("cleanupAbandoned deletes expired uploading and failed takes, never ready or referenced ones", async () => {
  const w = world();
  w.addTrack("alice", "track-1");
  // All of these begin at 00:00, so they expire at 01:00 (one hour later).
  w.setClock("2026-01-01T00:00:00.000Z");
  const expired = await w.service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 100 });
  if (!expired.ok) return;
  const failed = await w.service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 100 });
  if (!failed.ok) return;
  w.addObject(failed.take.key, 100);
  w.failDecode(new Error("not audio"));
  await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: failed.take.takeId });
  w.failDecode(undefined);
  assert.equal((await w.deps.store.getTake("alice", "track-1", failed.take.takeId))?.status, "failed");
  const ready = await w.service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 100 });
  if (!ready.ok) return;
  w.addObject(ready.take.key, 100);
  await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: ready.take.takeId });
  const referencedTake = await w.service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 100 });
  if (!referencedTake.ok) return;
  w.reference("alice", "track-1", referencedTake.take.takeId);
  // A fresh take, begun at 00:30, does not expire until 01:30.
  w.setClock("2026-01-01T00:30:00.000Z");
  const fresh = await w.service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 100 });
  if (!fresh.ok) return;

  // At 01:15 the 00:00 takes have expired and the 00:30 one has not.
  w.setClock("2026-01-01T01:15:00.000Z");
  const result = await w.service.cleanupAbandoned({ userId: "alice", trackId: "track-1" });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual([...result.deletedTakeIds].sort(), [expired.take.takeId, failed.take.takeId].sort());
  assert.equal(w.takes.has(`alice/track-1/${fresh.take.takeId}`), true, "a fresh uploading take is kept");
  assert.equal(w.takes.has(`alice/track-1/${ready.take.takeId}`), true, "a ready take is kept, even expired");
  assert.equal(w.takes.has(`alice/track-1/${referencedTake.take.takeId}`), true, "a referenced take is kept, even expired");
  assert.ok(w.deletedObjects.includes(expired.take.key), "the expired take's object is removed");
  assert.ok(w.deletedObjects.includes(failed.take.key), "the failed take's object is removed");
});

test("cleanupAbandoned defaults now to deps.now() and accepts an explicit now", async () => {
  const w = world();
  w.addTrack("alice", "track-1");
  w.setClock("2026-01-01T00:00:00.000Z");
  const begun = await w.service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 100 });
  if (!begun.ok) return;

  const early = await w.service.cleanupAbandoned({ userId: "alice", trackId: "track-1", now: "2026-01-01T00:30:00.000Z" });
  assert.equal(early.ok, true);
  if (!early.ok) return;
  assert.deepEqual(early.deletedTakeIds, [], "not yet expired at the explicit now");

  const late = await w.service.cleanupAbandoned({ userId: "alice", trackId: "track-1", now: "2026-01-01T02:00:00.000Z" });
  assert.equal(late.ok, true);
  if (!late.ok) return;
  assert.deepEqual(late.deletedTakeIds, [begun.take.takeId]);
});

test("handleTrackDeleted removes all of the track's takes and objects, referenced or not", async () => {
  const w = world();
  w.addTrack("alice", "track-1");
  const first = await w.service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 100 });
  if (!first.ok) return;
  const second = await w.service.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/wav", sizeBytes: 100 });
  if (!second.ok) return;
  w.addObject(first.take.key, 100);
  w.addObject(second.take.key, 100);
  await w.service.finalize({ userId: "alice", trackId: "track-1", takeId: first.take.takeId });
  w.reference("alice", "track-1", first.take.takeId);

  const result = await w.service.handleTrackDeleted({ userId: "alice", trackId: "track-1" });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual([...result.deletedTakeIds].sort(), [first.take.takeId, second.take.takeId].sort());
  assert.equal(w.takes.size, 0, "no takes remain");
  assert.equal(w.objects.size, 0, "no objects remain");
});

// --- HTTP routes through app.ts ---

/** A world with the full Deps, wiring only the take service (as the issue requires). */
function httpWorld() {
  const w = world();
  const tracks = new Map<string, Track>();
  const deps: Deps = {
    tracks: {
      async put(track) { tracks.set(`${track.userId}/${track.trackId}`, track); },
      async patch(track, fields) { return { ...track, ...fields }; },
      async patchIf() { return undefined; },
      async get(userId, trackId) { return tracks.get(`${userId}/${trackId}`); },
      async list(userId) { return [...tracks.values()].filter((track) => track.userId === userId); },
      async unsent() { return []; },
    },
    storage: {
      async presignUpload() { return { url: "https://upload.example", fields: {} }; },
      async exists() { return false; },
      async presignDownload() { return "https://download.example"; },
      async presignInline() { return "https://inline.example"; },
      async getJson() { return undefined; },
      async putJson() {},
    },
    transcriber: { async start() {}, async status() { return "FAILED"; } },
    enhancer: { async start() { return { enhancedKey: "", failureKey: "" }; } },
    exporter: { async start() {} },
    proofreader: { async start() {} },
    activity: { async track() {} },
    narration: { async report() {} },
    takes: w.service,
    newId: () => "track-1",
    now: () => "2026-01-01T00:00:00.000Z",
  };
  // The take service's store reads tracks from its own map; keep the two in sync for these tests.
  const addTrack = (userId: string, trackId: string, revision = 1) => {
    w.addTrack(userId, trackId, revision);
    tracks.set(`${userId}/${trackId}`, { userId, trackId, filename: "f.wav", contentType: "audio/wav", status: "UPLOADED", rawKey: "raw", createdAt: "2026-01-01T00:00:00.000Z" });
  };
  const call = async (user: string | undefined, routeKey: string, options: { trackId?: string; takeId?: string; body?: unknown } = {}) => {
    const event: HttpEvent = {
      routeKey,
      pathParameters: { trackId: options.trackId, takeId: options.takeId },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      requestContext: user === undefined ? {} : { authorizer: { jwt: { claims: { sub: user } } } },
    };
    const result = await handle(deps, event);
    return { status: result.statusCode, body: JSON.parse(result.body) as Record<string, unknown> };
  };
  return { ...w, deps, call, addTrack };
}

test("POST /tracks/{trackId}/takes returns 201 with the take and the upload", async () => {
  const w = httpWorld();
  w.addTrack("alice", "track-1");
  const result = await w.call("alice", "POST /tracks/{trackId}/takes", { trackId: "track-1", body: { contentType: "audio/wav", sizeBytes: 5000 } });
  assert.equal(result.status, 201);
  const take = result.body.take as Take;
  assert.equal(take.status, "uploading");
  assert.ok(result.body.upload, "the upload presign is in the body");
});

test("take routes return 401 without a sub claim, before anything else", async () => {
  const w = httpWorld();
  w.addTrack("alice", "track-1");
  for (const [routeKey, options] of [
    ["POST /tracks/{trackId}/takes", { trackId: "track-1", body: { contentType: "audio/wav", sizeBytes: 1 } }],
    ["POST /tracks/{trackId}/takes/{takeId}/finalize", { trackId: "track-1", takeId: "take-1" }],
    ["GET /tracks/{trackId}/takes", { trackId: "track-1" }],
    ["GET /tracks/{trackId}/takes/{takeId}/playback", { trackId: "track-1", takeId: "take-1" }],
    ["DELETE /tracks/{trackId}/takes/{takeId}", { trackId: "track-1", takeId: "take-1" }],
  ] as const) {
    const result = await w.call(undefined, routeKey, options);
    assert.equal(result.status, 401, `${routeKey} is 401 unauthenticated`);
  }
});

test("take routes return 501 when deps.takes is absent", async () => {
  const w = httpWorld();
  w.addTrack("alice", "track-1");
  w.deps.takes = undefined;
  for (const [routeKey, options] of [
    ["POST /tracks/{trackId}/takes", { trackId: "track-1", body: { contentType: "audio/wav", sizeBytes: 1 } }],
    ["POST /tracks/{trackId}/takes/{takeId}/finalize", { trackId: "track-1", takeId: "take-1" }],
    ["GET /tracks/{trackId}/takes", { trackId: "track-1" }],
    ["GET /tracks/{trackId}/takes/{takeId}/playback", { trackId: "track-1", takeId: "take-1" }],
    ["DELETE /tracks/{trackId}/takes/{takeId}", { trackId: "track-1", takeId: "take-1" }],
  ] as const) {
    const result = await w.call("alice", routeKey, options);
    assert.equal(result.status, 501, `${routeKey} is 501 when takes are not wired`);
    assert.ok(typeof result.body.message === "string", "the error body is the usual {message}");
    assert.equal(result.body.take, undefined);
    assert.equal(result.body.takes, undefined);
    assert.equal(result.body.upload, undefined);
    assert.equal(result.body.url, undefined);
  }
});

test("GET /tracks/{trackId}/takes returns 200 with the takes", async () => {
  const w = httpWorld();
  w.addTrack("alice", "track-1");
  await w.call("alice", "POST /tracks/{trackId}/takes", { trackId: "track-1", body: { contentType: "audio/wav", sizeBytes: 100 } });
  const result = await w.call("alice", "GET /tracks/{trackId}/takes", { trackId: "track-1" });
  assert.equal(result.status, 200);
  const takes = result.body.takes as Take[];
  assert.equal(takes.length, 1);
  assert.equal(takes[0]!.status, "uploading");
});

test("GET /tracks/{trackId}/takes of another user's track is 404 with no take details", async () => {
  const w = httpWorld();
  w.addTrack("alice", "track-1");
  const begun = await w.call("alice", "POST /tracks/{trackId}/takes", { trackId: "track-1", body: { contentType: "audio/wav", sizeBytes: 100 } });
  const takeId = (begun.body.take as Take).takeId;
  const result = await w.call("bob", "GET /tracks/{trackId}/takes", { trackId: "track-1" });
  assert.equal(result.status, 404);
  assert.ok(!JSON.stringify(result.body).includes(takeId), "the body does not identify the take");
});

test("POST finalize route returns 200 with the ready take, and 409 before the object lands", async () => {
  const w = httpWorld();
  w.addTrack("alice", "track-1");
  const begun = await w.call("alice", "POST /tracks/{trackId}/takes", { trackId: "track-1", body: { contentType: "audio/wav", sizeBytes: 100 } });
  const take = begun.body.take as Take;
  const early = await w.call("alice", "POST /tracks/{trackId}/takes/{takeId}/finalize", { trackId: "track-1", takeId: take.takeId });
  assert.equal(early.status, 409);
  assert.ok(typeof early.body.message === "string");
  assert.equal(early.body.take, undefined);

  w.addObject(take.key, 100);
  const done = await w.call("alice", "POST /tracks/{trackId}/takes/{takeId}/finalize", { trackId: "track-1", takeId: take.takeId });
  assert.equal(done.status, 200);
  assert.equal((done.body.take as Take).status, "ready");

  const again = await w.call("alice", "POST /tracks/{trackId}/takes/{takeId}/finalize", { trackId: "track-1", takeId: take.takeId });
  assert.equal(again.status, 200, "a duplicate finalize is also 200");
  assert.deepEqual(again.body.take, done.body.take);
});

test("GET playback route returns 200 with the take and url for a ready take", async () => {
  const w = httpWorld();
  w.addTrack("alice", "track-1");
  const begun = await w.call("alice", "POST /tracks/{trackId}/takes", { trackId: "track-1", body: { contentType: "audio/wav", sizeBytes: 100 } });
  const take = begun.body.take as Take;
  w.addObject(take.key, 100);
  await w.call("alice", "POST /tracks/{trackId}/takes/{takeId}/finalize", { trackId: "track-1", takeId: take.takeId });
  const result = await w.call("alice", "GET /tracks/{trackId}/takes/{takeId}/playback", { trackId: "track-1", takeId: take.takeId });
  assert.equal(result.status, 200);
  assert.equal(typeof result.body.url, "string");
  assert.equal((result.body.take as Take).status, "ready");
});

test("DELETE take route returns 200 with the discarded take", async () => {
  const w = httpWorld();
  w.addTrack("alice", "track-1");
  const begun = await w.call("alice", "POST /tracks/{trackId}/takes", { trackId: "track-1", body: { contentType: "audio/wav", sizeBytes: 100 } });
  const take = begun.body.take as Take;
  w.addObject(take.key, 100);
  await w.call("alice", "POST /tracks/{trackId}/takes/{takeId}/finalize", { trackId: "track-1", takeId: take.takeId });
  const result = await w.call("alice", "DELETE /tracks/{trackId}/takes/{takeId}", { trackId: "track-1", takeId: take.takeId });
  assert.equal(result.status, 200);
  assert.equal((result.body.take as Take).status, "discarded");
});

test("a service refusal maps to its HTTP status with only a message in the body", async () => {
  const w = httpWorld();
  w.addTrack("alice", "track-1");
  const unsupported = await w.call("alice", "POST /tracks/{trackId}/takes", { trackId: "track-1", body: { contentType: "video/mp4", sizeBytes: 100 } });
  assert.equal(unsupported.status, 415);
  assert.deepEqual(Object.keys(unsupported.body), ["message"]);
  const tooLarge = await w.call("alice", "POST /tracks/{trackId}/takes", { trackId: "track-1", body: { contentType: "audio/wav", sizeBytes: MAX_TAKE_BYTES + 1 } });
  assert.equal(tooLarge.status, 413);
  assert.deepEqual(Object.keys(tooLarge.body), ["message"]);

  const stale = await w.call("alice", "POST /tracks/{trackId}/takes", { trackId: "track-1", body: { contentType: "audio/wav", sizeBytes: 100, expectedRevision: 99 } });
  assert.equal(stale.status, 409);
  assert.deepEqual(Object.keys(stale.body), ["message"]);
});

test("a non-owner learns nothing from validation errors: ownership is decided first", async () => {
  const w = httpWorld();
  w.addTrack("alice", "track-1");
  // Bodies that would fail validation for the owner all read as 404 for a non-owner.
  for (const body of [
    { contentType: "video/mp4", sizeBytes: 100 },
    { contentType: "audio/wav", sizeBytes: -1 },
    { contentType: "audio/wav", sizeBytes: MAX_TAKE_BYTES + 1 },
    { contentType: "audio/wav", sizeBytes: 100, expectedRevision: 99 },
    {},
  ]) {
    const result = await w.call("bob", "POST /tracks/{trackId}/takes", { trackId: "track-1", body });
    assert.equal(result.status, 404, `body ${JSON.stringify(body)} reads as not-found for a non-owner`);
    assert.deepEqual(Object.keys(result.body), ["message"]);
  }
});

test("the take routes work with only deps.takes injected, no other Deps field", async () => {
  const w = world();
  w.addTrack("alice", "track-1");
  const deps = { takes: w.service } as unknown as Deps;
  const call = async (routeKey: string, options: { trackId?: string; takeId?: string; body?: unknown } = {}) => {
    const event: HttpEvent = {
      routeKey,
      pathParameters: { trackId: options.trackId, takeId: options.takeId },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      requestContext: { authorizer: { jwt: { claims: { sub: "alice" } } } },
    };
    const result = await handle(deps, event);
    return { status: result.statusCode, body: JSON.parse(result.body) as Record<string, unknown> };
  };

  const begun = await call("POST /tracks/{trackId}/takes", { trackId: "track-1", body: { contentType: "audio/wav", sizeBytes: 100 } });
  assert.equal(begun.status, 201);
  const take = begun.body.take as Take;
  assert.equal(take.status, "uploading");

  const listed = await call("GET /tracks/{trackId}/takes", { trackId: "track-1" });
  assert.equal(listed.status, 200);
  assert.equal((listed.body.takes as Take[]).length, 1);

  w.addObject(take.key, 100);
  const finalized = await call("POST /tracks/{trackId}/takes/{takeId}/finalize", { trackId: "track-1", takeId: take.takeId });
  assert.equal(finalized.status, 200);
  assert.equal((finalized.body.take as Take).status, "ready");

  const playback = await call("GET /tracks/{trackId}/takes/{takeId}/playback", { trackId: "track-1", takeId: take.takeId });
  assert.equal(playback.status, 200);
  assert.equal(typeof playback.body.url, "string");

  const discarded = await call("DELETE /tracks/{trackId}/takes/{takeId}", { trackId: "track-1", takeId: take.takeId });
  assert.equal(discarded.status, 200);
  assert.equal((discarded.body.take as Take).status, "discarded");
});
