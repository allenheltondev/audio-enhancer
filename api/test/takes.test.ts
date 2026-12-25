// Takes: the service on in-memory stores, then its routes through the API with nothing else wired up.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { handle, type Deps, type HttpEvent } from "../src/app.js";
import { MAX_TAKE_BYTES, TAKE_CONTENT_TYPES, createTakeService, type Take, type TakeDeps, type TakeRefusal, type TakeResult, type TakeService } from "../src/takes.js";

const NOW = "2026-01-01T00:00:00.000Z";
const TOMORROW = "2026-01-02T00:00:00.000Z";
/** The recording the takes are for. It starts at revision 3. */
const TRACK = { userId: "alice", trackId: "track-1" };
const WAV = { contentType: "audio/wav", sizeBytes: 9 };

/** A file the fake decoder reads as audio this long. It reads nothing else. */
const audio = (seconds: number) => `audio ${seconds}`;

type StoredTrack = NonNullable<Awaited<ReturnType<TakeDeps["store"]["getTrack"]>>>;

function world() {
  const tracks = new Map<string, StoredTrack>([["alice/track-1", { ...TRACK, revision: 3 }]]);
  const rows = new Map<string, Take>();
  const objects = new Map<string, { content: string; sizeBytes: number }>();
  const referenced: string[] = [];
  /** Every change made to the store or the storage, in order. */
  const changes: string[] = [];
  /** The files read, and the types they were decoded as. */
  const reads: string[] = [];
  /** Runs once while a file is being decoded: where another request can get in. */
  const hooks: { duringDecode?: () => Promise<unknown> } = {};
  let ids = 0;
  const deps: TakeDeps = {
    store: {
      async getTrack(userId, trackId) { return structuredClone(tracks.get(`${userId}/${trackId}`)); },
      async getTake(userId, trackId, takeId) { return structuredClone(rows.get(`${userId}/${trackId}/${takeId}`)); },
      async listTakes(userId, trackId) { return structuredClone([...rows].filter(([key]) => key.startsWith(`${userId}/${trackId}/`)).map(([, take]) => take)); },
      async putTake(take) { changes.push(`put ${take.takeId} ${take.status}`); rows.set(`${take.userId}/${take.trackId}/${take.takeId}`, structuredClone(take)); },
      async deleteTake(userId, trackId, takeId) { changes.push(`delete ${takeId}`); rows.delete(`${userId}/${trackId}/${takeId}`); },
      async referencedTakeIds() { return [...referenced]; },
    },
    storage: {
      async presignUpload(key, contentType) { return { url: "https://upload.example", fields: { key, "Content-Type": contentType } }; },
      async presignDownload(key, filename, contentType) { return `https://download.example/${key}?name=${filename}&type=${contentType}`; },
      async head(key) { const object = objects.get(key); return object && { sizeBytes: object.sizeBytes }; },
      async read(key) { reads.push(key); const object = objects.get(key); return object && new TextEncoder().encode(object.content); },
      async delete(key) { changes.push(`delete ${key}`); objects.delete(key); },
    },
    async decode(bytes, contentType) {
      reads.push(contentType);
      const meanwhile = hooks.duringDecode;
      hooks.duringDecode = undefined;
      await meanwhile?.();
      const [, seconds] = /^audio (.*)$/.exec(new TextDecoder().decode(bytes)) ?? [];
      if (seconds === undefined) throw new Error("no audio stream");
      return { durationSeconds: Number(seconds) };
    },
    newId: () => `take-${++ids}`,
    now: () => NOW,
  };
  const takes = createTakeService(deps);
  const put = (take: Take, content: string, sizeBytes = content.length) => { objects.set(take.key, { content, sizeBytes }); };
  /** A take that is already there, with its file, in whatever state a test needs it. */
  const seed = (fields: Partial<Take> = {}): Take => {
    const takeId = fields.takeId ?? deps.newId();
    const owner = { ...TRACK, ...fields };
    const take: Take = { status: "ready", ...WAV, durationSeconds: 2.5, createdAt: NOW, expiresAt: TOMORROW, ...owner, takeId, key: `takes/${owner.userId}/${owner.trackId}/${takeId}.wav` };
    rows.set(`${take.userId}/${take.trackId}/${takeId}`, take);
    put(take, audio(2.5));
    return take;
  };
  const status = (take: Take) => rows.get(`${take.userId}/${take.trackId}/${take.takeId}`)?.status;
  return { takes, deps, tracks, rows, objects, referenced, changes, reads, hooks, put, seed, status };
}

/** The result of a call that has to succeed. */
async function ok<T>(call: Promise<TakeResult<T>>) {
  const result = await call;
  assert.ok(result.ok, `refused: ${JSON.stringify(result)}`);
  return result;
}
/** The refusal of a call that has to be refused, as [status, code]. */
async function refused(call: Promise<TakeResult<unknown>>): Promise<[number, string]> {
  const result = await call;
  assert.ok(!result.ok, "not refused");
  assert.deepEqual(Object.keys(result).sort(), ["code", "message", "ok", "status"]);
  return [result.status, result.code];
}

test("takes: one is begun, uploaded, finalized, listed and played back", async () => {
  const w = world();
  const { take, upload } = await ok(w.takes.beginUpload({ ...TRACK, contentType: "audio/webm", sizeBytes: 5000, expectedRevision: 3 }));
  assert.deepEqual(take, { ...TRACK, takeId: "take-1", status: "uploading", contentType: "audio/webm", sizeBytes: 5000,
    createdAt: NOW, expiresAt: TOMORROW, key: "takes/alice/track-1/take-1.webm" });
  assert.deepEqual(upload, { url: "https://upload.example", fields: { key: take.key, "Content-Type": "audio/webm" } });
  assert.deepEqual((await ok(w.takes.list(TRACK))).takes, [take]);

  w.put(take, audio(2.5), 4321);
  const finalized = await ok(w.takes.finalize({ ...TRACK, takeId: take.takeId, expectedRevision: 3 }));
  assert.deepEqual(finalized.take, { ...take, status: "ready", sizeBytes: 4321, durationSeconds: 2.5 }, "with the size and length the file really has");
  assert.deepEqual(w.reads, [take.key, "audio/webm"], "decoded as what it was said to be");
  assert.deepEqual((await ok(w.takes.list(TRACK))).takes, [finalized.take]);

  const played = await ok(w.takes.playback({ ...TRACK, takeId: take.takeId }));
  assert.deepEqual(played, { ok: true, take: finalized.take, url: `https://download.example/${take.key}?name=take-take-1.webm&type=audio/webm` });
});

test("takes: the list has the uploading and ready ones, oldest first", async () => {
  const w = world();
  w.seed({ takeId: "newest", createdAt: "2026-01-01T03:00:00.000Z" });
  w.seed({ takeId: "failed", status: "failed" });
  w.seed({ takeId: "oldest", createdAt: "2026-01-01T01:00:00.000Z", status: "uploading" });
  w.seed({ takeId: "discarded", status: "discarded" });
  w.seed({ takeId: "middle", createdAt: "2026-01-01T02:00:00.000Z" });
  w.seed({ takeId: "other-track", trackId: "track-2" });
  assert.deepEqual((await ok(w.takes.list(TRACK))).takes.map((take) => take.takeId), ["oldest", "middle", "newest"]);
});

/** The same world on a store that finds rows by their own id alone, so only the service's own checks keep users apart. */
function carelessWorld() {
  const w = world();
  w.deps.store.getTrack = async (_userId, trackId) => [...w.tracks.values()].find((track) => track.trackId === trackId);
  w.deps.store.getTake = async (_userId, _trackId, takeId) => [...w.rows.values()].find((take) => take.takeId === takeId);
  w.deps.store.listTakes = async () => [...w.rows.values()];
  return w;
}

for (const [store, make] of [["a store", world], ["a careless store", carelessWorld]] as const) {
  test(`takes: on ${store}, someone else's, a deleted and a missing track or take get one and the same 404, whatever else is wrong`, async () => {
    const w = make();
    w.tracks.set("alice/track-2", { userId: "alice", trackId: "track-2", revision: 1 });
    w.tracks.set("alice/track-3", { userId: "alice", trackId: "track-3", revision: 1, deleted: true });
    w.tracks.set("bob/track-b", { userId: "bob", trackId: "track-b", revision: 1 });
    const { takeId } = w.seed({ expiresAt: NOW });
    const lost = w.seed({ trackId: "track-3" });
    w.seed({ status: "uploading", expiresAt: NOW });
    const answers: [string, TakeResult<unknown>][] = [];

    for (const [what, ref] of [
      ["someone else's track", { userId: "bob", trackId: "track-1" }],
      ["a deleted track", { userId: "alice", trackId: "track-3" }],
      ["a missing track", { userId: "alice", trackId: "nope" }],
    ] as const) {
      answers.push([`begin: ${what}`, await w.takes.beginUpload({ ...ref, ...WAV })]);
      answers.push([`begin, all wrong: ${what}`, await w.takes.beginUpload({ ...ref, contentType: "text/plain", sizeBytes: -1, expectedRevision: 99 })]);
      answers.push([`list: ${what}`, await w.takes.list(ref)]);
      answers.push([`clean up: ${what}`, await w.takes.cleanupAbandoned(ref)]);
    }
    for (const [what, ref] of [
      ["someone else's track", { userId: "bob", trackId: "track-1", takeId }],
      ["someone else's take under one's own track", { userId: "bob", trackId: "track-b", takeId }],
      ["a take under another track", { userId: "alice", trackId: "track-2", takeId }],
      ["a deleted track", { userId: "alice", trackId: "track-3", takeId: lost.takeId }],
      ["a missing track", { userId: "alice", trackId: "nope", takeId }],
      ["a missing take", { ...TRACK, takeId: "nope" }],
    ] as const) {
      answers.push([`finalize: ${what}`, await w.takes.finalize(ref)]);
      answers.push([`finalize, stale: ${what}`, await w.takes.finalize({ ...ref, expectedRevision: 99 })]);
      answers.push([`play: ${what}`, await w.takes.playback(ref)]);
      answers.push([`discard: ${what}`, await w.takes.discard(ref)]);
    }

    for (const [what, answer] of answers) assert.deepEqual(answer, { ok: false, status: 404, code: "not-found", message: "Track or take not found." }, what);
    assert.deepEqual((await ok(w.takes.handleTrackDeleted({ userId: "bob", trackId: "track-1" }))).deletedTakeIds, [], "no take of this user is on it");
    assert.deepEqual(w.changes, [], "and nothing was touched");
  });
}

test("takes: a stale expectedRevision is refused, changes nothing, and a current one goes through", async () => {
  const w = world();
  assert.deepEqual(await refused(w.takes.beginUpload({ ...TRACK, ...WAV, expectedRevision: 2 })), [409, "stale-revision"]);
  assert.deepEqual(w.changes, []);

  const { take } = await ok(w.takes.beginUpload({ ...TRACK, ...WAV, expectedRevision: 3 }));
  w.put(take, audio(1));
  w.tracks.set("alice/track-1", { ...TRACK, revision: 4 }); // edited in another tab meanwhile
  assert.deepEqual(await refused(w.takes.finalize({ ...TRACK, takeId: take.takeId, expectedRevision: 3 })), [409, "stale-revision"]);
  assert.equal(w.status(take), "uploading");
  assert.deepEqual(w.reads, [], "the file is not even read");
  assert.equal((await ok(w.takes.finalize({ ...TRACK, takeId: take.takeId, expectedRevision: 4 }))).take.status, "ready");
});

test("takes: an expectedRevision that is not a number is a mistake in the request, not a stale one", async () => {
  const w = world();
  const { takeId } = w.seed({ status: "uploading" });
  for (const wrong of ["3", null, NaN, 2.5] as number[]) {
    assert.deepEqual(await refused(w.takes.beginUpload({ ...TRACK, ...WAV, expectedRevision: wrong })), [400, "invalid-revision"]);
    assert.deepEqual(await refused(w.takes.finalize({ ...TRACK, takeId, expectedRevision: wrong })), [400, "invalid-revision"]);
  }
  assert.deepEqual(w.changes, []);
});

test("takes: the type and the declared size are checked before anything is stored", async () => {
  const w = world();
  for (const contentType of ["audio/wav", "audio/mpeg", "audio/mp4", "audio/x-m4a", "audio/webm"]) {
    assert.ok(TAKE_CONTENT_TYPES.includes(contentType));
    const { take } = await ok(w.takes.beginUpload({ ...TRACK, contentType, sizeBytes: MAX_TAKE_BYTES }));
    assert.equal(take.contentType, contentType);
  }
  w.changes.length = 0;
  for (const contentType of ["text/plain", "video/mp4", "", "constructor", undefined as unknown as string]) {
    assert.deepEqual(await refused(w.takes.beginUpload({ ...TRACK, contentType, sizeBytes: 9 })), [415, "unsupported-type"], contentType);
  }
  for (const sizeBytes of [0, -1, 1.5, NaN, "9", undefined] as number[]) {
    assert.deepEqual(await refused(w.takes.beginUpload({ ...TRACK, contentType: "audio/wav", sizeBytes })), [400, "invalid-size"], String(sizeBytes));
  }
  assert.equal(MAX_TAKE_BYTES, 104_857_600);
  assert.deepEqual(await refused(w.takes.beginUpload({ ...TRACK, contentType: "audio/wav", sizeBytes: MAX_TAKE_BYTES + 1 })), [413, "too-large"]);
  assert.deepEqual(w.changes, []);
});

test("takes: an upload link that cannot be made leaves no take behind", async () => {
  const w = world();
  w.deps.storage.presignUpload = async () => { throw new Error("no credentials"); };
  await assert.rejects(w.takes.beginUpload({ ...TRACK, ...WAV }), /no credentials/);
  assert.deepEqual(w.changes, []);
});

test("takes: finalizing before the file has landed changes nothing, and works once it has", async () => {
  const w = world();
  const { take } = await ok(w.takes.beginUpload({ ...TRACK, ...WAV }));
  const ref = { ...TRACK, takeId: take.takeId };
  for (let i = 0; i < 2; i++) assert.deepEqual(await refused(w.takes.finalize(ref)), [409, "upload-incomplete"]);
  assert.deepEqual(w.rows.get("alice/track-1/take-1"), take);
  assert.deepEqual(await refused(w.takes.playback(ref)), [409, "not-ready"]);
  w.put(take, audio(2));
  assert.equal((await ok(w.takes.finalize(ref))).take.durationSeconds, 2);
});

test("takes: a file of the wrong size fails the take without being read, until a good one replaces it", async () => {
  const w = world();
  for (const [sizeBytes, refusal] of [[MAX_TAKE_BYTES + 1, [413, "too-large"]], [0, [400, "invalid-size"]]] as const) {
    const { take } = await ok(w.takes.beginUpload({ ...TRACK, ...WAV }));
    const ref = { ...TRACK, takeId: take.takeId };
    w.reads.length = 0;
    w.put(take, audio(2), sizeBytes);
    assert.deepEqual(await refused(w.takes.finalize(ref)), refusal);
    assert.deepEqual(w.reads, []);
    assert.equal(w.status(take), "failed");
    w.put(take, audio(2), MAX_TAKE_BYTES);
    assert.equal((await ok(w.takes.finalize(ref))).take.sizeBytes, MAX_TAKE_BYTES);
  }
});

test("takes: a file that does not decode, or to nothing, fails the take until a good one replaces it", async (t) => {
  t.mock.method(console, "warn", () => {});
  const w = world();
  const { take } = await ok(w.takes.beginUpload({ ...TRACK, ...WAV }));
  const ref = { ...TRACK, takeId: take.takeId };
  for (const content of ["<html>", audio(0), audio(-1), audio(NaN), audio(Infinity)]) {
    w.put(take, content);
    assert.deepEqual(await refused(w.takes.finalize(ref)), [422, "invalid-media"], content);
    assert.equal(w.status(take), "failed", content);
  }
  assert.deepEqual((await ok(w.takes.list(TRACK))).takes, []);
  assert.deepEqual(await refused(w.takes.playback(ref)), [409, "not-ready"]);

  w.put(take, audio(3));
  const { take: fixed } = await ok(w.takes.finalize(ref));
  assert.deepEqual([fixed.status, fixed.durationSeconds, w.status(take)], ["ready", 3, "ready"]);
});

test("takes: a storage failure is not blamed on the file", async () => {
  const w = world();
  const take = w.seed({ status: "uploading" });
  const { read } = w.deps.storage;
  w.deps.storage.read = async () => { throw new Error("S3 is down"); };
  await assert.rejects(w.takes.finalize({ ...TRACK, takeId: take.takeId }), /S3 is down/);
  assert.equal(w.status(take), "uploading");
  w.deps.storage.read = read;
  await ok(w.takes.finalize({ ...TRACK, takeId: take.takeId }));
});

test("takes: finalizing a ready take again gives the same take, whatever has changed since", async () => {
  const w = world();
  const { take } = await ok(w.takes.beginUpload({ ...TRACK, ...WAV }));
  w.put(take, audio(2.5));
  const ref = { ...TRACK, takeId: take.takeId, expectedRevision: 3 };
  const first = await ok(w.takes.finalize(ref));
  w.changes.length = w.reads.length = 0;

  // The first answer was lost and the client asks again, much later. There is nothing left that a revision could guard.
  w.deps.now = () => "2026-03-01T00:00:00.000Z";
  w.tracks.set("alice/track-1", { ...TRACK, revision: 4 });
  for (const change of [() => {}, () => w.put(take, "<html>"), () => w.objects.clear()]) {
    change();
    assert.deepEqual(await ok(w.takes.finalize(ref)), first);
  }
  assert.deepEqual([w.changes, w.reads], [[], []], "nothing is written, and the file is not read again");
});

test("takes: a finalize repeated while the first is still running agrees with it", async () => {
  const w = world();
  const take = w.seed({ status: "uploading", durationSeconds: undefined });
  const ref = { ...TRACK, takeId: take.takeId };
  let retry;
  w.hooks.duringDecode = async () => { retry = await w.takes.finalize(ref); };
  const first = await w.takes.finalize(ref);
  assert.equal((await ok(Promise.resolve(first))).take.status, "ready");
  assert.deepEqual(retry, first);
  assert.deepEqual(w.changes, [`put ${take.takeId} ready`], "made ready once");
});

test("takes: what happens to a take while its file is being decoded is not undone", async (t) => {
  t.mock.method(console, "warn", () => {});
  const during = async (content: string, meanwhile: (w: ReturnType<typeof world>, take: Take) => Promise<unknown>) => {
    const w = world();
    const take = w.seed({ status: "uploading", durationSeconds: undefined });
    w.put(take, content);
    w.hooks.duringDecode = () => meanwhile(w, take);
    return { w, take, result: await w.takes.finalize({ ...TRACK, takeId: take.takeId, expectedRevision: 3 }) };
  };
  const code = (result: TakeResult<unknown>) => (result as TakeRefusal).code;

  for (const content of [audio(2), "<html>"]) {
    const discarded = await during(content, (w, take) => w.takes.discard({ ...TRACK, takeId: take.takeId }));
    assert.deepEqual([code(discarded.result), discarded.w.status(discarded.take)], ["not-found", "discarded"]);

    const deleted = await during(content, (w) => w.takes.handleTrackDeleted(TRACK));
    assert.deepEqual([code(deleted.result), deleted.w.rows.size, deleted.w.objects.size], ["not-found", 0, 0]);

    const edited = await during(content, async (w) => w.tracks.set("alice/track-1", { ...TRACK, revision: 4 }));
    assert.deepEqual([code(edited.result), edited.w.status(edited.take)], ["stale-revision", "uploading"]);
  }

  // A retry that found a good file wins over the first look, which had read a bad one.
  const replaced = await during("<html>", async (w, take) => { w.put(take, audio(2)); await ok(w.takes.finalize({ ...TRACK, takeId: take.takeId })); });
  assert.equal(replaced.result.ok, true);
  assert.equal(replaced.w.status(replaced.take), "ready");
});

test("takes: discarding one deletes its audio and keeps the record, and can be repeated", async () => {
  const w = world();
  for (const status of ["ready", "uploading", "failed"] as const) {
    const take = w.seed({ status });
    const ref = { ...TRACK, takeId: take.takeId };
    w.changes.length = 0;
    const first = await ok(w.takes.discard(ref));
    assert.deepEqual(first.take, { ...take, status: "discarded" });
    assert.deepEqual(w.rows.get(`alice/track-1/${take.takeId}`), first.take);
    assert.equal(w.objects.has(take.key), false);
    assert.deepEqual(await ok(w.takes.discard(ref)), first);
    assert.deepEqual(w.changes, [`put ${take.takeId} discarded`, `delete ${take.key}`], "the second time there is nothing to do");

    assert.deepEqual(await refused(w.takes.playback(ref)), [404, "not-found"]);
    assert.deepEqual(await refused(w.takes.finalize(ref)), [404, "not-found"]);
  }
});

test("takes: one the track's edits use is not discarded", async () => {
  const w = world();
  const take = w.seed();
  w.referenced.push(take.takeId);
  assert.deepEqual(await refused(w.takes.discard({ ...TRACK, takeId: take.takeId })), [409, "referenced"]);
  assert.deepEqual(w.changes, []);
  await ok(w.takes.playback({ ...TRACK, takeId: take.takeId }));

  w.referenced.length = 0; // taken out of the edits
  await ok(w.takes.discard({ ...TRACK, takeId: take.takeId }));
});

test("takes: discarding again deletes audio that the first time left behind", async () => {
  const w = world();
  const take = w.seed();
  const ref = { ...TRACK, takeId: take.takeId };
  const remove = w.deps.storage.delete;
  w.deps.storage.delete = async () => { throw new Error("S3 is down"); };
  await assert.rejects(w.takes.discard(ref), /S3 is down/);
  assert.deepEqual(await refused(w.takes.playback(ref)), [404, "not-found"], "it is gone for the user already");
  assert.equal(w.objects.size, 1);
  w.deps.storage.delete = remove;
  await ok(w.takes.discard(ref));
  assert.equal(w.objects.size, 0);

  w.put(take, audio(2)); // an upload that was under way when the take was discarded
  await ok(w.takes.discard(ref));
  assert.equal(w.objects.size, 0);
});

test("takes: cleanup deletes the uploads that never became ready in time, and nothing else", async () => {
  const w = world();
  const early = "2025-12-31T23:59:59.999Z";
  const late = "2026-01-01T00:00:00.001Z";
  w.seed({ takeId: "abandoned", status: "uploading", expiresAt: early });
  w.objects.clear(); // it never arrived
  w.seed({ takeId: "at-the-limit", status: "uploading", expiresAt: "2026-01-01T00:00:00Z" }); // the same moment, written shorter
  w.seed({ takeId: "failed", status: "failed", expiresAt: early });
  const kept = [
    w.seed({ takeId: "uploading", status: "uploading", expiresAt: late }), w.seed({ takeId: "retryable", status: "failed", expiresAt: late }),
    w.seed({ takeId: "ready", expiresAt: early }), w.seed({ takeId: "discarded", status: "discarded", expiresAt: early }),
    w.seed({ takeId: "used", status: "uploading", expiresAt: early }), w.seed({ takeId: "used-failed", status: "failed", expiresAt: early }),
    w.seed({ takeId: "elsewhere", trackId: "track-2", status: "uploading", expiresAt: early }),
  ];
  w.referenced.push("used", "used-failed");

  assert.deepEqual((await ok(w.takes.cleanupAbandoned(TRACK))).deletedTakeIds.sort(), ["abandoned", "at-the-limit", "failed"]);
  assert.deepEqual([...w.rows.values()], kept);
  assert.deepEqual([...w.objects.keys()], kept.map((take) => take.key));
  assert.deepEqual((await ok(w.takes.cleanupAbandoned(TRACK))).deletedTakeIds, [], "nothing is left to do");

  assert.deepEqual((await ok(w.takes.cleanupAbandoned({ ...TRACK, now: late }))).deletedTakeIds.sort(), ["retryable", "uploading"], "by the time it is given");
});

test("takes: a take gets at least an hour to become ready, and may still be finalized late", async () => {
  const w = world();
  const { take } = await ok(w.takes.beginUpload({ ...TRACK, ...WAV }));
  assert.equal(new Date(take.expiresAt).toISOString(), take.expiresAt);
  assert.ok(Date.parse(take.expiresAt) - Date.parse(take.createdAt) >= 60 * 60 * 1000);
  w.put(take, audio(2));
  w.deps.now = () => take.expiresAt;
  await ok(w.takes.finalize({ ...TRACK, takeId: take.takeId }));
  assert.deepEqual((await ok(w.takes.cleanupAbandoned(TRACK))).deletedTakeIds, []);
});

test("takes: cleanup keeps a take that was finalized after it started", async () => {
  const w = world();
  const [first, second] = [w.seed({ status: "uploading", expiresAt: NOW }), w.seed({ status: "uploading", expiresAt: NOW })];
  const remove = w.deps.storage.delete;
  w.deps.storage.delete = async (key) => { await w.takes.finalize({ ...TRACK, takeId: second.takeId }); return remove(key); };
  assert.deepEqual((await ok(w.takes.cleanupAbandoned(TRACK))).deletedTakeIds, [first.takeId]);
  assert.deepEqual([w.status(second), w.objects.has(second.key)], ["ready", true]);
});

test("takes: one that cannot be cleaned up keeps its record for the next cleanup, and does not stop the others", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const w = world();
  const [stuck, other] = [w.seed({ status: "uploading", expiresAt: NOW }), w.seed({ status: "uploading", expiresAt: NOW })];
  const remove = w.deps.storage.delete;
  w.deps.storage.delete = async (key) => { if (key === stuck.key) throw new Error("S3 is down"); return remove(key); };
  assert.deepEqual((await ok(w.takes.cleanupAbandoned(TRACK))).deletedTakeIds, [other.takeId]);
  assert.equal(w.status(stuck), "uploading");
  assert.equal(logged.mock.callCount(), 1);
  w.deps.storage.delete = remove;
  assert.deepEqual((await ok(w.takes.cleanupAbandoned(TRACK))).deletedTakeIds, [stuck.takeId]);
  assert.deepEqual([w.rows.size, w.objects.size], [0, 0]);
});

for (const [when, change] of [
  ["marked as deleted", (w) => { w.tracks.set("alice/track-1", { ...TRACK, revision: 4, deleted: true }); }],
  ["already gone", (w) => { w.tracks.clear(); }],
  ["about to go", () => {}],
] as [string, (w: ReturnType<typeof world>) => void][]) {
  test(`takes: a track that is ${when} takes all of its takes with it, used or not`, async () => {
    const w = world();
    const gone = (["uploading", "ready", "failed", "discarded"] as const).map((status) => w.seed({ status }));
    const kept = [w.seed({ trackId: "track-2" }), w.seed({ userId: "bob" })];
    w.referenced.push(gone[1]!.takeId);
    change(w);
    assert.deepEqual((await ok(w.takes.handleTrackDeleted(TRACK))).deletedTakeIds, gone.map((take) => take.takeId));
    assert.deepEqual([...w.rows.values()], kept);
    assert.deepEqual([...w.objects.keys()], kept.map((take) => take.key));
    assert.deepEqual((await ok(w.takes.handleTrackDeleted(TRACK))).deletedTakeIds, [], "and may be told again");
  });
}

test("takes: a track deletion that failed half way finishes when it is run again", async () => {
  const w = world();
  const [first, second] = [w.seed(), w.seed()];
  const remove = w.deps.storage.delete;
  w.deps.storage.delete = async (key) => { if (key === second.key) throw new Error("S3 is down"); return remove(key); };
  await assert.rejects(w.takes.handleTrackDeleted(TRACK), /S3 is down/);
  assert.deepEqual([w.status(first), w.status(second)], [undefined, "ready"], "the record still says where the audio is");
  w.deps.storage.delete = remove;
  assert.deepEqual((await ok(w.takes.handleTrackDeleted(TRACK))).deletedTakeIds, [second.takeId]);
  assert.deepEqual([w.rows.size, w.objects.size], [0, 0]);
});

// ---------------------------------------------------------------------------------------------
// The routes

const BEGIN = "POST /tracks/{trackId}/takes";
const FINALIZE = "POST /tracks/{trackId}/takes/{takeId}/finalize";
const LIST = "GET /tracks/{trackId}/takes";
const PLAYBACK = "GET /tracks/{trackId}/takes/{takeId}/playback";
const DISCARD = "DELETE /tracks/{trackId}/takes/{takeId}";
const ROUTES = [BEGIN, FINALIZE, LIST, PLAYBACK, DISCARD];

/** Calls a route of an API that has takes (or not even those) and nothing else. `body` is sent as it is when it is text. */
async function request(takes: TakeService | undefined, sub: unknown, routeKey: string, options: { trackId?: string; takeId?: string; body?: unknown; base64?: boolean } = {}) {
  const text = options.body === undefined || typeof options.body === "string" ? options.body : JSON.stringify(options.body);
  const event: HttpEvent = {
    routeKey, pathParameters: { trackId: options.trackId ?? "track-1", takeId: options.takeId },
    body: options.base64 && text ? Buffer.from(text).toString("base64") : text, isBase64Encoded: !!options.base64,
    requestContext: { authorizer: { jwt: { claims: sub === undefined ? {} : { sub } } } },
  };
  const result = await handle((takes ? { takes } : {}) as Deps, event);
  assert.equal(result.headers["content-type"], "application/json");
  return { status: result.statusCode, body: JSON.parse(result.body) };
}

test("take routes: a take goes from begun to discarded, with the service's own takes in the answers", async () => {
  const w = world();
  const begun = await request(w.takes, "alice", BEGIN, { body: { ...WAV, expectedRevision: 3 } });
  const take = w.rows.get("alice/track-1/take-1")!;
  assert.deepEqual(begun, { status: 201, body: { take, upload: { url: "https://upload.example", fields: { key: take.key, "Content-Type": "audio/wav" } } } });
  const { takeId } = take;
  assert.equal((await request(w.takes, "alice", FINALIZE, { takeId })).status, 409, "the file has not landed");
  assert.equal((await request(w.takes, "alice", PLAYBACK, { takeId })).status, 409);

  w.put(take, audio(2.5));
  const finalized = await request(w.takes, "alice", FINALIZE, { takeId, body: { expectedRevision: 3 } });
  const ready = { ...take, status: "ready", durationSeconds: 2.5 };
  assert.deepEqual(finalized, { status: 200, body: { take: ready } });
  assert.deepEqual(await request(w.takes, "alice", FINALIZE, { takeId }), finalized, "again");
  assert.deepEqual(await request(w.takes, "alice", LIST), { status: 200, body: { takes: [ready] } });
  assert.deepEqual(await request(w.takes, "alice", PLAYBACK, { takeId }),
    { status: 200, body: { take: ready, url: `https://download.example/${take.key}?name=take-take-1.wav&type=audio/wav` } });

  const discarded = await request(w.takes, "alice", DISCARD, { takeId });
  assert.deepEqual(discarded, { status: 200, body: { take: { ...ready, status: "discarded" } } });
  assert.deepEqual(await request(w.takes, "alice", DISCARD, { takeId }), discarded, "again");
  assert.deepEqual(await request(w.takes, "alice", LIST), { status: 200, body: { takes: [] } });
});

test("take routes: nobody is let in without a user, and an API without takes says so", async () => {
  const untouchable = new Proxy({}, { get() { throw new Error("the service was asked"); } }) as TakeService;
  for (const route of ROUTES) {
    for (const takes of [untouchable, undefined]) {
      for (const sub of [undefined, "", 7]) {
        const { status, body } = await request(takes, sub, route, { takeId: "take-1", body: WAV });
        assert.deepEqual([status, Object.keys(body)], [401, ["message"]], route);
      }
    }
    const { status, body } = await request(undefined, "alice", route, { takeId: "take-1", body: WAV });
    assert.deepEqual([status, Object.keys(body)], [501, ["message"]], route);
  }
});

test("take routes: a refusal is its status and a message, and tells a stranger nothing", async (t) => {
  t.mock.method(console, "warn", () => {});
  const w = world();
  const refusals: [string, number, Awaited<ReturnType<typeof request>>][] = [];
  const add = async (what: string, status: number, call: ReturnType<typeof request>) => refusals.push([what, status, await call]);
  const { takeId } = w.seed();
  for (const route of ROUTES) {
    await add(`bob: ${route}`, 404, request(w.takes, "bob", route, { takeId, body: WAV }));
    for (const body of [{ contentType: "text/plain", sizeBytes: 0, expectedRevision: 1 }, "not json", undefined]) await add(`bob, bad body: ${route}`, 404, request(w.takes, "bob", route, { takeId, body }));
  }
  await add("type", 415, request(w.takes, "alice", BEGIN, { body: { ...WAV, contentType: "text/plain" } }));
  await add("too large", 413, request(w.takes, "alice", BEGIN, { body: { ...WAV, sizeBytes: MAX_TAKE_BYTES + 1 } }));
  await add("no size", 400, request(w.takes, "alice", BEGIN, { body: { contentType: "audio/wav" } }));
  await add("stale", 409, request(w.takes, "alice", BEGIN, { body: { ...WAV, expectedRevision: 2 } }));
  w.referenced.push(takeId);
  await add("used", 409, request(w.takes, "alice", DISCARD, { takeId }));
  const broken = w.seed({ status: "uploading" });
  w.put(broken, "<html>");
  await add("not audio", 422, request(w.takes, "alice", FINALIZE, { takeId: broken.takeId }));

  for (const [what, status, answer] of refusals) {
    assert.deepEqual([answer.status, Object.keys(answer.body), typeof answer.body.message], [status, ["message"], "string"], what);
    assert.doesNotMatch(JSON.stringify(answer.body), /take-\d|alice/, what);
  }
  assert.deepEqual(w.changes, [`put ${broken.takeId} failed`]);
});

test("take routes: whose take it is comes from the token and the path, never from the body", async () => {
  const w = world();
  w.tracks.set("bob/track-b", { userId: "bob", trackId: "track-b", revision: 1 });
  const claims = { userId: "alice", trackId: "track-1", takeId: "mine", key: "raw/alice/x", status: "ready" };
  const { status, body } = await request(w.takes, "bob", BEGIN, { trackId: "track-b", body: { ...WAV, ...claims } });
  assert.equal(status, 201);
  assert.deepEqual([body.take.userId, body.take.trackId, body.take.takeId, body.take.key, body.take.status], ["bob", "track-b", "take-1", "takes/bob/track-b/take-1.wav", "uploading"]);
  const { takeId } = w.seed({ status: "uploading" });
  assert.equal((await request(w.takes, "bob", FINALIZE, { trackId: "track-b", takeId: "take-1", body: { ...claims, takeId } })).status, 409, "bob's own take, not uploaded yet");
  assert.equal(w.rows.get(`alice/track-1/${takeId}`)!.status, "uploading");
});

test("take routes: finalize needs no body, but does not ignore one it cannot read", async () => {
  const w = world();
  for (const [body, base64] of [[undefined], [""], [{}], [{ expectedRevision: 3 }], [{ expectedRevision: 3 }, true]] as [unknown, boolean?][]) {
    const { takeId } = w.seed({ status: "uploading" });
    assert.equal((await request(w.takes, "alice", FINALIZE, { takeId, body, base64 })).status, 200, JSON.stringify(body));
  }
  const take = w.seed({ status: "uploading" });
  for (const [body, status] of [['{"expectedRevision": 2', 400], ["[]", 400], ["null", 400], [{ expectedRevision: "3" }, 400], [{ expectedRevision: 2 }, 409]] as const) {
    assert.equal((await request(w.takes, "alice", FINALIZE, { takeId: take.takeId, body })).status, status, JSON.stringify(body));
  }
  assert.equal(w.status(take), "uploading");
});

test("take routes: the template sends API Gateway's requests for them to the API", () => {
  const template = readFileSync(new URL("../../template.yaml", import.meta.url), "utf8");
  const declared = [...template.matchAll(/Type: HttpApi, Properties: \{ ApiId: !Ref Api, Method: (\w+), Path: '?(.+?)'? \} \}/g)].map(([, method, path]) => `${method} ${path}`);
  assert.deepEqual(declared.filter((route) => route.includes("/takes")).sort(), [...ROUTES].sort());
});
