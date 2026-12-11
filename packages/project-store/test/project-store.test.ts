import assert from "node:assert/strict";
import test from "node:test";
import { OutboxRecordSchema } from "@studio/contracts";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DynamoDbRepository, assetKey, keyString, projectKey, validateLineageClosure } from "../src/index.js";
import {
  CORRELATION_ID, HASH, OTHER_OWNER, OWNER, PROFILE_REF, completedAttempt, completedEvent,
  createProject, derivedManifest, harness, rawManifest, requestId, seedRunningJob, seedSucceededAssetJob, ulid,
} from "./helpers.js";

test("createProject atomically creates the single-track aggregate and replays the recorded outcome", async () => {
  const { repository, store } = harness();
  const first = await createProject(store);
  assert.equal(first.ok, true);
  if (!first.ok) return;
  assert.equal(first.replayed, false);
  assert.equal(first.value.kind, "PROJECT_CREATED");
  assert.equal(repository.snapshot().length, 5);
  assert.deepEqual((await createProject(store)), { ...first, replayed: true });
  assert.equal(repository.snapshot().length, 5);
  assert.ok(repository.snapshot().every((item) => "pk" in item && "sk" in item));
});

test("authorization is owner-safe, track routing is single-track, and delete tombstones immediately", async () => {
  const { store } = harness();
  const created = await createProject(store);
  assert.ok(created.ok && created.value.trackId);
  if (!created.ok || created.value.trackId === undefined) return;
  const projectId = created.value.projectId; const trackId = created.value.trackId;
  const crossOwner = await store.resolveInitialTrack({ principalSub: OTHER_OWNER, correlationId: CORRELATION_ID, projectId, requestedTrackId: ulid(777) });
  assert.equal(crossOwner.ok, false); if (!crossOwner.ok) assert.equal(crossOwner.error.code, "NOT_FOUND");
  const wrongTrack = await store.resolveInitialTrack({ principalSub: OWNER, correlationId: CORRELATION_ID, projectId, requestedTrackId: ulid(777) });
  assert.equal(wrongTrack.ok, false); if (!wrongTrack.ok) assert.equal(wrongTrack.error.code, "V1_MULTITRACK_UNSUPPORTED");
  const command = { principalSub: OWNER, correlationId: CORRELATION_ID,
    mutation: { schemaVersion: "mutation/1" as const, operation: "DELETE_PROJECT" as const, requestId: requestId(2), projectId, expectedProjectVersion: 1 } };
  const deleted = await store.deleteProject(command);
  assert.ok(deleted.ok && !deleted.replayed && deleted.value.kind === "PROJECT_DELETED");
  const replay = await store.deleteProject(command);
  assert.ok(replay.ok && replay.replayed);
  const get = await store.getProject(OWNER, CORRELATION_ID, projectId);
  assert.equal(get.ok, false); if (!get.ok) assert.equal(get.error.code, "NOT_FOUND");
});

test("track transitions append status/outbox atomically, reject stale versions, and publish outbox idempotently", async () => {
  const { repository, store } = harness();
  const created = await createProject(store); assert.ok(created.ok && created.value.trackId);
  if (!created.ok || created.value.trackId === undefined) return;
  const base = { principalSub: OWNER, correlationId: CORRELATION_ID, projectId: created.value.projectId,
    trackId: created.value.trackId, requestId: requestId(3), expectedProjectVersion: 1, expectedTrackVersion: 1, nextStatus: "REQUESTED" as const };
  const before = repository.snapshot();
  const stale = await store.commitTrackTransition({ ...base, expectedTrackVersion: 2 });
  assert.equal(stale.ok, false); if (!stale.ok) assert.equal(stale.error.code, "VERSION_CONFLICT");
  assert.deepEqual(repository.snapshot(), before);
  const committed = await store.commitTrackTransition(base); assert.ok(committed.ok && !committed.replayed);
  const replay = await store.commitTrackTransition(base); assert.ok(replay.ok && replay.replayed);
  const outboxItem = repository.snapshot().find((value) => value.entityType === "OUTBOX" && OutboxRecordSchema.parse(value.payload).eventType === "studio.track.status-changed");
  assert.ok(outboxItem);
  const outbox = OutboxRecordSchema.parse(outboxItem.payload);
  const published = await store.markOutboxPublished({ projectId: outbox.projectId, eventId: outbox.eventId,
    correlationId: CORRELATION_ID, publishReceiptChecksum: HASH, publishedAt: "2026-09-17T00:01:00Z", ttlEpochSeconds: 1_800_000_000 });
  assert.ok(published.ok && !published.replayed);
  const publishedAgain = await store.markOutboxPublished({ projectId: outbox.projectId, eventId: outbox.eventId,
    correlationId: CORRELATION_ID, publishReceiptChecksum: HASH, publishedAt: "2026-09-17T00:02:00Z", ttlEpochSeconds: 1_800_000_100 });
  assert.ok(publishedAgain.ok && publishedAgain.replayed);
  const physical = repository.snapshot().find((value) => keyString(value) === keyString(outboxItem));
  assert.equal(physical?.ttl, 1_800_000_000);
});

test("Job Event consumption writes one attempt and one transition across duplicate delivery", async () => {
  const { repository, store } = harness();
  const created = await createProject(store); assert.ok(created.ok && created.value.trackId);
  if (!created.ok || created.value.trackId === undefined) return;
  const event = completedEvent(created.value.projectId, created.value.trackId);
  await seedRunningJob(repository, created.value.projectId, created.value.trackId);
  const command = { consumerName: "job-completion", event, expectedTrackVersion: 1,
    attemptRecord: completedAttempt(created.value.projectId, created.value.trackId), ttlEpochSeconds: 1_800_000_000 };
  const first = await store.consumeJobEvent(command); assert.ok(first.ok && !first.replayed);
  const replay = await store.consumeJobEvent(command); assert.ok(replay.ok && replay.replayed);
  assert.equal(repository.snapshot().filter((value) => value.entityType === "ATTEMPT").length, 1);
  assert.equal(repository.snapshot().filter((value) => value.entityType === "CONSUMED_EVENT").length, 1);
});

test("asset acceptance validates a finite Raw-rooted lineage and conditions direct parents", async () => {
  const { repository, store } = harness();
  const created = await createProject(store); assert.ok(created.ok && created.value.trackId);
  if (!created.ok || created.value.trackId === undefined) return;
  const raw = rawManifest(created.value.projectId, created.value.trackId);
  await seedSucceededAssetJob(repository, raw);
  const rawRef = { assetId: raw.assetId, version: raw.version, checksumSha256: raw.checksumSha256 };
  const acceptedRaw = await store.acceptAsset({ principalSub: OWNER, correlationId: CORRELATION_ID,
    projectId: raw.projectId, trackId: raw.trackId, requestId: requestId(4), expectedProjectVersion: 1,
    expectedTrackVersion: 1, pointer: "raw", candidate: raw });
  assert.ok(acceptedRaw.ok);
  const working = derivedManifest(raw, ulid(91));
  await seedSucceededAssetJob(repository, working);
  const closure = validateLineageClosure(working, [raw], rawRef, PROFILE_REF);
  assert.deepEqual(closure, { ok: true });
  const acceptedWorking = await store.acceptAsset({ principalSub: OWNER, correlationId: CORRELATION_ID,
    projectId: raw.projectId, trackId: raw.trackId, requestId: requestId(5), expectedProjectVersion: 1,
    expectedTrackVersion: 2, pointer: "working", candidate: working });
  assert.ok(acceptedWorking.ok);
  assert.ok(repository.snapshot().some((value) => keyString(value) === keyString(assetKey(raw.projectId, raw.trackId, working.assetId, 1))));
  const project = repository.snapshot().find((value) => keyString(value) === keyString(projectKey(raw.projectId)));
  assert.equal(project?.state, "AWAITING_UPLOAD");
});

test("tombstones block every prior request replay and redact the exact delete replay", async () => {
  const { store } = harness();
  const created = await createProject(store); assert.ok(created.ok && created.value.trackId);
  if (!created.ok || created.value.trackId === undefined) return;
  const transition = { principalSub: OWNER, correlationId: CORRELATION_ID, projectId: created.value.projectId,
    trackId: created.value.trackId, requestId: requestId(20), expectedProjectVersion: 1, expectedTrackVersion: 1, nextStatus: "REQUESTED" as const };
  assert.ok((await store.commitTrackTransition(transition)).ok);
  const deletion = { principalSub: OWNER, correlationId: CORRELATION_ID,
    mutation: { schemaVersion: "mutation/1" as const, operation: "DELETE_PROJECT" as const, requestId: requestId(21),
      projectId: created.value.projectId, expectedProjectVersion: 1 } };
  const deleted = await store.deleteProject(deletion); assert.ok(deleted.ok);
  if (deleted.ok) assert.deepEqual(Object.keys(deleted.value).sort(), ["kind", "occurredAt", "statusCode"]);
  const oldReplay = await store.commitTrackTransition(transition);
  assert.equal(oldReplay.ok, false); if (!oldReplay.ok) assert.equal(oldReplay.error.code, "NOT_FOUND");
  const deleteReplay = await store.deleteProject(deletion);
  assert.ok(deleteReplay.ok && deleteReplay.replayed);
  if (deleteReplay.ok) assert.deepEqual(Object.keys(deleteReplay.value).sort(), ["kind", "occurredAt", "statusCode"]);
  const createReplay = await createProject(store);
  assert.equal(createReplay.ok, false); if (!createReplay.ok) assert.equal(createReplay.error.code, "NOT_FOUND");
});

test("Asset pointer semantics and complete immutable replay hashes reject changed inputs", async () => {
  const { repository, store } = harness();
  const created = await createProject(store); assert.ok(created.ok && created.value.trackId);
  if (!created.ok || created.value.trackId === undefined) return;
  const raw = rawManifest(created.value.projectId, created.value.trackId);
  const mismatched = await store.acceptAsset({ principalSub: OWNER, correlationId: CORRELATION_ID,
    projectId: raw.projectId, trackId: raw.trackId, requestId: requestId(30), expectedProjectVersion: 1,
    expectedTrackVersion: 1, pointer: "working", candidate: raw });
  assert.equal(mismatched.ok, false); if (!mismatched.ok) assert.equal(mismatched.error.code, "ASSET_LINEAGE_INVALID");
  const command = { principalSub: OWNER, correlationId: CORRELATION_ID, projectId: raw.projectId, trackId: raw.trackId,
    requestId: requestId(31), expectedProjectVersion: 1, expectedTrackVersion: 1, pointer: "raw" as const, candidate: raw };
  await seedSucceededAssetJob(repository, raw);
  assert.ok((await store.acceptAsset(command)).ok);
  const changed = await store.acceptAsset({ ...command, candidate: { ...raw, key: "raw/changed.wav" } });
  assert.equal(changed.ok, false); if (!changed.ok) assert.equal(changed.error.code, "IDEMPOTENCY_CONFLICT");
  assert.equal(repository.snapshot().filter((item) => item.entityType === "ASSET").length, 1);
});

test("event status is derived, changed event inputs conflict, and durable Attempt survives marker TTL", async () => {
  const { repository, store } = harness();
  const created = await createProject(store); assert.ok(created.ok && created.value.trackId);
  if (!created.ok || created.value.trackId === undefined) return;
  const event = completedEvent(created.value.projectId, created.value.trackId, ulid(850));
  await seedRunningJob(repository, created.value.projectId, created.value.trackId);
  const command = { consumerName: "job-completion", event, expectedTrackVersion: 1,
    attemptRecord: completedAttempt(created.value.projectId, created.value.trackId), ttlEpochSeconds: 100 };
  const first = await store.consumeJobEvent(command); assert.ok(first.ok && !first.replayed);
  const changedEvent = { ...event, eventType: "studio.job.failed" as const };
  const changed = await store.consumeJobEvent({ ...command, event: changedEvent,
    attemptRecord: { ...completedAttempt(created.value.projectId, created.value.trackId), state: "FAILED" as const,
      stableError: { code: "ASYNC_PROVIDER_FAILED" as const, message: "The asynchronous provider job failed.", correlationId: CORRELATION_ID,
        type: "TERMINAL_DEPENDENCY" as const, component: { name: "worker", version: "1" }, jobId: event.jobId, attempt: 1 } } });
  assert.equal(changed.ok, false); if (!changed.ok) assert.equal(changed.error.code, "IDEMPOTENCY_CONFLICT");
  repository.expireTtl(101);
  assert.equal(repository.snapshot().filter((item) => item.entityType === "CONSUMED_EVENT").length, 0);
  const lateReplay = await store.consumeJobEvent(command);
  assert.ok(lateReplay.ok && lateReplay.replayed);
  assert.equal(repository.snapshot().filter((item) => item.entityType === "ATTEMPT").length, 1);
});

test("DynamoDB adapter compiles lowercase physical keys and distinguishes conditional from retryable cancellation", async () => {
  const sent: Array<{ input?: { TransactItems?: Array<{ Put?: { Item?: Record<string, unknown>; ConditionExpression?: string } }> } }> = [];
  const client = { send: async (command: { input?: { TransactItems?: Array<{ Put?: { Item?: Record<string, unknown>; ConditionExpression?: string } }> } }) => { sent.push(command); return {}; } } as unknown as DynamoDBDocumentClient;
  const repository = new DynamoDbRepository("shared-table", client);
  const result = await repository.execute({ checks: [], puts: [{ item: { pk: "PROJECT#1", sk: "META", entityType: "TEST", payload: {} }, condition: { kind: "NOT_EXISTS" } }] });
  assert.deepEqual(result, { ok: true });
  assert.equal(sent[0]?.input?.TransactItems?.[0]?.Put?.Item?.pk, "PROJECT#1");
  assert.match(sent[0]?.input?.TransactItems?.[0]?.Put?.ConditionExpression ?? "", /attribute_not_exists\(pk\)/u);

  const cancellation = (reasons?: readonly { Code?: string }[]) => Object.assign(new Error("redacted"), {
    name: "TransactionCanceledException", ...(reasons === undefined ? {} : { CancellationReasons: reasons }),
  });
  const conditionalClient = { send: async () => { throw cancellation([{ Code: "ConditionalCheckFailed" }]); } } as unknown as DynamoDBDocumentClient;
  const retryableClient = { send: async () => { throw cancellation(); } } as unknown as DynamoDBDocumentClient;
  const plan = { checks: [], puts: [{ item: { pk: "A", sk: "B", entityType: "TEST", payload: {} }, condition: { kind: "NOT_EXISTS" as const } }] };
  assert.deepEqual(await new DynamoDbRepository("shared-table", conditionalClient).execute(plan), { ok: false, reason: "CONDITION_FAILED" });
  assert.deepEqual(await new DynamoDbRepository("shared-table", retryableClient).execute(plan), { ok: false, reason: "RETRYABLE" });
});
