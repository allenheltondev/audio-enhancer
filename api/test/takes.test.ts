import assert from "node:assert/strict";
import { test } from "node:test";
import { handle, type Deps, type HttpEvent } from "../src/app.js";
import { createTakeService, MAX_TAKE_BYTES, type Take } from "../src/takes.js";

function setup(opts: { decode?: (bytes: Uint8Array) => Promise<{ durationSeconds: number }> } = {}) {
  const takes = new Map<string, Take>();
  const objects = new Map<string, Uint8Array>();
  const referenced = new Set<string>();
  const tracks = new Map<string, { trackId: string; userId: string; revision: number; deleted?: boolean }>([
    ["u1/t1", { trackId: "t1", userId: "u1", revision: 3 }],
    ["u2/t2", { trackId: "t2", userId: "u2", revision: 1 }],
    ["u1/gone", { trackId: "gone", userId: "u1", revision: 1, deleted: true }],
  ]);
  let id = 0;
  let clock = Date.parse("2026-01-01T00:00:00.000Z");
  const k = (u: string, t: string, id: string) => `${u}/${t}/${id}`;
  const service = createTakeService({
    store: {
      getTrack: async (u, t) => tracks.get(`${u}/${t}`),
      getTake: async (u, t, i) => takes.get(k(u, t, i)),
      listTakes: async (u, t) => [...takes.values()].filter((x) => x.userId === u && x.trackId === t),
      putTake: async (x) => void takes.set(k(x.userId, x.trackId, x.takeId), structuredClone(x)),
      deleteTake: async (u, t, i) => void takes.delete(k(u, t, i)),
      referencedTakeIds: async () => [...referenced],
    },
    storage: {
      presignUpload: async (key, ct) => ({ url: `https://up/${key}`, fields: { ct } }),
      presignDownload: async (key, name) => `https://down/${key}?n=${name}`,
      head: async (key) => (objects.has(key) ? { sizeBytes: objects.get(key)!.length } : undefined),
      read: async (key) => objects.get(key),
      delete: async (key) => void objects.delete(key),
    },
    decode: opts.decode ?? (async (bytes) => {
      if (bytes[0] !== 1) throw new Error("bad");
      return { durationSeconds: 2.5 };
    }),
    now: () => new Date((clock += 1000)).toISOString(),
    newId: () => `take${++id}`,
  });
  return { service, takes, objects, referenced, tracks, advance: (ms: number) => void (clock += ms) };
}
const begin = (s: ReturnType<typeof setup>, extra = {}) =>
  s.service.beginUpload({ userId: "u1", trackId: "t1", contentType: "audio/wav", sizeBytes: 10, ...extra });

test("takes: begin, finalize (idempotent), list, playback, discard", async () => {
  const s = setup();
  const b = await begin(s);
  assert.ok(b.ok);
  assert.equal(b.take.status, "uploading");
  assert.ok(["u1", "t1", "take1"].every((p) => b.take.key.includes(p)));
  assert.ok(Date.parse(b.take.expiresAt) - Date.parse(b.take.createdAt) >= 3600_000);
  assert.equal(b.upload.url, `https://up/${b.take.key}`);
  const id = b.take.takeId;
  const early = await s.service.finalize({ userId: "u1", trackId: "t1", takeId: id });
  assert.deepEqual(early.ok === false && [early.status, early.code], [409, "upload-incomplete"]);
  const play0 = await s.service.playback({ userId: "u1", trackId: "t1", takeId: id });
  assert.equal(play0.ok === false && play0.code, "not-ready");
  s.objects.set(b.take.key, new Uint8Array([1, 2, 3]));
  const f1 = await s.service.finalize({ userId: "u1", trackId: "t1", takeId: id });
  assert.ok(f1.ok);
  assert.equal(f1.take.status, "ready");
  assert.equal(f1.take.durationSeconds, 2.5);
  const f2 = await s.service.finalize({ userId: "u1", trackId: "t1", takeId: id });
  assert.deepEqual(f2, f1);
  const b2 = await begin(s);
  const listed = await s.service.list({ userId: "u1", trackId: "t1" });
  assert.ok(listed.ok && b2.ok);
  assert.deepEqual(listed.takes.map((t) => t.takeId), [id, b2.take.takeId]);
  const play = await s.service.playback({ userId: "u1", trackId: "t1", takeId: id });
  assert.ok(play.ok && play.url.startsWith("https://down/"));
  s.referenced.add(id);
  const ref = await s.service.discard({ userId: "u1", trackId: "t1", takeId: id });
  assert.equal(ref.ok === false && ref.code, "referenced");
  assert.ok(s.objects.has(b.take.key));
  s.referenced.clear();
  const d = await s.service.discard({ userId: "u1", trackId: "t1", takeId: id });
  assert.ok(d.ok && d.take.status === "discarded");
  assert.ok(!s.objects.has(b.take.key));
  assert.ok((await s.service.discard({ userId: "u1", trackId: "t1", takeId: id })).ok);
  assert.equal((await s.service.finalize({ userId: "u1", trackId: "t1", takeId: id })).ok, false);
  assert.equal((await s.service.playback({ userId: "u1", trackId: "t1", takeId: id })).ok, false);
  const after = await s.service.list({ userId: "u1", trackId: "t1" });
  assert.ok(after.ok && after.takes.length === 1);
});

test("takes: ownership, deleted and missing tracks are all 404, before validation", async () => {
  const s = setup();
  const b = await begin(s);
  assert.ok(b.ok);
  for (const [userId, trackId] of [["u2", "t1"], ["u1", "gone"], ["u1", "nope"], ["u1", "t2"]] as const) {
    const r = await s.service.beginUpload({ userId, trackId, contentType: "bad/type", sizeBytes: -1, expectedRevision: 99 });
    assert.deepEqual(r.ok === false && [r.status, r.code], [404, "not-found"]);
    const f = await s.service.finalize({ userId, trackId, takeId: b.take.takeId, expectedRevision: 99 });
    assert.equal(f.ok === false && f.status, 404);
  }
  const other = await s.service.playback({ userId: "u2", trackId: "t2", takeId: b.take.takeId });
  assert.equal(other.ok === false && other.status, 404);
});

test("takes: validation and stale revisions", async () => {
  const s = setup();
  const code = async (extra: object) => { const r = await begin(s, extra); return r.ok ? "ok" : `${r.status} ${r.code}`; };
  assert.equal(await code({ expectedRevision: 2 }), "409 stale-revision");
  assert.equal(await code({ expectedRevision: 3 }), "ok");
  assert.equal(await code({ contentType: "video/mp4" }), "415 unsupported-type");
  assert.equal(await code({ sizeBytes: 0 }), "400 invalid-size");
  assert.equal(await code({ sizeBytes: MAX_TAKE_BYTES + 1 }), "413 too-large");
  assert.equal(await code({ sizeBytes: MAX_TAKE_BYTES }), "ok");
  const b = await begin(s);
  assert.ok(b.ok);
  s.objects.set(b.take.key, new Uint8Array([1]));
  const f = await s.service.finalize({ userId: "u1", trackId: "t1", takeId: b.take.takeId, expectedRevision: 1 });
  assert.equal(f.ok === false && f.code, "stale-revision");
});

test("takes: undecodable media fails the take, a later finalize can succeed", async () => {
  const s = setup();
  const b = await begin(s);
  assert.ok(b.ok);
  const args = { userId: "u1", trackId: "t1", takeId: b.take.takeId };
  s.objects.set(b.take.key, new Uint8Array([9]));
  const bad = await s.service.finalize(args);
  assert.deepEqual(bad.ok === false && [bad.status, bad.code], [422, "invalid-media"]);
  assert.equal(s.takes.get(`u1/t1/${b.take.takeId}`)!.status, "failed");
  s.objects.set(b.take.key, new Uint8Array([1]));
  const good = await s.service.finalize(args);
  assert.ok(good.ok && good.take.status === "ready");
  const z = setup({ decode: async () => ({ durationSeconds: 0 }) });
  const zb = await begin(z);
  assert.ok(zb.ok);
  z.objects.set(zb.take.key, new Uint8Array([1]));
  const zr = await z.service.finalize({ userId: "u1", trackId: "t1", takeId: zb.take.takeId });
  assert.equal(zr.ok === false && zr.code, "invalid-media");
});

test("takes: cleanup keeps ready and referenced takes; track deletion removes everything", async () => {
  const s = setup();
  const [a, b, c, d] = [await begin(s), await begin(s), await begin(s), await begin(s)];
  assert.ok(a.ok && b.ok && c.ok && d.ok);
  for (const t of [a, b, c, d]) s.objects.set(t.take.key, new Uint8Array([1]));
  await s.service.finalize({ userId: "u1", trackId: "t1", takeId: a.take.takeId });
  s.referenced.add(b.take.takeId);
  const early = await s.service.cleanupAbandoned({ userId: "u1", trackId: "t1" });
  assert.deepEqual(early, { ok: true, deletedTakeIds: [] });
  const late = await s.service.cleanupAbandoned({ userId: "u1", trackId: "t1", now: new Date(Date.parse(d.take.expiresAt)).toISOString() });
  assert.ok(late.ok);
  assert.deepEqual(late.deletedTakeIds.sort(), [c.take.takeId, d.take.takeId].sort());
  assert.ok(s.objects.has(a.take.key) && s.objects.has(b.take.key) && !s.objects.has(c.take.key));
  const del = await s.service.handleTrackDeleted({ userId: "u1", trackId: "t1" });
  assert.ok(del.ok);
  assert.deepEqual(del.deletedTakeIds.sort(), [a.take.takeId, b.take.takeId].sort());
  assert.equal(s.objects.size, 0);
  assert.equal(s.takes.size, 0);
});

const event = (routeKey: string, sub: string | undefined, extra: Partial<HttpEvent> = {}): HttpEvent => ({
  routeKey, requestContext: { authorizer: { jwt: { claims: sub === undefined ? {} : { sub } } } }, ...extra,
});

test("takes routes: 401 first, 501 when unwired, and the five success shapes", async () => {
  const routes = ["POST /tracks/{trackId}/takes", "POST /tracks/{trackId}/takes/{takeId}/finalize", "GET /tracks/{trackId}/takes",
    "GET /tracks/{trackId}/takes/{takeId}/playback", "DELETE /tracks/{trackId}/takes/{takeId}"];
  const pathParameters = { trackId: "t1", takeId: "x" };
  for (const r of routes) {
    assert.equal((await handle({} as Deps, event(r, "", { pathParameters }))).statusCode, 401);
    assert.equal((await handle({} as Deps, event(r, undefined, { pathParameters }))).statusCode, 401);
    assert.equal((await handle({} as Deps, event(r, "u1", { pathParameters }))).statusCode, 501);
  }
  const s = setup();
  const deps = { takes: s.service } as Deps;
  const call = async (r: string, extra: Partial<HttpEvent> = {}, sub = "u1") => {
    const res = await handle(deps, event(r, sub, { pathParameters, ...extra }));
    return { status: res.statusCode, body: JSON.parse(res.body) };
  };
  const created = await call(routes[0]!, { body: JSON.stringify({ contentType: "audio/wav", sizeBytes: 5 }) });
  assert.equal(created.status, 201);
  assert.equal(created.body.take.status, "uploading");
  const takeId = created.body.take.takeId;
  const params = { trackId: "t1", takeId };
  const early = await call(routes[1]!, { pathParameters: params });
  assert.equal(early.status, 409);
  assert.deepEqual(Object.keys(early.body), ["message"]);
  s.objects.set(created.body.take.key, new Uint8Array([1]));
  const fin = await call(routes[1]!, { pathParameters: params });
  assert.equal(fin.status, 200);
  assert.equal(fin.body.take.status, "ready");
  assert.deepEqual((await call(routes[1]!, { pathParameters: params })).body, fin.body);
  assert.equal((await call(routes[2]!)).body.takes.length, 1);
  assert.equal(typeof (await call(routes[3]!, { pathParameters: params })).body.url, "string");
  const foreign = await call(routes[4]!, { pathParameters: params }, "u2");
  assert.equal(foreign.status, 404);
  assert.ok(!JSON.stringify(foreign.body).includes(takeId));
  const gone = await call(routes[4]!, { pathParameters: params });
  assert.equal(gone.status, 200);
  assert.equal(gone.body.take.status, "discarded");
});
