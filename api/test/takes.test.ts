import assert from "node:assert/strict";
import { test } from "node:test";
import { handle, type Deps, type HttpEvent } from "../src/app.js";
import { createTakeService, MAX_TAKE_BYTES, type Take, type TakeDeps } from "../src/takes.js";

function setup() {
  const takes = new Map<string, Take>();
  const objects = new Map<string, Uint8Array>();
  const tracks = new Map<string, { trackId: string; userId: string; revision: number; deleted?: boolean }>([
    ["u1/t1", { trackId: "t1", userId: "u1", revision: 3 }],
    ["u1/gone", { trackId: "gone", userId: "u1", revision: 1, deleted: true }],
  ]);
  const referenced = new Set<string>();
  let n = 0, clock = Date.parse("2024-01-01T00:00:00Z"), decodeOk = true;
  const deps: TakeDeps = {
    store: {
      getTrack: async (u, t) => tracks.get(`${u}/${t}`),
      getTake: async (u, t, id) => takes.get(`${u}/${t}/${id}`),
      listTakes: async (u, t) => [...takes.values()].filter((x) => x.userId === u && x.trackId === t),
      putTake: async (t) => { takes.set(`${t.userId}/${t.trackId}/${t.takeId}`, structuredClone(t)); },
      deleteTake: async (u, t, id) => { takes.delete(`${u}/${t}/${id}`); },
      referencedTakeIds: async () => [...referenced],
    },
    storage: {
      presignUpload: async (key) => ({ url: `https://up/${key}`, fields: { k: key } }),
      presignDownload: async (key) => `https://down/${key}`,
      head: async (k) => (objects.has(k) ? { sizeBytes: objects.get(k)!.length } : undefined),
      read: async (k) => objects.get(k),
      delete: async (k) => { objects.delete(k); },
    },
    decode: async () => { if (!decodeOk) throw new Error("bad"); return { durationSeconds: 2.5 }; },
    now: () => new Date(clock).toISOString(),
    newId: () => `take${++n}`,
  };
  return { svc: createTakeService(deps), takes, objects, referenced, tick: (ms: number) => { clock += ms; }, setDecode: (v: boolean) => { decodeOk = v; } };
}
const base = { userId: "u1", trackId: "t1" };
const begin = (s: ReturnType<typeof setup>) => s.svc.beginUpload({ ...base, contentType: "audio/wav", sizeBytes: 10 }) as any;

test("begin, finalize, duplicate finalize, list, playback", async () => {
  const s = setup();
  const b = await begin(s);
  assert.equal(b.ok, true);
  assert.equal(b.take.status, "uploading");
  for (const part of ["u1", "t1", b.take.takeId]) assert.ok(b.take.key.includes(part));
  assert.ok(Date.parse(b.take.expiresAt) - Date.parse(b.take.createdAt) >= 3600_000);
  const id = b.take.takeId;
  assert.deepEqual(await s.svc.finalize({ ...base, takeId: id }), { ok: false, status: 409, code: "upload-incomplete", message: "The upload has not arrived yet." });
  assert.equal((await s.svc.playback({ ...base, takeId: id }) as any).status, 409);
  s.objects.set(b.take.key, new Uint8Array(10));
  const f1 = await s.svc.finalize({ ...base, takeId: id }) as any;
  assert.equal(f1.take.status, "ready");
  assert.equal(f1.take.durationSeconds, 2.5);
  assert.deepEqual(await s.svc.finalize({ ...base, takeId: id }), f1);
  assert.equal(((await s.svc.list(base)) as any).takes.length, 1);
  assert.equal(((await s.svc.playback({ ...base, takeId: id })) as any).url, `https://down/${b.take.key}`);
});

test("ownership and absence are 404; validation comes after", async () => {
  const s = setup();
  const b = await begin(s);
  for (const r of [
    await s.svc.beginUpload({ userId: "u2", trackId: "t1", contentType: "bogus", sizeBytes: -1 }),
    await s.svc.beginUpload({ userId: "u1", trackId: "gone", contentType: "audio/wav", sizeBytes: 1 }),
    await s.svc.finalize({ userId: "u2", trackId: "t1", takeId: b.take.takeId }),
    await s.svc.playback({ userId: "u2", trackId: "t1", takeId: b.take.takeId }),
    await s.svc.discard({ userId: "u2", trackId: "t1", takeId: b.take.takeId }),
    await s.svc.list({ userId: "u2", trackId: "t1" }),
    await s.svc.finalize({ ...base, takeId: "nope" }),
  ]) assert.ok(!r.ok && r.status === 404 && r.code === "not-found");
});

test("validation and stale revision", async () => {
  const s = setup();
  const r = (contentType: string, sizeBytes: number, expectedRevision?: number) => s.svc.beginUpload({ ...base, contentType, sizeBytes, expectedRevision }) as any;
  assert.equal((await r("text/plain", 1)).code, "unsupported-type");
  assert.equal((await r("audio/wav", MAX_TAKE_BYTES + 1)).code, "too-large");
  assert.equal((await r("audio/wav", 0)).code, "invalid-size");
  assert.equal((await r("audio/wav", 1, 2)).code, "stale-revision");
  assert.equal((await r("audio/wav", 1, 3)).ok, true);
  const b = await begin(s);
  assert.equal(((await s.svc.finalize({ ...base, takeId: b.take.takeId, expectedRevision: 9 })) as any).code, "stale-revision");
});

test("invalid media fails the take, and a later finalize can succeed", async () => {
  const s = setup();
  const b = await begin(s);
  s.objects.set(b.take.key, new Uint8Array(10));
  s.setDecode(false);
  assert.equal(((await s.svc.finalize({ ...base, takeId: b.take.takeId })) as any).code, "invalid-media");
  assert.equal(s.takes.get(`u1/t1/${b.take.takeId}`)!.status, "failed");
  s.setDecode(true);
  assert.equal(((await s.svc.finalize({ ...base, takeId: b.take.takeId })) as any).take.status, "ready");
});

test("discard: referenced refused, idempotent, then gone", async () => {
  const s = setup();
  const b = await begin(s);
  s.objects.set(b.take.key, new Uint8Array(10));
  await s.svc.finalize({ ...base, takeId: b.take.takeId });
  s.referenced.add(b.take.takeId);
  assert.equal(((await s.svc.discard({ ...base, takeId: b.take.takeId })) as any).code, "referenced");
  assert.ok(s.objects.has(b.take.key));
  s.referenced.clear();
  assert.equal(((await s.svc.discard({ ...base, takeId: b.take.takeId })) as any).take.status, "discarded");
  assert.equal(((await s.svc.discard({ ...base, takeId: b.take.takeId })) as any).take.status, "discarded");
  assert.ok(!s.objects.has(b.take.key));
  assert.equal(((await s.svc.playback({ ...base, takeId: b.take.takeId })) as any).status, 404);
  assert.equal(((await s.svc.finalize({ ...base, takeId: b.take.takeId })) as any).status, 404);
  assert.equal(((await s.svc.list(base)) as any).takes.length, 0);
});

test("cleanup removes only expired unreferenced uploading/failed takes; track deletion removes all", async () => {
  const s = setup();
  const a = await begin(s), ready = await begin(s), ref = await begin(s);
  for (const t of [a, ready, ref]) s.objects.set(t.take.key, new Uint8Array(10));
  await s.svc.finalize({ ...base, takeId: ready.take.takeId });
  s.referenced.add(ref.take.takeId);
  assert.deepEqual(((await s.svc.cleanupAbandoned(base)) as any).deletedTakeIds, []);
  s.tick(25 * 3600_000);
  const c = (await s.svc.cleanupAbandoned(base)) as any;
  assert.deepEqual(c.deletedTakeIds, [a.take.takeId]);
  assert.ok(!s.objects.has(a.take.key) && s.objects.has(ready.take.key) && s.objects.has(ref.take.key));
  const d = (await s.svc.handleTrackDeleted(base)) as any;
  assert.deepEqual(d.deletedTakeIds.sort(), [ready.take.takeId, ref.take.takeId].sort());
  assert.equal(s.objects.size, 0);
  assert.equal(s.takes.size, 0);
});

const event = (routeKey: string, sub: string | undefined, pathParameters: Record<string, string>, body?: unknown): HttpEvent => ({
  routeKey, pathParameters, body: body === undefined ? undefined : JSON.stringify(body),
  requestContext: { authorizer: { jwt: { claims: sub === undefined ? {} : { sub } } } },
});

test("HTTP routes", async () => {
  const s = setup();
  const deps = { takes: s.svc } as unknown as Deps;
  const created = await handle(deps, event("POST /tracks/{trackId}/takes", "u1", { trackId: "t1" }, { contentType: "audio/wav", sizeBytes: 10 }));
  assert.equal(created.statusCode, 201);
  const { take, upload } = JSON.parse(created.body);
  assert.equal(take.status, "uploading");
  assert.ok(upload.url);
  const p = { trackId: "t1", takeId: take.takeId };
  assert.equal((await handle(deps, event("POST /tracks/{trackId}/takes/{takeId}/finalize", "u1", p))).statusCode, 409);
  s.objects.set(take.key, new Uint8Array(10));
  const fin = await handle(deps, event("POST /tracks/{trackId}/takes/{takeId}/finalize", "u1", p, { expectedRevision: 3 }));
  assert.equal(fin.statusCode, 200);
  assert.equal(JSON.parse(fin.body).take.status, "ready");
  assert.equal(JSON.parse((await handle(deps, event("GET /tracks/{trackId}/takes", "u1", p))).body).takes.length, 1);
  assert.equal(typeof JSON.parse((await handle(deps, event("GET /tracks/{trackId}/takes/{takeId}/playback", "u1", p))).body).url, "string");
  const other = await handle(deps, event("DELETE /tracks/{trackId}/takes/{takeId}", "u2", p));
  assert.equal(other.statusCode, 404);
  assert.ok(!other.body.includes(take.takeId));
  const del = await handle(deps, event("DELETE /tracks/{trackId}/takes/{takeId}", "u1", p));
  assert.equal(del.statusCode, 200);
  assert.equal(JSON.parse(del.body).take.status, "discarded");
});

test("HTTP: 401 without sub, 501 without service", async () => {
  const s = setup();
  for (const route of ["POST /tracks/{trackId}/takes", "GET /tracks/{trackId}/takes", "DELETE /tracks/{trackId}/takes/{takeId}"]) {
    assert.equal((await handle({ takes: s.svc } as unknown as Deps, event(route, "", { trackId: "t1", takeId: "x" }))).statusCode, 401);
    assert.equal((await handle({} as Deps, event(route, undefined, { trackId: "t1", takeId: "x" }))).statusCode, 401);
    assert.equal((await handle({} as Deps, event(route, "u1", { trackId: "t1", takeId: "x" }))).statusCode, 501);
  }
});
