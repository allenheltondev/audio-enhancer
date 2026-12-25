import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { handle, type Deps, type HttpEvent } from "../src/app.js";
import { createTakeService, MAX_TAKE_BYTES, TAKE_CONTENT_TYPES, type Take, type TakeDeps, type TakeResult } from "../src/takes.js";

const HOUR = 60 * 60 * 1000;
/** An uploaded file, as the decoder below reads it: its length in seconds, as text. Any other text is not audio. */
const audio = (seconds: number | string) => new TextEncoder().encode(String(seconds));

/** Alice has track-1 and track-2, Bob has track-b. All are at revision 3. */
function world() {
  const tracks = new Map(([["alice", "track-1"], ["alice", "track-2"], ["bob", "track-b"]] as const).map(([userId, trackId]) =>
    [`${userId}/${trackId}`, { userId, trackId, revision: 3 } as { userId: string; trackId: string; revision: number; deleted?: boolean }]));
  const takes = new Map<string, Take>();
  const objects = new Map<string, Uint8Array>();
  const referenced = new Set<string>();
  /** What was written, deleted and decoded, in order. */
  const log: string[] = [];
  /** Each runs once, where another request can get in between: during a decode, or after the takes have been listed. */
  const hooks: { decoding?: () => Promise<unknown>; listed?: () => Promise<unknown> } = {};
  const interrupt = async (hook: keyof typeof hooks) => { const run = hooks[hook]; hooks[hook] = undefined; await run?.(); };
  const clock = { now: Date.UTC(2026, 0, 1) };
  let ids = 0;
  const deps: TakeDeps = {
    store: {
      async getTrack(userId, trackId) { return structuredClone(tracks.get(`${userId}/${trackId}`)); },
      async getTake(userId, trackId, takeId) { return structuredClone(takes.get(`${userId}/${trackId}/${takeId}`)); },
      async listTakes(userId, trackId) {
        const found = structuredClone([...takes.values()].filter((take) => take.userId === userId && take.trackId === trackId));
        await interrupt("listed");
        return found;
      },
      async putTake(take) {
        log.push(`put ${take.takeId} ${take.status}`);
        takes.set(`${take.userId}/${take.trackId}/${take.takeId}`, JSON.parse(JSON.stringify(take))); // as a table keeps it: no undefined fields
      },
      async deleteTake(userId, trackId, takeId) { log.push(`delete ${takeId}`); takes.delete(`${userId}/${trackId}/${takeId}`); },
      async referencedTakeIds() { return [...referenced]; },
    },
    storage: {
      async presignUpload(key, contentType) { return { url: "https://upload.example", fields: { key, "Content-Type": contentType } }; },
      async presignDownload(key, filename, contentType) { return `https://download.example/${key}?name=${filename}&type=${contentType}`; },
      async head(key) { const object = objects.get(key); return object && { sizeBytes: object.byteLength }; },
      async read(key) { return objects.get(key); },
      async delete(key) { log.push(`delete ${key}`); objects.delete(key); },
    },
    async decode(bytes) {
      log.push("decode");
      await interrupt("decoding");
      const durationSeconds = Number(new TextDecoder().decode(bytes));
      if (Number.isNaN(durationSeconds)) throw new Error("Not audio");
      return { durationSeconds };
    },
    now: () => new Date(clock.now).toISOString(),
    newId: () => `take-${++ids}`,
  };
  const stored = (take: Take) => takes.get(`${take.userId}/${take.trackId}/${take.takeId}`);
  /** Everything there is, to compare before and after. */
  const everything = () => structuredClone({ takes: [...takes.values()], objects: [...objects.keys()] });
  return { service: createTakeService(deps), deps, tracks, takes, objects, referenced, log, hooks, clock, stored, everything };
}
type World = ReturnType<typeof world>;

const track1 = { userId: "alice", trackId: "track-1" };
const wav = { contentType: "audio/wav", sizeBytes: 5 };
const refOf = ({ userId, trackId, takeId }: Take) => ({ userId, trackId, takeId });

/** What a request that has to succeed returned. */
function done<T>(result: TakeResult<T>): { ok: true } & T {
  assert.ok(result.ok, JSON.stringify(result));
  return result;
}
/** The status and code a request was refused with. */
const refused = (result: TakeResult<unknown>) => (result.ok ? "not refused" : `${result.status} ${result.code}`);

const begun = async (w: World, ref = track1) => done(await w.service.beginUpload({ ...ref, ...wav })).take;
/** A take whose file has been uploaded. */
async function uploaded(w: World, seconds: number | string = 2.5, ref = track1) {
  const take = await begun(w, ref);
  w.objects.set(take.key, audio(seconds));
  return take;
}
const ready = async (w: World, seconds = 2.5, ref = track1) => done(await w.service.finalize(refOf(await uploaded(w, seconds, ref)))).take;

test("takes: begin, upload, finalize, play and discard", async () => {
  const w = world();
  const { take, upload } = done(await w.service.beginUpload({ ...track1, ...wav, expectedRevision: 3 }));
  assert.deepEqual(take, {
    takeId: "take-1", trackId: "track-1", userId: "alice", status: "uploading", contentType: "audio/wav", sizeBytes: 5,
    createdAt: "2026-01-01T00:00:00.000Z", expiresAt: "2026-01-01T01:00:00.000Z", key: "takes/alice/track-1/take-1.wav",
  });
  assert.deepEqual(upload, { url: "https://upload.example", fields: { key: take.key, "Content-Type": "audio/wav" } });
  assert.deepEqual(w.stored(take), take);

  w.objects.set(take.key, audio("12.5"));
  const finished = done(await w.service.finalize({ ...refOf(take), expectedRevision: 3 })).take;
  assert.deepEqual(finished, { ...take, status: "ready", sizeBytes: 4, durationSeconds: 12.5 }, "with the size and length the file really has");
  assert.deepEqual(w.stored(take), finished);
  assert.deepEqual(done(await w.service.list(track1)).takes, [finished]);

  const played = done(await w.service.playback(refOf(take)));
  assert.deepEqual(played.take, finished);
  assert.equal(played.url, "https://download.example/takes/alice/track-1/take-1.wav?name=take-take-1.wav&type=audio/wav");

  const discarded = done(await w.service.discard(refOf(take))).take;
  assert.deepEqual(discarded, { ...finished, status: "discarded" });
  assert.deepEqual(w.stored(take), discarded);
  assert.equal(w.objects.size, 0);
  assert.deepEqual(done(await w.service.list(track1)).takes, []);
  assert.equal(refused(await w.service.playback(refOf(take))), "404 not-found");
  assert.equal(refused(await w.service.finalize(refOf(take))), "404 not-found");
});

test("takes: someone else's, deleted and missing tracks and takes all get the same answer, and nothing changes", async () => {
  const w = world();
  const take = await ready(w);
  w.tracks.set("alice/gone", { userId: "alice", trackId: "gone", revision: 3, deleted: true });
  w.takes.set("alice/gone/old", { ...take, trackId: "gone", takeId: "old", status: "uploading" });
  w.clock.now += 2 * HOUR;
  const before = w.everything();
  const answer = { ok: false, status: 404, code: "not-found", message: "Track or take not found." };

  const absent: [string, { userId: string; trackId: string; takeId: string }][] = [
    ["someone else's track", { userId: "bob", trackId: "track-1", takeId: take.takeId }],
    ["a deleted track", { userId: "alice", trackId: "gone", takeId: "old" }],
    ["a missing track", { userId: "alice", trackId: "nope", takeId: take.takeId }],
    ["someone else's take, asked for on an own track", { userId: "bob", trackId: "track-b", takeId: take.takeId }],
    ["a take of another own track", { userId: "alice", trackId: "track-2", takeId: take.takeId }],
    ["a missing take", { userId: "alice", trackId: "track-1", takeId: "nope" }],
  ];
  for (const [what, ref] of absent) {
    assert.deepEqual(await w.service.finalize({ ...ref, expectedRevision: 1 }), answer, `finalize: ${what}`);
    assert.deepEqual(await w.service.playback(ref), answer, `playback: ${what}`);
    assert.deepEqual(await w.service.discard(ref), answer, `discard: ${what}`);
  }
  for (const [what, ref] of absent.slice(0, 3)) {
    // Everything is wrong with this one, but only the owner would hear about it.
    assert.deepEqual(await w.service.beginUpload({ ...ref, contentType: "text/plain", sizeBytes: -1, expectedRevision: 1 }), answer, `begin: ${what}`);
    assert.deepEqual(await w.service.list(ref), answer, `list: ${what}`);
    assert.deepEqual(await w.service.cleanupAbandoned(ref), answer, `clean up: ${what}`);
  }
  assert.deepEqual(done(await w.service.handleTrackDeleted({ userId: "bob", trackId: "track-1" })).deletedTakeIds, []);
  assert.deepEqual(w.everything(), before);
});

test("takes: a store that answers for the wrong user does not cross users", async () => {
  const w = world();
  const take = await ready(w);
  w.deps.store.getTrack = async () => w.tracks.get("alice/track-1");
  assert.equal(refused(await w.service.list({ userId: "bob", trackId: "track-1" })), "404 not-found");
  w.deps.store.getTrack = async (userId, trackId) => ({ userId, trackId, revision: 3 });
  w.deps.store.getTake = async () => w.stored(take);
  w.deps.store.listTakes = async () => [...w.takes.values()];
  assert.equal(refused(await w.service.playback({ userId: "bob", trackId: "track-1", takeId: take.takeId })), "404 not-found");
  assert.deepEqual(done(await w.service.list({ userId: "bob", trackId: "track-1" })).takes, []);
  assert.deepEqual(done(await w.service.handleTrackDeleted({ userId: "bob", trackId: "track-1" })).deletedTakeIds, []);
  assert.equal(w.stored(take)?.status, "ready");
});

test("takes: a request made for another revision of the track is refused, changes nothing and can be repeated", async () => {
  const w = world();
  for (const expectedRevision of [2, 4, 0]) {
    assert.equal(refused(await w.service.beginUpload({ ...track1, ...wav, expectedRevision })), "409 stale-revision", String(expectedRevision));
  }
  assert.equal(w.takes.size, 0);

  const take = await uploaded(w);
  w.tracks.get("alice/track-1")!.revision = 4;
  assert.equal(refused(await w.service.finalize({ ...refOf(take), expectedRevision: 3 })), "409 stale-revision");
  assert.deepEqual(w.stored(take), take);
  assert.ok(!w.log.includes("decode"));
  assert.equal(done(await w.service.finalize({ ...refOf(take), expectedRevision: 4 })).take.status, "ready");
});

test("takes: only audio of the listed types, of 1 byte to 100 MB, can be begun", async () => {
  const w = world();
  assert.equal(MAX_TAKE_BYTES, 104_857_600);
  for (const type of ["audio/wav", "audio/mpeg", "audio/mp4", "audio/x-m4a", "audio/webm"]) assert.ok(TAKE_CONTENT_TYPES.includes(type), type);
  for (const contentType of TAKE_CONTENT_TYPES) {
    const take: Take = done(await w.service.beginUpload({ ...track1, contentType, sizeBytes: MAX_TAKE_BYTES })).take;
    assert.deepEqual([take.contentType, take.sizeBytes], [contentType, MAX_TAKE_BYTES]);
    assert.match(take.key, new RegExp(`^takes/alice/track-1/${take.takeId}\\.[a-z0-9]+$`));
  }
  const before = w.everything();
  for (const contentType of ["", "text/html", "video/mp4", "constructor", undefined as unknown as string]) {
    assert.equal(refused(await w.service.beginUpload({ ...track1, ...wav, contentType })), "415 unsupported-type", String(contentType));
  }
  assert.equal(refused(await w.service.beginUpload({ ...track1, ...wav, sizeBytes: MAX_TAKE_BYTES + 1 })), "413 too-large");
  for (const sizeBytes of [0, -1, 1.5, NaN, "5" as unknown as number, undefined as unknown as number]) {
    assert.equal(refused(await w.service.beginUpload({ ...track1, ...wav, sizeBytes })), "400 invalid-size", String(sizeBytes));
  }
  assert.deepEqual(w.everything(), before);
});

test("takes: when the upload form cannot be made, no take is left behind", async () => {
  const w = world();
  w.deps.storage.presignUpload = async () => { throw new Error("S3 is down"); };
  await assert.rejects(w.service.beginUpload({ ...track1, ...wav }), /S3 is down/);
  assert.equal(w.takes.size, 0);
});

test("takes: the uploaded file is measured before it is read, whatever size was declared", async () => {
  const w = world();
  const take = await uploaded(w);
  const { head, read } = w.deps.storage;
  w.deps.storage.read = async () => assert.fail("a file of the wrong size must not be read");
  for (const [sizeBytes, answer] of [[MAX_TAKE_BYTES + 1, "413 too-large"], [0, "400 invalid-size"]] as const) {
    w.deps.storage.head = async () => ({ sizeBytes });
    assert.equal(refused(await w.service.finalize(refOf(take))), answer);
    assert.equal(w.stored(take)!.status, "failed");
  }
  Object.assign(w.deps.storage, { head, read });
  assert.equal(done(await w.service.finalize(refOf(take))).take.status, "ready", "a file of a size that fits still finishes it");
});

test("takes: finalizing before the file has arrived changes nothing and can be repeated", async () => {
  const w = world();
  const take = await begun(w);
  assert.equal(refused(await w.service.finalize(refOf(take))), "409 upload-incomplete");
  assert.deepEqual(w.stored(take), take);

  w.objects.set(take.key, audio(2.5));
  const { read } = w.deps.storage;
  w.deps.storage.read = async () => undefined; // gone between being measured and being read
  assert.equal(refused(await w.service.finalize(refOf(take))), "409 upload-incomplete");
  assert.deepEqual(w.stored(take), take);
  w.deps.storage.read = read;
  assert.equal(done(await w.service.finalize(refOf(take))).take.durationSeconds, 2.5);
});

test("takes: a file that is not playable audio fails the take until a better one is uploaded", async () => {
  const w = world();
  const take = await uploaded(w, "<html>");
  for (const bad of ["<html>", 0, -3, "Infinity"]) {
    w.objects.set(take.key, audio(bad));
    assert.equal(refused(await w.service.finalize(refOf(take))), "422 invalid-media", String(bad));
    assert.deepEqual(w.stored(take), { ...take, status: "failed" });
  }
  assert.equal(refused(await w.service.playback(refOf(take))), "409 not-ready");
  assert.deepEqual(done(await w.service.list(track1)).takes, []);

  w.objects.set(take.key, audio(4));
  assert.deepEqual(done(await w.service.finalize(refOf(take))).take, { ...take, status: "ready", sizeBytes: 1, durationSeconds: 4 });
});

test("takes: finalizing a ready take again returns the same take and does nothing", async () => {
  const w = world();
  const take = await uploaded(w);
  const first = done(await w.service.finalize({ ...refOf(take), expectedRevision: 3 })).take;
  w.log.length = 0;
  w.objects.set(take.key, audio(9));
  w.clock.now += 2 * HOUR;
  assert.deepEqual(done(await w.service.finalize({ ...refOf(take), expectedRevision: 3 })).take, first);
  // The answer to the first request was lost and the track was edited since: the repeat is still the same request.
  w.tracks.get("alice/track-1")!.revision = 4;
  assert.deepEqual(done(await w.service.finalize({ ...refOf(take), expectedRevision: 3 })).take, first);
  assert.deepEqual(w.log, []);
  assert.deepEqual(w.stored(take), first);
});

test("takes: a take finished by one request while another is decoding it is left as it is", async () => {
  const w = world();
  const take = await uploaded(w);
  let first: Take | undefined;
  w.hooks.decoding = async () => { first = done(await w.service.finalize(refOf(take))).take; };
  assert.deepEqual(done(await w.service.finalize(refOf(take))).take, first);
  assert.deepEqual(w.log.filter((entry) => entry.startsWith("put")), ["put take-1 uploading", "put take-1 ready"], "it is finished once");

  // One request reads a file that is no good. It is replaced, and finalized, before that request is done with it.
  const other = await uploaded(w, "noise");
  w.hooks.decoding = async () => {
    w.objects.set(other.key, audio(7));
    done(await w.service.finalize(refOf(other)));
  };
  assert.equal(done(await w.service.finalize(refOf(other))).take.durationSeconds, 7);
  assert.equal(w.stored(other)!.status, "ready", "the late verdict on the old file does not fail it");
});

test("takes: what happens to a take or its track while it is decoded is not written over", async () => {
  const overtaken: [string, string, (w: World, take: Take) => Promise<unknown>][] = [
    ["the take is discarded", "404 not-found", (w, take) => w.service.discard(refOf(take))],
    ["the take is cleaned up", "404 not-found", (w, take) => w.service.cleanupAbandoned({ ...track1, now: take.expiresAt })],
    ["the track is deleted", "404 not-found", async (w) => { w.tracks.delete("alice/track-1"); await w.service.handleTrackDeleted(track1); }],
    ["the track is changed", "409 stale-revision", async (w) => { w.tracks.get("alice/track-1")!.revision = 4; }],
  ];
  for (const file of [2.5, "noise"]) {
    for (const [what, answer, meanwhile] of overtaken) {
      const w = world();
      const take = await uploaded(w, file);
      let after: ReturnType<World["everything"]> | undefined;
      w.hooks.decoding = async () => { await meanwhile(w, take); after = w.everything(); };
      assert.equal(refused(await w.service.finalize({ ...refOf(take), expectedRevision: 3 })), answer, `${what} (${file})`);
      assert.deepEqual(w.everything(), after, `${what} (${file})`);
    }
  }
});

test("takes: only a ready take can be played", async () => {
  const w = world();
  const take = await uploaded(w);
  assert.equal(refused(await w.service.playback(refOf(take))), "409 not-ready");
  done(await w.service.finalize(refOf(take)));
  assert.equal(done(await w.service.playback(refOf(take))).take.status, "ready");
});

test("takes: the list has the takes that are uploading or ready, oldest first", async () => {
  const w = world();
  const at = (minutes: number) => { w.clock.now = Date.UTC(2026, 0, 1, 0, minutes); };
  at(30); const third = await ready(w);
  at(10); const first = await begun(w);
  at(20); const second = await ready(w);
  at(20); const tied = await begun(w);
  at(15); await w.service.discard(refOf(await ready(w)));
  at(16); await w.service.finalize(refOf(await uploaded(w, "noise")));
  at(17); await begun(w, { userId: "alice", trackId: "track-2" });
  assert.deepEqual(done(await w.service.list(track1)).takes, [first, second, tied, third]);
});

test("takes: one that an edit uses cannot be discarded", async () => {
  const w = world();
  const take = await ready(w);
  w.referenced.add(take.takeId);
  const before = w.everything();
  assert.equal(refused(await w.service.discard(refOf(take))), "409 referenced");
  assert.deepEqual(w.everything(), before);
  w.referenced.clear();
  assert.equal(done(await w.service.discard(refOf(take))).take.status, "discarded");
});

test("takes: discarding again gives the same answer, and finishes what an earlier attempt could not", async () => {
  const w = world();
  const take = await ready(w);
  const first = done(await w.service.discard(refOf(take))).take;
  w.log.length = 0;
  assert.deepEqual(done(await w.service.discard(refOf(take))).take, first);
  assert.deepEqual(w.log, []);

  const other = await ready(w);
  const remove = w.deps.storage.delete;
  w.deps.storage.delete = async () => { throw new Error("S3 is down"); };
  await assert.rejects(w.service.discard(refOf(other)), /S3 is down/);
  assert.equal(refused(await w.service.playback(refOf(other))), "404 not-found", "it is not offered any more, though its audio is still there");
  w.deps.storage.delete = remove;
  assert.equal(done(await w.service.discard(refOf(other))).take.status, "discarded");
  assert.equal(w.objects.size, 0);
});

test("takes: cleaning up removes takes that were never finished in time, and no others", async () => {
  const w = world();
  const finished = await ready(w);
  const used = await uploaded(w);
  w.referenced.add(used.takeId);
  const discarded = await begun(w);
  await w.service.discard(refOf(discarded));
  const elsewhere = await uploaded(w, 1, { userId: "alice", trackId: "track-2" });
  const waiting = await begun(w);
  const landed = await uploaded(w);
  const failed = await uploaded(w, "noise");
  await w.service.finalize(refOf(failed));
  w.clock.now += 1000;
  const later = await uploaded(w);

  const expires = Date.parse(landed.expiresAt);
  assert.ok(expires - Date.parse(landed.createdAt) >= HOUR);
  const before = w.everything();
  assert.deepEqual(done(await w.service.cleanupAbandoned({ ...track1, now: new Date(expires - 1).toISOString() })).deletedTakeIds, []);
  assert.deepEqual(done(await w.service.cleanupAbandoned(track1)).deletedTakeIds, [], "the time is now unless it is given");
  assert.deepEqual(w.everything(), before);

  // Exactly when they expire, but written in another time zone: as text it would come before what is stored.
  const now = "2025-12-31T20:00:00-05:00";
  assert.equal(Date.parse(now), expires);
  assert.deepEqual(done(await w.service.cleanupAbandoned({ ...track1, now })).deletedTakeIds, [waiting, landed, failed].map((take) => take.takeId));
  assert.deepEqual([...w.takes.values()].map((take) => take.takeId), [finished, used, discarded, elsewhere, later].map((take) => take.takeId));
  assert.deepEqual([...w.objects.keys()], [finished, used, elsewhere, later].map((take) => take.key));

  w.clock.now = Date.parse(later.expiresAt);
  assert.deepEqual(done(await w.service.cleanupAbandoned(track1)).deletedTakeIds, [later.takeId]);
});

test("takes: a take finalized just as it is cleaned up is kept", async () => {
  const w = world();
  const take = await uploaded(w);
  w.hooks.listed = () => w.service.finalize(refOf(take));
  assert.deepEqual(done(await w.service.cleanupAbandoned({ ...track1, now: take.expiresAt })).deletedTakeIds, []);
  assert.equal(w.stored(take)!.status, "ready");
  assert.ok(w.objects.has(take.key));
});

for (const [what, removeTrack] of [
  ["marked as deleted", (w: World) => { w.tracks.get("alice/track-1")!.deleted = true; }],
  ["gone", (w: World) => { w.tracks.delete("alice/track-1"); }],
] as const) {
  test(`takes: a track that is ${what} takes all of its takes with it, used or not, and no others`, async () => {
    const w = world();
    const takes = [await ready(w), await uploaded(w), await begun(w)];
    w.referenced.add(takes[0]!.takeId);
    await w.service.discard(refOf(takes[2]!));
    const kept = [await ready(w, 1, { userId: "alice", trackId: "track-2" }), await ready(w, 1, { userId: "bob", trackId: "track-b" })];
    removeTrack(w);
    for (const take of takes) assert.equal(refused(await w.service.playback(refOf(take))), "404 not-found");

    // One file cannot be deleted. Its record stays, so that asking again finds it.
    const remove = w.deps.storage.delete;
    w.deps.storage.delete = async (key) => { if (key === takes[1]!.key) throw new Error("S3 is down"); return remove(key); };
    await assert.rejects(w.service.handleTrackDeleted(track1), /S3 is down/);
    assert.ok(w.stored(takes[1]!));

    w.deps.storage.delete = remove;
    assert.ok(done(await w.service.handleTrackDeleted(track1)).deletedTakeIds.includes(takes[1]!.takeId));
    assert.deepEqual(w.everything(), { takes: kept, objects: kept.map((take) => take.key) });
    assert.deepEqual(done(await w.service.handleTrackDeleted(track1)).deletedTakeIds, []);
  });
}

// ---------------------------------------------------------------------------------------------
// The routes

const beginRoute = "POST /tracks/{trackId}/takes";
const finalizeRoute = "POST /tracks/{trackId}/takes/{takeId}/finalize";
const listRoute = "GET /tracks/{trackId}/takes";
const playbackRoute = "GET /tracks/{trackId}/takes/{takeId}/playback";
const discardRoute = "DELETE /tracks/{trackId}/takes/{takeId}";
const routes = [beginRoute, finalizeRoute, listRoute, playbackRoute, discardRoute];

/** Calls the API with nothing but a take service set up. A body given as text is sent as it is. */
async function send(takes: Deps["takes"], user: string | undefined, routeKey: string, options: { trackId?: string; takeId?: string; body?: unknown; base64?: boolean } = {}) {
  const text = options.body === undefined || typeof options.body === "string" ? options.body : JSON.stringify(options.body);
  const event: HttpEvent = {
    routeKey, pathParameters: { trackId: options.trackId ?? "track-1", takeId: options.takeId },
    ...(text === undefined ? {} : options.base64 ? { body: Buffer.from(text).toString("base64"), isBase64Encoded: true } : { body: text }),
    requestContext: user === undefined ? {} : { authorizer: { jwt: { claims: { sub: user } } } },
  };
  const result = await handle({ takes } as Deps, event);
  assert.equal(result.headers["content-type"], "application/json");
  return { status: result.statusCode, body: JSON.parse(result.body) };
}

test("takes API: every route needs a signed-in user first, then a take service", async () => {
  const w = world();
  const take = await ready(w);
  const before = w.everything();
  for (const route of routes) {
    for (const service of [w.service, undefined]) {
      for (const user of [undefined, ""]) {
        const { status, body } = await send(service, user, route, { takeId: take.takeId, body: wav });
        assert.deepEqual([status, Object.keys(body)], [401, ["message"]], route);
      }
    }
    for (const body of [wav, "{", undefined]) {
      const unwired = await send(undefined, "alice", route, { takeId: take.takeId, body });
      assert.deepEqual([unwired.status, Object.keys(unwired.body)], [501, ["message"]], route);
    }
  }
  assert.deepEqual(w.everything(), before);
});

test("takes API: from upload to discard", async () => {
  const w = world();
  const created = await send(w.service, "alice", beginRoute, { body: { ...wav, expectedRevision: 3 } });
  const { take } = created.body;
  assert.deepEqual(created, { status: 201, body: { take: w.stored(take), upload: { url: "https://upload.example", fields: { key: take.key, "Content-Type": "audio/wav" } } } });
  assert.equal(take.status, "uploading");
  assert.deepEqual(await send(w.service, "alice", listRoute), { status: 200, body: { takes: [take] } });

  const early = await send(w.service, "alice", finalizeRoute, { takeId: take.takeId });
  assert.deepEqual(early, { status: 409, body: { message: "The upload has not finished." } });
  w.objects.set(take.key, audio(2.5));
  const finished = await send(w.service, "alice", finalizeRoute, { takeId: take.takeId });
  assert.deepEqual(finished, { status: 200, body: { take: { ...take, status: "ready", sizeBytes: 3, durationSeconds: 2.5 } } });
  assert.deepEqual(await send(w.service, "alice", finalizeRoute, { takeId: take.takeId }), finished, "again");

  const played = await send(w.service, "alice", playbackRoute, { takeId: take.takeId });
  assert.deepEqual(played, { status: 200, body: { take: finished.body.take, url: done(await w.service.playback(refOf(take))).url } });
  const discarded = await send(w.service, "alice", discardRoute, { takeId: take.takeId });
  assert.deepEqual(discarded, { status: 200, body: { take: { ...finished.body.take, status: "discarded" } } });
  assert.deepEqual(await send(w.service, "alice", listRoute), { status: 200, body: { takes: [] } });
});

test("takes API: a refusal has the service's status and only a message, which never names someone else's take", async () => {
  const w = world();
  const secret = "take-1";
  await uploaded(w, "noise");
  const used = await ready(w);
  w.referenced.add(used.takeId);
  const refusals: [number, string, string, Parameters<typeof send>[3]][] = [
    [409, "alice", beginRoute, { body: { ...wav, expectedRevision: 2 } }],
    [415, "alice", beginRoute, { body: { ...wav, contentType: "text/plain" } }],
    [413, "alice", beginRoute, { body: { ...wav, sizeBytes: MAX_TAKE_BYTES + 1 } }],
    [400, "alice", beginRoute, { body: { ...wav, sizeBytes: 0 } }],
    [409, "alice", finalizeRoute, { takeId: secret, body: { expectedRevision: 2 } }],
    [422, "alice", finalizeRoute, { takeId: secret }],
    [409, "alice", playbackRoute, { takeId: secret }],
    [409, "alice", discardRoute, { takeId: used.takeId }],
    ...routes.map((route): [number, string, string, Parameters<typeof send>[3]] => [404, "bob", route, { takeId: secret, body: wav }]),
    ...[finalizeRoute, playbackRoute, discardRoute].map((route): [number, string, string, Parameters<typeof send>[3]] =>
      [404, "bob", route, { trackId: "track-b", takeId: secret }]),
  ];
  for (const [status, user, route, options] of refusals) {
    const answer = await send(w.service, user, route, options);
    assert.deepEqual([answer.status, Object.keys(answer.body)], [status, ["message"]], `${user}: ${route}`);
    assert.ok(typeof answer.body.message === "string" && answer.body.message.length > 0);
    assert.ok(!answer.body.message.includes(secret));
  }
});

test("takes API: the user comes from the token and the ids from the path, never from the body", async () => {
  const w = world();
  const others = { userId: "bob", trackId: "track-b", takeId: "take-9", status: "ready", key: "raw/bob/secret.wav" };
  const { take } = (await send(w.service, "alice", beginRoute, { body: { ...wav, ...others } })).body;
  assert.deepEqual([take.userId, take.trackId, take.takeId, take.status, take.key], ["alice", "track-1", "take-1", "uploading", "takes/alice/track-1/take-1.wav"]);
  w.objects.set(take.key, audio(2));
  assert.equal((await send(w.service, "alice", finalizeRoute, { takeId: take.takeId, body: others })).body.take.userId, "alice");
  assert.equal((await send(w.service, "bob", finalizeRoute, { takeId: take.takeId, body: { userId: "alice" } })).status, 404);
});

test("takes API: finalize can go without a body, but one it cannot read is refused and not ignored", async () => {
  const w = world();
  for (const options of [{}, { body: "" }, { body: "{}" }, { body: { expectedRevision: 3 } }, { body: { expectedRevision: 3 }, base64: true }]) {
    const { takeId } = await uploaded(w);
    assert.equal((await send(w.service, "alice", finalizeRoute, { ...options, takeId })).status, 200, JSON.stringify(options));
  }
  const take = await uploaded(w);
  assert.equal((await send(w.service, "alice", finalizeRoute, { takeId: take.takeId, body: { expectedRevision: 2 }, base64: true })).status, 409);
  for (const body of ["{expectedRevision: 2}", "[2]", "null", { expectedRevision: "3" }, { expectedRevision: null }]) {
    assert.equal((await send(w.service, "alice", finalizeRoute, { takeId: take.takeId, body })).status, 400, JSON.stringify(body));
  }
  assert.deepEqual(w.stored(take), take);
});

test("takes API: what is wrong with a body is only told to the owner of the track", async () => {
  const w = world();
  const take = await uploaded(w);
  const before = w.everything();
  const wrong: [string, unknown][] = [
    ...[undefined, "", "{", "[]", {}, { sizeBytes: 5 }, { contentType: "audio/wav" }, { ...wav, contentType: 5 }, { ...wav, sizeBytes: "5" }, { ...wav, expectedRevision: "3" }]
      .map((body): [string, unknown] => [beginRoute, body]),
    [finalizeRoute, "{"], [finalizeRoute, { expectedRevision: "3" }],
  ];
  for (const [route, body] of wrong) {
    const own = await send(w.service, "alice", route, { takeId: take.takeId, body });
    assert.deepEqual([own.status, Object.keys(own.body)], [400, ["message"]], `${route} ${JSON.stringify(body)}`);
    const someoneElses = await send(w.service, "bob", route, { takeId: take.takeId, body });
    assert.deepEqual(someoneElses, await send(w.service, "bob", route, { trackId: "nope", takeId: "nope", body }), "no different from a track that does not exist");
    assert.equal(someoneElses.status, 404);
  }
  assert.deepEqual(w.everything(), before);
});

test("takes API: the stack has an HTTP event for each route", () => {
  const template = readFileSync(new URL("../../template.yaml", import.meta.url), "utf8");
  const events = [...template.matchAll(/Type: HttpApi, Properties: \{ ApiId: !Ref Api, Method: (\w+), Path: '?([^' ]+)'? \}/g)].map(([, method, path]) => `${method} ${path}`);
  for (const route of routes) assert.equal(events.filter((event) => event === route).length, 1, route);
});
