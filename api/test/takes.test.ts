import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { handle, type Deps, type HttpEvent } from "../src/app.js";
import { MAX_TAKE_BYTES, TAKE_CONTENT_TYPES, createTakeService, type Take, type TakeDeps, type TakeResult } from "../src/takes.js";

const START = "2026-01-01T00:00:00.000Z";
const later = (iso: string, ms: number) => new Date(Date.parse(iso) + ms).toISOString();

/**
 * Alice has track-1 and track-2, Bob has track-b. Files are text here: the decoder reads "audio 2.5" as 2.5 seconds of
 * audio, and nothing else. The store hands out copies, as a database does.
 */
function world() {
  const tracks = new Map<string, { trackId: string; userId: string; revision: number; deleted?: boolean }>();
  for (const [userId, trackId] of [["alice", "track-1"], ["alice", "track-2"], ["bob", "track-b"]] as const) {
    tracks.set(`${userId}/${trackId}`, { userId, trackId, revision: 7 });
  }
  const records = new Map<string, Take>();
  const objects = new Map<string, { bytes: Uint8Array; sizeBytes: number }>();
  const referenced = new Set<string>();
  const reads: string[] = [];
  const clock = { now: START };
  let ids = 0;
  const deps: TakeDeps = {
    store: {
      async getTrack(userId, trackId) { return structuredClone(tracks.get(`${userId}/${trackId}`)); },
      async getTake(userId, trackId, takeId) { return structuredClone(records.get(`${userId}/${trackId}/${takeId}`)); },
      async listTakes(userId, trackId) {
        return [...records.values()].filter((take) => take.userId === userId && take.trackId === trackId).map((take) => structuredClone(take));
      },
      async putTake(take) { records.set(`${take.userId}/${take.trackId}/${take.takeId}`, structuredClone(take)); },
      async deleteTake(userId, trackId, takeId) { records.delete(`${userId}/${trackId}/${takeId}`); },
      async referencedTakeIds() { return [...referenced]; },
    },
    storage: {
      async presignUpload(key, contentType) { return { url: "https://upload.example", fields: { key, "Content-Type": contentType } }; },
      async presignDownload(key, filename, contentType) { return `https://download.example/${key}?name=${filename}&type=${contentType}`; },
      async head(key) { const object = objects.get(key); return object && { sizeBytes: object.sizeBytes }; },
      async read(key) { reads.push(key); return objects.get(key)?.bytes; },
      async delete(key) { objects.delete(key); },
    },
    async decode(bytes) {
      const seconds = /^audio (.+)$/.exec(new TextDecoder().decode(bytes))?.[1];
      if (seconds === undefined) throw new Error("no audio stream");
      return { durationSeconds: Number(seconds) };
    },
    now: () => clock.now,
    newId: () => `take-${++ids}`,
  };
  const takes = createTakeService(deps);

  /** Puts a file where the take's upload goes. `sizeBytes` overrides its size, so a huge one need not exist. */
  const land = (take: Take, content: string, sizeBytes = content.length) => {
    objects.set(take.key, { bytes: new TextEncoder().encode(content), sizeBytes });
  };
  const begin = async (userId = "alice", trackId = "track-1") =>
    ok(await takes.beginUpload({ userId, trackId, contentType: "audio/wav", sizeBytes: 9 })).take;
  const ready = async (userId = "alice", trackId = "track-1") => {
    const take = await begin(userId, trackId);
    land(take, "audio 2.5");
    return ok(await takes.finalize(ref(take))).take;
  };
  const failed = async () => {
    const take = await begin();
    land(take, "audio 0");
    refused(await takes.finalize(ref(take)), 422, "invalid-media");
    return stored(take)!;
  };
  const stored = ({ userId, trackId, takeId }: TakeRef) => records.get(`${userId}/${trackId}/${takeId}`);
  /** The takes and files there are, to compare before and after something that must change nothing. */
  const state = () => structuredClone({ records: [...records.values()], files: [...objects.keys()] });
  return { takes, deps, tracks, records, objects, referenced, reads, clock, land, begin, ready, failed, stored, state };
}
type TakeRef = Pick<Take, "userId" | "trackId" | "takeId">;
const ref = ({ userId, trackId, takeId }: TakeRef): TakeRef => ({ userId, trackId, takeId });

function ok<T>(result: TakeResult<T>) {
  assert.ok(result.ok, `refused: ${JSON.stringify(result)}`);
  return result;
}
function refused(result: TakeResult<unknown>, status: number, code: string) {
  assert.ok(!result.ok, `not refused: ${JSON.stringify(result)}`);
  assert.deepEqual([result.status, result.code], [status, code]);
  assert.deepEqual(Object.keys(result).sort(), ["code", "message", "ok", "status"], "a refusal carries nothing else");
  return result;
}

test("takes: beginning one records it and hands out the form to upload its audio with", async () => {
  const w = world();
  const { take, upload } = ok(await w.takes.beginUpload({ userId: "alice", trackId: "track-1", contentType: "audio/webm", sizeBytes: 1234, expectedRevision: 7 }));
  const { expiresAt, key, ...rest } = take;
  assert.deepEqual(rest, { takeId: "take-1", trackId: "track-1", userId: "alice", status: "uploading", contentType: "audio/webm", sizeBytes: 1234, createdAt: START });
  assert.equal(key, "takes/alice/track-1/take-1");
  assert.ok(Date.parse(expiresAt) - Date.parse(START) >= 60 * 60 * 1000, "there is at least an hour to finish it");
  assert.equal(new Date(expiresAt).toISOString(), expiresAt);
  assert.deepEqual(upload, await w.deps.storage.presignUpload(key, "audio/webm"));
  assert.deepEqual(w.stored(take), take);
});

test("takes: a take of the wrong type or size, or for a track that has changed, is not begun", async () => {
  const w = world();
  const request = { userId: "alice", trackId: "track-1", contentType: "audio/wav" as unknown, sizeBytes: 10 as unknown };
  for (const contentType of ["text/plain", "audio/WAV", "", undefined, null, 5, ["audio/wav"], "constructor"]) {
    refused(await w.takes.beginUpload({ ...request, contentType }), 415, "unsupported-type");
  }
  for (const sizeBytes of [MAX_TAKE_BYTES + 1, Infinity]) refused(await w.takes.beginUpload({ ...request, sizeBytes }), 413, "too-large");
  for (const sizeBytes of [0, -1, 1.5, NaN, -Infinity, "10", undefined, null]) refused(await w.takes.beginUpload({ ...request, sizeBytes }), 400, "invalid-size");
  // A revision that is not a number is not the track's either: it must never read as "no check wanted".
  for (const expectedRevision of [6, 8, 0, "7", null, NaN]) refused(await w.takes.beginUpload({ ...request, expectedRevision }), 409, "stale-revision");
  assert.deepEqual(w.state(), { records: [], files: [] });

  for (const contentType of ["audio/wav", "audio/mpeg", "audio/mp4", "audio/x-m4a", "audio/webm"]) {
    assert.ok(TAKE_CONTENT_TYPES.includes(contentType));
    ok(await w.takes.beginUpload({ ...request, contentType, sizeBytes: MAX_TAKE_BYTES }));
  }
});

test("takes: finalizing waits for the upload, then measures it and makes the take ready", async () => {
  const w = world();
  const take = await w.begin();
  refused(await w.takes.finalize(ref(take)), 409, "upload-incomplete");
  assert.deepEqual(w.stored(take), take, "it goes on waiting");

  w.land(take, "audio 12.25");
  const done = ok(await w.takes.finalize({ ...ref(take), expectedRevision: 7 })).take;
  assert.deepEqual(done, { ...take, status: "ready", sizeBytes: 11, durationSeconds: 12.25 }, "with the size it has, not the one declared");
  assert.deepEqual(w.stored(take), done);
});

test("takes: a file that vanishes between being found and being read is an unfinished upload, not bad audio", async () => {
  const w = world();
  const take = await w.begin();
  w.land(take, "audio 2.5");
  w.deps.storage.read = async () => undefined;
  refused(await w.takes.finalize(ref(take)), 409, "upload-incomplete");
  assert.equal(w.stored(take)!.status, "uploading");
});

test("takes: finalizing again returns the take unchanged and does not look at the audio, even when the track has moved on", async () => {
  const w = world();
  const take = await w.begin();
  w.land(take, "audio 2.5");
  const request = { ...ref(take), expectedRevision: 7 };
  const first = ok(await w.takes.finalize(request));
  assert.equal(w.reads.length, 1);

  // The answer got lost and the client asks again. Meanwhile the clock, the track and even the file have changed.
  w.clock.now = later(START, 5000);
  w.tracks.get("alice/track-1")!.revision = 8;
  w.land(take, "not audio");
  assert.deepEqual(await w.takes.finalize(request), first);
  assert.deepEqual(w.stored(take), first.take);
  assert.equal(w.reads.length, 1);
});

test("takes: two finalizations at once both succeed with the same take", async () => {
  const w = world();
  const take = await w.begin();
  w.land(take, "audio 2.5");
  const [one, two] = await Promise.all([w.takes.finalize(ref(take)), w.takes.finalize(ref(take))]);
  assert.equal(ok(one).take.status, "ready");
  assert.deepEqual(one, two);
});

test("takes: what cannot be decoded, or has no length, fails the take until good audio is there", async (t) => {
  t.mock.method(console, "error", () => {}); // the decoder's reason is logged
  const w = world();
  const take = await w.begin();
  for (const content of ["a cat picture", "audio 0", "audio -3", "audio NaN", "audio Infinity"]) {
    w.land(take, content);
    refused(await w.takes.finalize(ref(take)), 422, "invalid-media");
    assert.deepEqual(w.stored(take), { ...take, status: "failed" }, content);
  }
  w.objects.delete(take.key);
  refused(await w.takes.finalize(ref(take)), 409, "upload-incomplete");

  w.land(take, "audio 4");
  assert.deepEqual(ok(await w.takes.finalize(ref(take))).take, { ...take, status: "ready", sizeBytes: 7, durationSeconds: 4 });
});

test("takes: the size of what was really uploaded counts, and is checked before the file is read", async () => {
  const w = world();
  const take = await w.begin();
  w.land(take, "audio 2.5", MAX_TAKE_BYTES + 1);
  refused(await w.takes.finalize(ref(take)), 413, "too-large");
  w.land(take, "");
  refused(await w.takes.finalize(ref(take)), 400, "invalid-size");
  assert.deepEqual(w.reads, []);
  assert.equal(w.stored(take)!.status, "failed");

  w.land(take, "audio 2.5", MAX_TAKE_BYTES);
  assert.equal(ok(await w.takes.finalize(ref(take))).take.sizeBytes, MAX_TAKE_BYTES);
});

test("takes: a take recorded for an older revision of the track is not finalized, and can be once the client has caught up", async () => {
  const w = world();
  const take = await w.begin();
  w.land(take, "audio 2.5");
  w.tracks.get("alice/track-1")!.revision = 8;
  refused(await w.takes.finalize({ ...ref(take), expectedRevision: 7 }), 409, "stale-revision");
  assert.deepEqual(w.stored(take), take);
  assert.deepEqual(w.reads, []);
  ok(await w.takes.finalize({ ...ref(take), expectedRevision: 8 }));

  // The same when the track changes while the audio is being decoded.
  const other = await w.begin();
  w.land(other, "audio 2.5");
  const decode = w.deps.decode;
  w.deps.decode = async (...args) => { w.tracks.get("alice/track-1")!.revision = 9; return decode(...args); };
  refused(await w.takes.finalize({ ...ref(other), expectedRevision: 8 }), 409, "stale-revision");
  assert.equal(w.stored(other)!.status, "uploading");
});

test("takes: what happens to a take while its audio is being decoded is not undone", async (t) => {
  t.mock.method(console, "error", () => {});
  const w = world();
  const decode = w.deps.decode;
  /** Finalizes a new take whose file is `content`, with something else happening before the decoder is done. */
  const interrupted = async (content: string, meanwhile: (take: Take) => Promise<unknown>) => {
    const take = await w.begin();
    w.land(take, content);
    w.deps.decode = async (...args) => { w.deps.decode = decode; await meanwhile(take); return decode(...args); };
    return { take, result: await w.takes.finalize(ref(take)) };
  };
  for (const content of ["audio 2.5", "not audio"]) {
    const discarded = await interrupted(content, (take) => w.takes.discard(ref(take)));
    refused(discarded.result, 404, "not-found");
    assert.equal(w.stored(discarded.take)!.status, "discarded");

    const cleaned = await interrupted(content, (take) => w.takes.cleanupAbandoned({ ...ref(take), now: take.expiresAt }));
    refused(cleaned.result, 404, "not-found");
    assert.equal(w.stored(cleaned.take), undefined);
  }
  // The file was bad when this request read it, but another one has found good audio since.
  const fixed = await interrupted("not audio", async (take) => { w.land(take, "audio 6"); await w.takes.finalize(ref(take)); });
  assert.equal(ok(fixed.result).take.durationSeconds, 6);
  assert.equal(w.stored(fixed.take)!.status, "ready");

  const orphan = await interrupted("audio 2.5", async (take) => {
    w.tracks.delete("alice/track-1");
    await w.takes.handleTrackDeleted(take);
  });
  refused(orphan.result, 404, "not-found");
  assert.deepEqual(w.state(), { records: [], files: [] }, "nothing is left of a deleted track");
});

test("takes: the list has the ones that are ready or on their way, oldest first", async () => {
  const w = world();
  assert.deepEqual(ok(await w.takes.list({ userId: "alice", trackId: "track-1" })).takes, []);
  w.clock.now = later(START, 3000);
  const newest = await w.ready();
  w.clock.now = later(START, 1000);
  const oldest = await w.begin();
  w.clock.now = later(START, 2000);
  const middle = await w.ready();
  await w.failed();
  ok(await w.takes.discard(ref(await w.ready())));
  await w.ready("alice", "track-2");
  assert.deepEqual(ok(await w.takes.list({ userId: "alice", trackId: "track-1" })).takes, [oldest, middle, newest]);
});

test("takes: only a ready take can be played", async () => {
  const w = world();
  refused(await w.takes.playback(ref(await w.begin())), 409, "not-ready");
  refused(await w.takes.playback(ref(await w.failed())), 409, "not-ready");
  const take = await w.ready();
  const played = ok(await w.takes.playback(ref(take)));
  assert.deepEqual(played, { ok: true, take, url: await w.deps.storage.presignDownload(take.key, `take-${take.takeId}.wav`, "audio/wav") });
  ok(await w.takes.discard(ref(take)));
  refused(await w.takes.playback(ref(take)), 404, "not-found");
});

test("takes: discarding deletes the audio and keeps a record, and can be repeated", async () => {
  const w = world();
  for (const take of [await w.ready(), await w.begin(), await w.failed()]) {
    const first = ok(await w.takes.discard(ref(take)));
    assert.deepEqual(first.take, { ...take, status: "discarded" });
    assert.equal(w.objects.has(take.key), false);
    assert.deepEqual(w.stored(take), first.take);
    assert.deepEqual(await w.takes.discard(ref(take)), first);
    refused(await w.takes.finalize(ref(take)), 404, "not-found");
  }
});

test("takes: a take the edits use cannot be discarded", async () => {
  const w = world();
  const take = await w.ready();
  w.referenced.add(take.takeId);
  const before = w.state();
  refused(await w.takes.discard(ref(take)), 409, "referenced");
  assert.deepEqual(w.state(), before);
  w.referenced.clear();
  assert.equal(ok(await w.takes.discard(ref(take))).take.status, "discarded");
});

test("takes: a discard whose file could not be deleted is finished by the next one", async () => {
  const w = world();
  const take = await w.ready();
  const remove = w.deps.storage.delete;
  w.deps.storage.delete = async () => { throw new Error("S3 is down"); };
  await assert.rejects(w.takes.discard(ref(take)), /S3 is down/);
  refused(await w.takes.playback(ref(take)), 404, "not-found");
  w.deps.storage.delete = remove;
  ok(await w.takes.discard(ref(take)));
  assert.equal(w.objects.has(take.key), false);
});

test("takes: someone else's track, a deleted one and one that never existed all look the same, whatever is asked", async () => {
  const w = world();
  const mine = await w.ready();
  const others = await w.ready("bob", "track-b");
  const gone = await w.ready("alice", "track-2");
  w.tracks.get("alice/track-2")!.deleted = true;
  const before = w.state();

  const everything = (target: TakeRef) => ({
    begin: w.takes.beginUpload({ ...target, contentType: "audio/wav", sizeBytes: 10 }),
    // What is wrong with a request is only for the owner to know.
    beginStale: w.takes.beginUpload({ ...target, contentType: "audio/wav", sizeBytes: 10, expectedRevision: 1 }),
    beginBadType: w.takes.beginUpload({ ...target, contentType: "text/plain", sizeBytes: 10 }),
    beginBadSize: w.takes.beginUpload({ ...target, contentType: "audio/wav", sizeBytes: -1 }),
    list: w.takes.list(target),
    cleanup: w.takes.cleanupAbandoned({ ...target, now: later(START, 1e12) }),
    ...onTake(target),
  });
  const onTake = (target: TakeRef) => ({
    finalize: w.takes.finalize(target),
    finalizeStale: w.takes.finalize({ ...target, expectedRevision: 1 }),
    playback: w.takes.playback(target),
    discard: w.takes.discard(target),
  });
  const answers = async (requests: Record<string, Promise<TakeResult<unknown>>>) =>
    Object.fromEntries(await Promise.all(Object.entries(requests).map(async ([name, result]) => [name, refused(await result, 404, "not-found")] as const)));

  const missing = await answers(everything({ userId: "alice", trackId: "no-such-track", takeId: mine.takeId }));
  assert.deepEqual(await answers(everything({ userId: "alice", trackId: "track-b", takeId: others.takeId })), missing);
  assert.deepEqual(await answers(everything({ userId: "bob", trackId: "track-1", takeId: mine.takeId })), missing);
  assert.deepEqual(await answers(everything(ref(gone))), missing);
  // On a track of one's own: a take that does not exist, one of another track and someone else's.
  for (const takeId of ["no-such-take", gone.takeId, others.takeId]) {
    for (const [name, answer] of Object.entries(await answers(onTake({ userId: "alice", trackId: "track-1", takeId })))) assert.deepEqual(answer, missing[name]);
  }
  assert.deepEqual(w.state(), before, "nothing was changed on the way");
  assert.deepEqual(ok(await w.takes.handleTrackDeleted({ userId: "bob", trackId: "track-1" })).deletedTakeIds, []);
  assert.deepEqual(w.state(), before);
});

test("takes: ownership holds even with a store that finds tracks and takes by their id alone", async () => {
  const w = world();
  const take = await w.ready();
  await w.ready("bob", "track-b");
  w.deps.store.getTrack = async (_userId, trackId) => [...w.tracks.values()].find((track) => track.trackId === trackId);
  w.deps.store.getTake = async (_userId, _trackId, takeId) => [...w.records.values()].find((record) => record.takeId === takeId);
  w.deps.store.listTakes = async () => [...w.records.values()];
  const before = w.state();
  refused(await w.takes.playback({ ...ref(take), userId: "bob" }), 404, "not-found");
  refused(await w.takes.discard({ ...ref(take), trackId: "track-2" }), 404, "not-found");
  refused(await w.takes.list({ userId: "bob", trackId: "track-1" }), 404, "not-found");
  assert.deepEqual(ok(await w.takes.list({ userId: "alice", trackId: "track-2" })).takes, []);
  assert.deepEqual(ok(await w.takes.handleTrackDeleted({ userId: "bob", trackId: "track-1" })).deletedTakeIds, []);
  assert.deepEqual(w.state(), before);
});

test("takes: cleaning up deletes what was abandoned, and never a take that is ready or used", async () => {
  const w = world();
  const waiting = await w.begin();
  const partial = await w.begin();
  w.land(partial, "audio 2.5"); // uploaded, but never finalized
  const broken = await w.failed();
  const used = await w.begin();
  w.referenced.add(used.takeId);
  const good = await w.ready();
  const { take: discarded } = ok(await w.takes.discard(ref(await w.ready())));
  const elsewhere = await w.begin("alice", "track-2");
  w.clock.now = later(START, 1000);
  const recent = await w.begin();

  const before = w.state();
  const track = { userId: "alice", trackId: "track-1" };
  assert.deepEqual(await w.takes.cleanupAbandoned(track), { ok: true, deletedTakeIds: [] }, "as of now nothing has expired");
  assert.deepEqual(await w.takes.cleanupAbandoned({ ...track, now: later(waiting.expiresAt, -1) }), { ok: true, deletedTakeIds: [] });
  assert.deepEqual(w.state(), before);

  const cleaned = ok(await w.takes.cleanupAbandoned({ ...track, now: waiting.expiresAt }));
  assert.deepEqual(cleaned.deletedTakeIds.sort(), [waiting, partial, broken].map((take) => take.takeId).sort());
  assert.deepEqual(w.state(), { records: [used, good, discarded, elsewhere, recent], files: [good.key] });

  w.clock.now = recent.expiresAt;
  assert.deepEqual(await w.takes.cleanupAbandoned(track), { ok: true, deletedTakeIds: [recent.takeId] }, "the clock is asked when no time is given");
});

test("takes: a take finalized at the last moment, as the cleaning up starts, is kept", async () => {
  const w = world();
  const take = await w.begin();
  w.land(take, "audio 2.5");
  w.deps.store.referencedTakeIds = async () => { ok(await w.takes.finalize(ref(take))); return []; };
  assert.deepEqual(ok(await w.takes.cleanupAbandoned({ ...ref(take), now: take.expiresAt })).deletedTakeIds, []);
  assert.equal(w.stored(take)!.status, "ready");
  assert.ok(w.objects.has(take.key));
});

test("takes: when a track is deleted all of its takes go, whatever their state, and only its own", async () => {
  const w = world();
  const used = await w.ready();
  w.referenced.add(used.takeId);
  const { take: discarded } = ok(await w.takes.discard(ref(await w.ready())));
  const all = [used, discarded, await w.begin(), await w.failed()];
  w.land(discarded, "audio 1"); // an upload that landed after the take was discarded
  const others = [await w.ready("alice", "track-2"), await w.ready("bob", "track-b")];

  w.tracks.delete("alice/track-1");
  const deleted = ok(await w.takes.handleTrackDeleted({ userId: "alice", trackId: "track-1" }));
  assert.deepEqual(deleted.deletedTakeIds.sort(), all.map((take) => take.takeId).sort());
  assert.deepEqual(w.state(), { records: others, files: others.map((take) => take.key) });
  assert.deepEqual(await w.takes.handleTrackDeleted({ userId: "alice", trackId: "track-1" }), { ok: true, deletedTakeIds: [] });
});

test("takes: a file that cannot be deleted keeps its record for the next run, and does not hold up the others", async () => {
  for (const clean of ["cleanupAbandoned", "handleTrackDeleted"] as const) {
    const w = world();
    const [stuck, other] = [await w.begin(), await w.begin()];
    for (const take of [stuck, other]) w.land(take, "audio 2.5");
    const remove = w.deps.storage.delete;
    w.deps.storage.delete = async (key) => { if (key === stuck.key) throw new Error("S3 is down"); return remove(key); };
    const request = { userId: "alice", trackId: "track-1", now: stuck.expiresAt };
    await assert.rejects(w.takes[clean](request), /1 of 2 takes could not be deleted/);
    assert.deepEqual(w.state(), { records: [stuck], files: [stuck.key] });

    w.deps.storage.delete = remove;
    assert.deepEqual(await w.takes[clean](request), { ok: true, deletedTakeIds: [stuck.takeId] });
    assert.deepEqual(w.state(), { records: [], files: [] });
  }
});

const ROUTES = [
  "POST /tracks/{trackId}/takes",
  "GET /tracks/{trackId}/takes",
  "POST /tracks/{trackId}/takes/{takeId}/finalize",
  "GET /tracks/{trackId}/takes/{takeId}/playback",
  "DELETE /tracks/{trackId}/takes/{takeId}",
] as const;
type Route = typeof ROUTES[number];

/** Sends a request to the API with nothing but the take service behind it. A string body is sent as it is. */
async function request(takes: Deps["takes"], user: string | undefined, routeKey: Route, options: { trackId?: string; takeId?: string; body?: unknown } = {}) {
  const event: HttpEvent = {
    routeKey, pathParameters: { trackId: options.trackId ?? "track-1", takeId: options.takeId },
    ...(options.body === undefined ? {} : { body: typeof options.body === "string" ? options.body : JSON.stringify(options.body) }),
    requestContext: user === undefined ? {} : { authorizer: { jwt: { claims: { sub: user } } } },
  };
  const result = await handle({ takes } as Deps, event);
  assert.equal(result.headers["content-type"], "application/json");
  return { status: result.statusCode, body: JSON.parse(result.body), text: result.body };
}

test("take routes: upload, finalize, list, play and discard", async () => {
  const w = world();
  const call = (route: Route, options?: Parameters<typeof request>[3]) => request(w.takes, "alice", route, options);
  const begun = await call("POST /tracks/{trackId}/takes", { body: { contentType: "audio/wav", sizeBytes: 9, expectedRevision: 7, userId: "bob", takeId: "mine" } });
  const uploading = w.stored({ userId: "alice", trackId: "track-1", takeId: "take-1" })!;
  assert.equal(uploading.status, "uploading");
  assert.deepEqual([begun.status, begun.body], [201, { take: uploading, upload: { url: "https://upload.example", fields: { key: uploading.key, "Content-Type": "audio/wav" } } }]);

  const { takeId } = uploading;
  const early = await call("POST /tracks/{trackId}/takes/{takeId}/finalize", { takeId });
  assert.deepEqual([early.status, early.body], [409, { message: "The upload has not finished." }]);

  w.land(uploading, "audio 2.5");
  const ready = { ...uploading, status: "ready", durationSeconds: 2.5 };
  // The body is optional, and sending the request again gives the same answer.
  for (const body of [{ expectedRevision: 7 }, undefined, "", {}]) {
    const finalized = await call("POST /tracks/{trackId}/takes/{takeId}/finalize", { takeId, body });
    assert.deepEqual([finalized.status, finalized.body], [200, { take: ready }]);
  }
  const listed = await call("GET /tracks/{trackId}/takes");
  assert.deepEqual([listed.status, listed.body], [200, { takes: [ready] }]);

  const played = await call("GET /tracks/{trackId}/takes/{takeId}/playback", { takeId });
  assert.deepEqual([played.status, played.body], [200, { take: ready, url: `https://download.example/${ready.key}?name=take-take-1.wav&type=audio/wav` }]);

  for (let i = 0; i < 2; i++) {
    const discarded = await call("DELETE /tracks/{trackId}/takes/{takeId}", { takeId });
    assert.deepEqual([discarded.status, discarded.body], [200, { take: { ...ready, status: "discarded" } }]);
  }
  assert.deepEqual((await call("GET /tracks/{trackId}/takes")).body, { takes: [] });
});

test("take routes: a refusal has the service's status and only a message", async (t) => {
  t.mock.method(console, "error", () => {});
  const w = world();
  const good = { contentType: "audio/wav", sizeBytes: 9 };
  const [waiting, broken, used] = [await w.begin(), await w.begin(), await w.ready()];
  w.land(waiting, "audio 2.5"); // so that a wrong revision is all that keeps it from being finalized
  w.land(broken, "not audio");
  w.referenced.add(used.takeId);
  const refusals: [Route, Parameters<typeof request>[3], number][] = [
    ["POST /tracks/{trackId}/takes", { body: { ...good, contentType: "text/plain" } }, 415],
    ["POST /tracks/{trackId}/takes", { body: { sizeBytes: 9 } }, 415],
    ["POST /tracks/{trackId}/takes", { body: { ...good, sizeBytes: MAX_TAKE_BYTES + 1 } }, 413],
    ["POST /tracks/{trackId}/takes", { body: { ...good, sizeBytes: "9" } }, 400],
    ["POST /tracks/{trackId}/takes", { body: { ...good, expectedRevision: 6 } }, 409],
    ["POST /tracks/{trackId}/takes/{takeId}/finalize", { takeId: waiting.takeId, body: { expectedRevision: 6 } }, 409],
    ["POST /tracks/{trackId}/takes/{takeId}/finalize", { takeId: broken.takeId }, 422],
    ["GET /tracks/{trackId}/takes/{takeId}/playback", { takeId: waiting.takeId }, 409],
    ["DELETE /tracks/{trackId}/takes/{takeId}", { takeId: used.takeId }, 409],
    ["DELETE /tracks/{trackId}/takes/{takeId}", { takeId: "no-such-take" }, 404],
  ];
  // A body that cannot be read is refused: finalizing without the check it may have asked for would be wrong.
  for (const body of ["{oops", "[]", "null"]) {
    refusals.push(["POST /tracks/{trackId}/takes", { body }, 400], ["POST /tracks/{trackId}/takes/{takeId}/finalize", { takeId: used.takeId, body }, 400]);
  }
  refusals.push(["POST /tracks/{trackId}/takes", {}, 400]);
  for (const [route, options, status] of refusals) {
    const answer = await request(w.takes, "alice", route, options);
    assert.equal(answer.status, status, `${route} ${JSON.stringify(options)}`);
    assert.deepEqual(Object.keys(answer.body), ["message"]);
    assert.ok(answer.body.message);
  }
});

test("take routes: another user gets a 404 that gives nothing away, whatever they send", async () => {
  const w = world();
  const take = await w.ready();
  const before = w.state();
  const bodies = [undefined, "{oops", { contentType: "text/plain", sizeBytes: -1 }, { contentType: "audio/wav", sizeBytes: 9, expectedRevision: 1, userId: "alice" }];
  for (const route of ROUTES) {
    for (const body of bodies) {
      const answer = await request(w.takes, "bob", route, { takeId: take.takeId, body });
      assert.equal(answer.status, 404, `${route} ${JSON.stringify(body)}`);
      assert.deepEqual(Object.keys(answer.body), ["message"]);
      assert.ok(!answer.text.includes(take.takeId) && !answer.text.includes("alice"));
      assert.deepEqual(await request(w.takes, "bob", route, { trackId: "no-such-track", takeId: take.takeId, body }), answer, "as for a track that does not exist");
    }
  }
  assert.deepEqual(w.state(), before);
});

test("take routes: signing in comes first, and without a take service they answer 501", async () => {
  const w = world();
  const take = await w.ready();
  const untouchable = new Proxy({}, { get(_target, name) { throw new Error(`The service was asked (${String(name)}).`); } }) as Deps["takes"];
  for (const route of ROUTES) {
    const options = { takeId: take.takeId, body: { contentType: "audio/wav", sizeBytes: 9 } };
    for (const user of [undefined, ""]) {
      for (const takes of [untouchable, undefined]) {
        const answer = await request(takes, user, route, options);
        assert.deepEqual([answer.status, Object.keys(answer.body)], [401, ["message"]], route);
      }
    }
    const unwired = await request(undefined, "alice", route, options);
    assert.deepEqual([unwired.status, Object.keys(unwired.body)], [501, ["message"]], route);
  }
});

test("take routes: the stack sends exactly these to the API", async () => {
  const template = await readFile(new URL("../../template.yaml", import.meta.url), "utf8");
  const declared = [...template.matchAll(/Type: HttpApi, Properties: \{ ApiId: !Ref Api, Method: (\w+), Path: '?([^' ]+)'? \}/g)]
    .map(([, method, path]) => `${method} ${path}`);
  assert.deepEqual(declared.filter((route) => route.includes("/takes")).sort(), [...ROUTES].sort());
});
