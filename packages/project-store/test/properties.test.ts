import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import { InMemoryRepository, validateLineageClosure } from "../src/index.js";
import {
  CORRELATION_ID, HASH, OWNER, PROFILE_REF, completedAttempt, completedEvent, createProject,
  derivedManifest, failedAttempt, harness, previewManifest, rawManifest, requestId, seedRunningJob, seedSucceededAssetJob, ulid,
} from "./helpers.js";

// Feature: studio-transcript-editor, Property 19: Request and Event Idempotence
test("Property 19 preserves one transition, Attempt outcome, and accepted Asset under races, conflicts, expiry, and tombstones", async () => {
  await fc.assert(fc.asyncProperty(
    fc.record({ requestReplays: fc.integer({ min: 2, max: 12 }), eventReplays: fc.integer({ min: 2, max: 12 }), assetReplays: fc.integer({ min: 2, max: 12 }), outboxReplays: fc.integer({ min: 2, max: 12 }) }),
    async ({ requestReplays, eventReplays, assetReplays, outboxReplays }) => {
      const { repository, store } = harness();
      const createResults = await Promise.all(Array.from({ length: requestReplays }, () => createProject(store)));
      assert.ok(createResults.every((result) => result.ok));
      assert.equal(createResults.filter((result) => result.ok && !result.replayed).length, 1);
      const created = createResults.find((result) => result.ok)!;
      if (!created.ok || created.value.trackId === undefined) return;

      const event = completedEvent(created.value.projectId, created.value.trackId);
      await seedRunningJob(repository, created.value.projectId, created.value.trackId);
      const eventCommand = { consumerName: "job-completion", event, expectedTrackVersion: 1,
        attemptRecord: completedAttempt(created.value.projectId, created.value.trackId), ttlEpochSeconds: 100 };
      const eventResults = await Promise.all(Array.from({ length: eventReplays }, () => store.consumeJobEvent(eventCommand)));
      assert.ok(eventResults.every((result) => result.ok));
      assert.equal(eventResults.filter((result) => result.ok && !result.replayed).length, 1);
      const changedEvent = await store.consumeJobEvent({ ...eventCommand, event: { ...event, eventType: "studio.job.failed" },
        attemptRecord: failedAttempt(created.value.projectId, created.value.trackId) });
      assert.equal(changedEvent.ok, false); if (!changedEvent.ok) assert.equal(changedEvent.error.code, "IDEMPOTENCY_CONFLICT");

      const raw = rawManifest(created.value.projectId, created.value.trackId);
      await seedSucceededAssetJob(repository, raw);
      const assetCommand = { principalSub: OWNER, correlationId: CORRELATION_ID, projectId: raw.projectId, trackId: raw.trackId,
        requestId: requestId(9), expectedProjectVersion: 1, expectedTrackVersion: 2, pointer: "raw" as const, candidate: raw };
      const assetResults = await Promise.all(Array.from({ length: assetReplays }, () => store.acceptAsset(assetCommand)));
      assert.ok(assetResults.every((result) => result.ok));
      assert.equal(assetResults.filter((result) => result.ok && !result.replayed).length, 1);
      const changedAsset = await store.acceptAsset({ ...assetCommand, candidate: { ...raw, key: "raw/changed.wav" } });
      assert.equal(changedAsset.ok, false); if (!changedAsset.ok) assert.equal(changedAsset.error.code, "IDEMPOTENCY_CONFLICT");

      const conflictingBase = { principalSub: OWNER, correlationId: CORRELATION_ID, projectId: raw.projectId, trackId: raw.trackId,
        requestId: requestId(11), expectedProjectVersion: 1, expectedTrackVersion: 3 };
      const conflictingResults = await Promise.all([
        store.commitTrackTransition({ ...conflictingBase, nextStatus: "RUNNING" }),
        store.commitTrackTransition({ ...conflictingBase, nextStatus: "FAILED" }),
      ]);
      assert.equal(conflictingResults.filter((result) => result.ok).length, 1);
      assert.equal(conflictingResults.filter((result) => !result.ok && result.error.code === "IDEMPOTENCY_CONFLICT").length, 1);

      const initialOutbox = repository.snapshot().find((item) => item.entityType === "OUTBOX")!;
      const publish = { projectId: created.value.projectId, eventId: String(initialOutbox.eventId), correlationId: CORRELATION_ID,
        publishReceiptChecksum: HASH, publishedAt: "2026-09-17T00:01:00Z", ttlEpochSeconds: 1_800_000_000 };
      const publishResults = await Promise.all(Array.from({ length: outboxReplays }, () => store.markOutboxPublished(publish)));
      assert.ok(publishResults.every((result) => result.ok));
      assert.equal(publishResults.filter((result) => result.ok && !result.replayed).length, 1);

      repository.expireTtl(101);
      const lateEventReplay = await store.consumeJobEvent(eventCommand);
      assert.ok(lateEventReplay.ok && lateEventReplay.replayed);

      const deletion = { principalSub: OWNER, correlationId: CORRELATION_ID,
        mutation: { schemaVersion: "mutation/1" as const, operation: "DELETE_PROJECT" as const, requestId: requestId(10),
          projectId: created.value.projectId, expectedProjectVersion: 1 } };
      assert.ok((await store.deleteProject(deletion)).ok);
      const afterDeleteReplay = await store.acceptAsset(assetCommand);
      assert.equal(afterDeleteReplay.ok, false); if (!afterDeleteReplay.ok) assert.equal(afterDeleteReplay.error.code, "NOT_FOUND");
      const createAfterDelete = await createProject(store);
      assert.equal(createAfterDelete.ok, false); if (!createAfterDelete.ok) assert.equal(createAfterDelete.error.code, "NOT_FOUND");

      const snapshot = repository.snapshot();
      assert.equal(snapshot.filter((item) => item.entityType === "TRACK_STATUS").length, 4);
      const attempts = snapshot.filter((item) => item.entityType === "ATTEMPT");
      assert.equal(attempts.length, 2);
      assert.equal(new Set(attempts.map((item) => String((item.payload as { jobId: string }).jobId))).size, 2);
      assert.equal(snapshot.filter((item) => item.entityType === "ASSET").length, 1);
      assert.equal(snapshot.filter((item) => item.entityType === "CONSUMED_EVENT").length, 0);
      assert.equal(snapshot.filter((item) => item.entityType === "OUTBOX").length, 5);
    },
  ), { numRuns: 100, verbose: true });
});

// Feature: studio-transcript-editor, Property 20: Optimistic Concurrency Preservation
test("Property 20 leaves every item and outbox byte-equivalent for stale Project, Track, Asset, and Event mutations", async () => {
  await fc.assert(fc.asyncProperty(
    fc.constantFrom("TRACK", "DELETE", "ASSET", "EVENT"), fc.integer({ min: 2, max: 10_000 }), fc.integer({ min: 20, max: 999_999 }),
    async (operation, staleVersion, requestOrdinal) => {
      const { repository, store } = harness();
      const created = await createProject(store); assert.ok(created.ok && created.value.trackId);
      if (!created.ok || created.value.trackId === undefined) return;
      const raw = rawManifest(created.value.projectId, created.value.trackId);
      await seedRunningJob(repository, created.value.projectId, created.value.trackId);
      const before = repository.snapshot();
      const result = operation === "DELETE"
        ? await store.deleteProject({ principalSub: OWNER, correlationId: CORRELATION_ID,
            mutation: { schemaVersion: "mutation/1", operation: "DELETE_PROJECT", requestId: requestId(requestOrdinal), projectId: created.value.projectId, expectedProjectVersion: staleVersion } })
        : operation === "ASSET"
          ? await store.acceptAsset({ principalSub: OWNER, correlationId: CORRELATION_ID, projectId: raw.projectId, trackId: raw.trackId,
              requestId: requestId(requestOrdinal), expectedProjectVersion: 1, expectedTrackVersion: staleVersion, pointer: "raw", candidate: raw })
          : operation === "EVENT"
            ? await store.consumeJobEvent({ consumerName: "job-completion", event: completedEvent(created.value.projectId, created.value.trackId),
                expectedTrackVersion: staleVersion, attemptRecord: completedAttempt(created.value.projectId, created.value.trackId), ttlEpochSeconds: 1_800_000_000 })
            : await store.commitTrackTransition({ principalSub: OWNER, correlationId: CORRELATION_ID,
                projectId: created.value.projectId, trackId: created.value.trackId, requestId: requestId(requestOrdinal),
                expectedProjectVersion: 1, expectedTrackVersion: staleVersion, nextStatus: "RUNNING" });
      assert.equal(result.ok, false); if (!result.ok) assert.equal(result.error.code, "VERSION_CONFLICT");
      assert.deepEqual(repository.snapshot(), before);
    },
  ), { numRuns: 100, verbose: true });
  await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 7 }), async (failedPosition) => {
    const repository = new InMemoryRepository();
    const seeded = Array.from({ length: 8 }, (_, index) => ({ pk: `P#${index}`, sk: "S", entityType: "SEED", payload: {}, version: 1 }));
    assert.deepEqual(await repository.execute({ checks: [], puts: seeded.map((item) => ({ item, condition: { kind: "NOT_EXISTS" as const } })) }), { ok: true });
    const before = repository.snapshot();
    const checks = seeded.slice(0, 4).map((item, index) => ({ key: { pk: item.pk, sk: item.sk }, expected: { version: index === failedPosition ? 2 : 1 } }));
    const puts = seeded.slice(4).map((item, index) => ({ item: { ...item, version: 2 }, condition: { kind: "MATCH" as const, expected: { version: index + 4 === failedPosition ? 2 : 1 } } }));
    assert.deepEqual(await repository.execute({ checks, puts }), { ok: false, reason: "CONDITION_FAILED" });
    assert.deepEqual(repository.snapshot(), before);
  }), { numRuns: 100, verbose: true });
});

// Feature: studio-transcript-editor, Property 21: Asset Lineage Closure
test("Property 21 validates repository-backed finite Raw-rooted DAGs and rejects missing, wrong-root, and cyclic lineage", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 3 }), fc.constantFrom("submitted", "component", "model", "configuration"), async (depth, provenanceMutation) => {
    const { repository, store } = harness();
    const created = await createProject(store); assert.ok(created.ok && created.value.trackId);
    if (!created.ok || created.value.trackId === undefined) return;
    const raw = rawManifest(created.value.projectId, created.value.trackId, ulid(402));
    const rawRef = { assetId: raw.assetId, version: raw.version, checksumSha256: raw.checksumSha256 };
    await seedSucceededAssetJob(repository, raw);
    assert.ok((await store.acceptAsset({ principalSub: OWNER, correlationId: CORRELATION_ID, projectId: raw.projectId, trackId: raw.trackId,
      requestId: requestId(100), expectedProjectVersion: 1, expectedTrackVersion: 1, pointer: "raw", candidate: raw })).ok);
    const nodes = [raw];
    for (let index = 0; index < depth; index += 1) {
      const candidate = derivedManifest(nodes.at(-1)!, ulid(410 + index), index === 0 ? "WORKING" : index === 1 ? "ENHANCED" : "TUNED");
      await seedSucceededAssetJob(repository, candidate);
      const result = await store.acceptAsset({ principalSub: OWNER, correlationId: CORRELATION_ID, projectId: raw.projectId, trackId: raw.trackId,
        requestId: requestId(101 + index), expectedProjectVersion: 1, expectedTrackVersion: 2 + index,
        pointer: index === 0 ? "working" : index === 1 ? "enhanced" : "tuned", candidate });
      assert.ok(result.ok);
      nodes.push(candidate);
    }
    const candidate = nodes.at(-1)!; const ancestors = nodes.slice(0, -1);
    assert.deepEqual(validateLineageClosure(candidate, ancestors, rawRef, PROFILE_REF), { ok: true });
    assert.equal(validateLineageClosure(candidate, ancestors.slice(1), rawRef, PROFILE_REF).ok, false);
    assert.equal(validateLineageClosure(candidate, ancestors, { ...rawRef, checksumSha256: "b".repeat(64) }, PROFILE_REF).ok, false);

    const wrongSourcePreview = previewManifest(nodes[1]!, ulid(540), rawRef);
    const beforePreviewRejection = repository.snapshot();
    const previewRejected = await store.acceptAsset({ principalSub: OWNER, correlationId: CORRELATION_ID,
      projectId: raw.projectId, trackId: raw.trackId, requestId: requestId(189), expectedProjectVersion: 1,
      expectedTrackVersion: 2 + depth, pointer: "workingPreview", candidate: wrongSourcePreview });
    assert.equal(previewRejected.ok, false); if (!previewRejected.ok) assert.equal(previewRejected.error.code, "ASSET_LINEAGE_INVALID");
    assert.deepEqual(repository.snapshot(), beforePreviewRejection);

    const provenanceParent = depth === 1 ? nodes[1]! : nodes[2]!;
    const provenanceKind = depth === 1 ? "ENHANCED" as const : "TUNED" as const;
    const provenancePointer = depth === 1 ? "enhanced" as const : "tuned" as const;
    const executionCandidate = derivedManifest(provenanceParent, ulid(550), provenanceKind);
    await seedSucceededAssetJob(repository, executionCandidate, {
      component: provenanceMutation === "component", model: provenanceMutation === "model", configuration: provenanceMutation === "configuration",
    });
    const submittedCandidate = provenanceMutation === "submitted" ? { ...executionCandidate,
      components: executionCandidate.components.map((value) => ({ ...value, version: "forged" })),
      lineage: executionCandidate.lineage.map((edge) => ({ ...edge, component: { ...edge.component, version: "forged" } })) } : executionCandidate;
    const beforeProvenanceRejection = repository.snapshot();
    const provenanceRejected = await store.acceptAsset({ principalSub: OWNER, correlationId: CORRELATION_ID,
      projectId: raw.projectId, trackId: raw.trackId, requestId: requestId(190), expectedProjectVersion: 1,
      expectedTrackVersion: 2 + depth, pointer: provenancePointer, candidate: submittedCandidate });
    assert.equal(provenanceRejected.ok, false); if (!provenanceRejected.ok) assert.equal(provenanceRejected.error.code, "ASSET_LINEAGE_INVALID");
    assert.deepEqual(repository.snapshot(), beforeProvenanceRejection);

    const missingParent = { assetId: ulid(999), version: 1, checksumSha256: HASH };
    const invalidCandidate = { ...derivedManifest(candidate, ulid(600), "ENHANCED"), inputs: [missingParent],
      lineage: [{ ...derivedManifest(candidate, ulid(600), "ENHANCED").lineage[0]!, parent: missingParent }] };
    const before = repository.snapshot();
    const rejected = await store.acceptAsset({ principalSub: OWNER, correlationId: CORRELATION_ID, projectId: raw.projectId, trackId: raw.trackId,
      requestId: requestId(200), expectedProjectVersion: 1, expectedTrackVersion: 2 + depth,
      pointer: "enhanced", candidate: invalidCandidate });
    assert.equal(rejected.ok, false); if (!rejected.ok) assert.equal(rejected.error.code, "ASSET_LINEAGE_INVALID");
    assert.deepEqual(repository.snapshot(), before);

    const first = derivedManifest(raw, ulid(700), "WORKING"); const second = derivedManifest(first, ulid(701), "ENHANCED");
    const firstRef = { assetId: first.assetId, version: first.version, checksumSha256: first.checksumSha256 };
    const secondRef = { assetId: second.assetId, version: second.version, checksumSha256: second.checksumSha256 };
    const cycleFirst = { ...first, inputs: [secondRef], lineage: [{ ...first.lineage[0]!, parent: secondRef }] };
    const cycleSecond = { ...second, inputs: [firstRef], lineage: [{ ...second.lineage[0]!, parent: firstRef }] };
    assert.equal(validateLineageClosure(cycleFirst, [cycleSecond], rawRef, PROFILE_REF).ok, false);

    const left = derivedManifest(raw, ulid(710), "WORKING"); const right = derivedManifest(raw, ulid(711), "WORKING");
    const leftRef = { assetId: left.assetId, version: left.version, checksumSha256: left.checksumSha256 };
    const rightRef = { assetId: right.assetId, version: right.version, checksumSha256: right.checksumSha256 };
    const mergedBase = derivedManifest(left, ulid(712), "ENHANCED");
    const merged = { ...mergedBase, inputs: [leftRef, rightRef], lineage: [
      { ...mergedBase.lineage[0]!, parent: leftRef }, { ...mergedBase.lineage[0]!, parent: rightRef },
    ] };
    assert.deepEqual(validateLineageClosure(merged, [raw, left, right], rawRef, PROFILE_REF), { ok: true });

    const branchHarness = harness();
    const branchCreated = await createProject(branchHarness.store); assert.ok(branchCreated.ok && branchCreated.value.trackId);
    if (!branchCreated.ok || branchCreated.value.trackId === undefined) return;
    const branchRaw = rawManifest(branchCreated.value.projectId, branchCreated.value.trackId, ulid(802));
    await seedSucceededAssetJob(branchHarness.repository, branchRaw);
    assert.ok((await branchHarness.store.acceptAsset({ principalSub: OWNER, correlationId: CORRELATION_ID,
      projectId: branchRaw.projectId, trackId: branchRaw.trackId, requestId: requestId(300), expectedProjectVersion: 1,
      expectedTrackVersion: 1, pointer: "raw", candidate: branchRaw })).ok);
    const branchLeft = derivedManifest(branchRaw, ulid(803), "WORKING");
    await seedSucceededAssetJob(branchHarness.repository, branchLeft);
    assert.ok((await branchHarness.store.acceptAsset({ principalSub: OWNER, correlationId: CORRELATION_ID,
      projectId: branchRaw.projectId, trackId: branchRaw.trackId, requestId: requestId(301), expectedProjectVersion: 1,
      expectedTrackVersion: 2, pointer: "working", candidate: branchLeft })).ok);
    const branchRight = derivedManifest(branchRaw, ulid(804), "WORKING");
    await seedSucceededAssetJob(branchHarness.repository, branchRight);
    assert.ok((await branchHarness.store.acceptAsset({ principalSub: OWNER, correlationId: CORRELATION_ID,
      projectId: branchRaw.projectId, trackId: branchRaw.trackId, requestId: requestId(302), expectedProjectVersion: 1,
      expectedTrackVersion: 3, pointer: "working", candidate: branchRight })).ok);
    const branchLeftRef = { assetId: branchLeft.assetId, version: branchLeft.version, checksumSha256: branchLeft.checksumSha256 };
    const branchRightRef = { assetId: branchRight.assetId, version: branchRight.version, checksumSha256: branchRight.checksumSha256 };
    const branchMergedBase = derivedManifest(branchRight, ulid(805), "ENHANCED");
    const branchMerged = { ...branchMergedBase, inputs: [branchLeftRef, branchRightRef], lineage: [
      { ...branchMergedBase.lineage[0]!, parent: branchLeftRef }, { ...branchMergedBase.lineage[0]!, parent: branchRightRef },
    ] };
    await seedSucceededAssetJob(branchHarness.repository, branchMerged);
    assert.ok((await branchHarness.store.acceptAsset({ principalSub: OWNER, correlationId: CORRELATION_ID,
      projectId: branchRaw.projectId, trackId: branchRaw.trackId, requestId: requestId(303), expectedProjectVersion: 1,
      expectedTrackVersion: 4, pointer: "enhanced", candidate: branchMerged })).ok);
  }), { numRuns: 100, verbose: true });
});
