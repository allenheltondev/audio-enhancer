import assert from "node:assert/strict";
import { test } from "node:test";
import { handle, type Deps, type HttpEvent } from "../src/app.js";
import { createTakeService, MAX_TAKE_BYTES, type Take } from "../src/takes.js";

function setup() {
  const takes = new Map<string, Take>();
  const objects = new Map<string, Uint8Array>();
  const tracks = new Map<string, { trackId: string; userId: string; revision: number; deleted?: boolean }>();
  tracks.set("u1/t1", { trackId: "t1", userId: "u1", revision: 3 });
  tracks.set("u1/gone", { trackId: "gone", userId: "u1", revision: 1, deleted: true });
  const referenced: string[] = [];
  let n = 0;
  let clock = "2024-01-01T00:00:00.000Z";
  const service = createTakeService({
    store: {
      async getTrack(u, t) { return tracks.get(`${u}/${t}`); },
      async getTake(u, t, k) { return takes.get(`${u}/${t}/${k}`); },
      async listTakes(u, t) { return [...takes.values()].filter((x) => x.userId === u && x.trackId === t); },
      async putTake(take) { takes.set(`${take.userId}/${take.trackId}/${take.takeId}`, structuredClone(take)); },
      async deleteTake(u, t, k) { takes.delete(`${u}/${t}/${k}`); },
      async referencedTakeIds() { return referenced; },
    },
    storage: {
      async presignUpload(key, ct) { return { url: `https://up/${key}`, fields: { ct } }; },
      async presignDownload(key, filename) { return `https://down/${key}?${filename}`; },
      async head(key) { const o = objects.get(key); return o ? { sizeBytes: o.byteLength } : undefined; },
      async read(key) { return objects.get(key); },
      async delete(key) { objects.delete(key); },
    },
    async decode(bytes) { if (bytes[0] !== 1) throw new Error("bad"); return { durationSeconds: 2.5 }; },
    now: () => clock,
    newId: () => `take${++n}`,
  });
  return { service, takes, objects, referenced, setNow: (v: string) => { clock = v; } };
}

const begin = (s: ReturnType<typeof setup>, userId = "u1") => s.service.beginUpload({ userId, trackId: "t1", contentType: "audio/wav", sizeBytes: 10 });

test("begin, upload, finalize, list, playback, discard", async () => {
  const s = setup();
  const b = await begin(s);
  assert.ok(b.ok);
  assert.equal(b.take.status, "uploading");
  for (const part of ["u1", "t1", b.take.takeId]) assert.ok(b.take.key.includes(part));
  assert.ok(Date.parse(b.take.expiresAt) - Date.parse(b.take.createdAt) >= 3600_000);
  assert.deepEqual(b.upload, { url: `https://up/${b.take.key}`, fields: { ct: "audio/wav" } });
  const args = { userId: "u1", trackId: "t1", takeId: b.take.takeId };
  const early = await s.service.finalize(args);
  assert.ok(!early.ok && early.status === 409 && early.code === "upload-incomplete");
  assert.ok(!(await s.service.playback(args)).ok);
  s.objects.set(b.take.key, new Uint8Array([1, 2]));
  const f = await s.service.finalize(args);
  assert.ok(f.ok && f.take.status === "ready" && f.take.durationSeconds === 2.5);
  const again = await s.service.finalize(args);
  assert.ok(again.ok);
  assert.deepEqual(again.take, f.take);
  const l = await s.service.list(args);
  assert.ok(l.ok && l.takes.length === 1);
  const p = await s.service.playback(args);
  assert.ok(p.ok && p.url.startsWith("https://down/"));
  s.referenced.push(b.take.takeId);
  const blocked = await s.service.discard(args);
  assert.ok(!blocked.ok && blocked.code === "referenced" && s.objects.has(b.take.key));
  s.referenced.length = 0;
  const d = await s.service.discard(args);
  assert.ok(d.ok && d.take.status === "discarded" && !s.objects.has(b.take.key));
  assert.ok((await s.service.discard(args)).ok);
  const gone = await s.service.finalize(args);
  assert.ok(!gone.ok && gone.status === 404);
  const l2 = await s.service.list(args);
  assert.ok(l2.ok && l2.takes.length === 0);
});

test("ownership, deletion and validation", async () => {
  const s = setup();
  for (const userId of ["u2"]) {
    const r = await s.service.beginUpload({ userId, trackId: "t1", contentType: "bad", sizeBytes: -1 });
    assert.ok(!r.ok && r.status === 404 && r.code === "not-found");
  }
  const del = await s.service.beginUpload({ userId: "u1", trackId: "gone", contentType: "audio/wav", sizeBytes: 1 });
  assert.ok(!del.ok && del.status === 404);
  const b = await begin(s);
  assert.ok(b.ok);
  const other = await s.service.playback({ userId: "u2", trackId: "t1", takeId: b.take.takeId });
  assert.ok(!other.ok && other.status === 404);
  const codes = async (contentType: string, sizeBytes: number) => {
    const r = await s.service.beginUpload({ userId: "u1", trackId: "t1", contentType, sizeBytes });
    return r.ok ? "ok" : r.code;
  };
  assert.equal(await codes("video/mp4", 5), "unsupported-type");
  assert.equal(await codes("audio/wav", MAX_TAKE_BYTES + 1), "too-large");
  assert.equal(await codes("audio/wav", 0), "invalid-size");
  assert.equal(await codes("audio/wav", MAX_TAKE_BYTES), "ok");
});

test("stale revisions", async () => {
  const s = setup();
  const stale = await s.service.beginUpload({ userId: "u1", trackId: "t1", contentType: "audio/wav", sizeBytes: 1, expectedRevision: 2 });
  assert.ok(!stale.ok && stale.status === 409 && stale.code === "stale-revision");
  const b = await s.service.beginUpload({ userId: "u1", trackId: "t1", contentType: "audio/wav", sizeBytes: 1, expectedRevision: 3 });
  assert.ok(b.ok);
  const f = await s.service.finalize({ userId: "u1", trackId: "t1", takeId: b.take.takeId, expectedRevision: 9 });
  assert.ok(!f.ok && f.code === "stale-revision");
});

test("invalid media fails the take and can be retried", async () => {
  const s = setup();
  const b = await begin(s);
  assert.ok(b.ok);
  const args = { userId: "u1", trackId: "t1", takeId: b.take.takeId };
  s.objects.set(b.take.key, new Uint8Array([9]));
  const bad = await s.service.finalize(args);
  assert.ok(!bad.ok && bad.status === 422 && bad.code === "invalid-media");
  assert.equal(s.takes.get(`u1/t1/${b.take.takeId}`)?.status, "failed");
  const notReady = await s.service.playback(args);
  assert.ok(!notReady.ok && notReady.code === "not-ready");
  s.objects.set(b.take.key, new Uint8Array([1]));
  const ok = await s.service.finalize(args);
  assert.ok(ok.ok && ok.take.status === "ready");
});

test("cleanup removes only expired unreferenced uploads; track deletion removes everything", async () => {
  const s = setup();
  const a = await begin(s);
  const r = await begin(s);
  const ready = await begin(s);
  assert.ok(a.ok && r.ok && ready.ok);
  for (const t of [a.take, r.take, ready.take]) s.objects.set(t.key, new Uint8Array([1]));
  await s.service.finalize({ userId: "u1", trackId: "t1", takeId: ready.take.takeId });
  s.referenced.push(r.take.takeId);
  const early = await s.service.cleanupAbandoned({ userId: "u1", trackId: "t1" });
  assert.ok(early.ok && early.deletedTakeIds.length === 0);
  const late = await s.service.cleanupAbandoned({ userId: "u1", trackId: "t1", now: "2024-02-01T00:00:00.000Z" });
  assert.ok(late.ok);
  assert.deepEqual(late.deletedTakeIds, [a.take.takeId]);
  assert.ok(!s.objects.has(a.take.key) && s.objects.has(r.take.key) && s.objects.has(ready.take.key));
  const all = await s.service.handleTrackDeleted({ userId: "u1", trackId: "t1" });
  assert.ok(all.ok && all.deletedTakeIds.length === 2);
  assert.equal(s.takes.size, 0);
  assert.equal(s.objects.size, 0);
});

function event(routeKey: string, sub: string | undefined, pathParameters: Record<string, string> = {}, body?: unknown): HttpEvent {
  return { routeKey, pathParameters, body: body === undefined ? undefined : JSON.stringify(body), requestContext: { authorizer: { jwt: { claims: sub === undefined ? {} : { sub } } } } } as unknown as HttpEvent;
}

test("HTTP routes", async () => {
  const s = setup();
  const deps = { takes: s.service } as unknown as Deps;
  const p = { trackId: "t1" };
  const created = await handle(deps, event("POST /tracks/{trackId}/takes", "u1", p, { contentType: "audio/wav", sizeBytes: 5 }));
  assert.equal(created.statusCode, 201);
  const { take, upload } = JSON.parse(created.body as string);
  assert.equal(take.status, "uploading");
  assert.ok(upload.url);
  const tp = { trackId: "t1", takeId: take.takeId };
  assert.equal((await handle(deps, event("POST /tracks/{trackId}/takes/{takeId}/finalize", "u1", tp))).statusCode, 409);
  s.objects.set(take.key, new Uint8Array([1]));
  assert.equal((await handle(deps, event("POST /tracks/{trackId}/takes/{takeId}/finalize", "u1", tp))).statusCode, 200);
  assert.equal(JSON.parse((await handle(deps, event("GET /tracks/{trackId}/takes", "u1", p))).body as string).takes.length, 1);
  assert.equal(JSON.parse((await handle(deps, event("GET /tracks/{trackId}/takes/{takeId}/playback", "u1", tp))).body as string).take.status, "ready");
  const foreign = await handle(deps, event("GET /tracks/{trackId}/takes/{takeId}/playback", "u2", tp));
  assert.equal(foreign.statusCode, 404);
  assert.ok(!(foreign.body as string).includes(take.takeId));
  assert.equal(JSON.parse((await handle(deps, event("DELETE /tracks/{trackId}/takes/{takeId}", "u1", tp))).body as string).take.status, "discarded");
  assert.equal((await handle(deps, event("GET /tracks/{trackId}/takes", "", p))).statusCode, 401);
  assert.equal((await handle({} as Deps, event("GET /tracks/{trackId}/takes", undefined, p))).statusCode, 401);
  assert.equal((await handle({} as Deps, event("GET /tracks/{trackId}/takes", "u1", p))).statusCode, 501);
});
