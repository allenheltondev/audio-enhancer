import type { AssetManifest, AttemptRecord, JobEvent, JobRecord, StableErrorRecord, VersionedRef } from "@studio/contracts";
import { InMemoryRepository, ProjectStore, attemptProvenanceChecksum, jobKey, jobProvenanceChecksum } from "../src/index.js";

export const HASH = "a".repeat(64);
export const OTHER_HASH = "b".repeat(64);
export const JOB_ID = "a".repeat(52);
export const OWNER = "owner-subject";
export const OTHER_OWNER = "other-owner";
export const CORRELATION_ID = "00000000-0000-4000-8000-000000000001";
export const PROFILE_REF: VersionedRef = { id: "studio-v1", version: 1, checksumSha256: HASH };
export const CONFIG_REF: VersionedRef = { id: "canonical-media", version: 1, checksumSha256: HASH };

export function ulid(value: number): string { return String(value).padStart(26, "0"); }
export function requestId(value: number): string { return `00000000-0000-4000-8000-${String(value).padStart(12, "0")}`; }
export function jobIdFor(value: number): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let remaining = Math.max(0, Math.trunc(value)); let suffix = "";
  do { suffix = alphabet[remaining % 32]! + suffix; remaining = Math.floor(remaining / 32); } while (remaining > 0);
  return suffix.padStart(52, "a");
}

export function harness() {
  let next = 1;
  const repository = new InMemoryRepository();
  const store = new ProjectStore({ repository, profileRef: PROFILE_REF, nextUlid: () => ulid(next++), now: () => "2026-09-17T00:00:00Z" });
  return { repository, store };
}

export async function createProject(store: ProjectStore, id = requestId(1)) {
  return store.createProject({ principalSub: OWNER, correlationId: CORRELATION_ID,
    mutation: { schemaVersion: "mutation/1", operation: "CREATE_PROJECT", requestId: id, expectedProjectVersion: null } });
}

export function rawManifest(projectId: string, trackId: string, assetId = ulid(90)): AssetManifest {
  return {
    application: "studio", schemaVersion: "asset-manifest/1", projectId, trackId, ownerSub: OWNER,
    assetId, version: 1, kind: "RAW", state: "ACCEPTED", bucket: "studio-media", key: `raw/${assetId}.wav`,
    checksumSha256: HASH, byteLength: 132_344, s3VersionId: "fixture-version-1", media: { container: "WAV", codec: "PCM", channels: 1,
      sampleRateHz: 44_100, bitDepth: 24, sampleCount: 44_100, duration: { numerator: 44_100, denominator: 44_100 } },
    inputs: [], profileRef: PROFILE_REF, jobId: jobIdFor(Number(assetId.slice(-6))), correlationId: CORRELATION_ID,
    components: [{ name: "worker", version: "1", imageDigest: HASH }], models: [], configurations: [CONFIG_REF], lineage: [],
    costRefs: [], createdAt: "2026-09-17T00:00:00Z", acceptedAt: "2026-09-17T00:00:00Z",
  };
}

export function derivedManifest(parent: AssetManifest, assetId: string, kind: "WORKING" | "ENHANCED" | "TUNED" = "WORKING"): AssetManifest {
  const parentRef = { assetId: parent.assetId, version: parent.version, checksumSha256: parent.checksumSha256 };
  return {
    ...parent, assetId, jobId: jobIdFor(Number(assetId.slice(-6))), kind, key: `enhanced/${assetId}.wav`, checksumSha256: assetId.endsWith("1") ? OTHER_HASH : HASH,
    inputs: [parentRef], models: kind === "ENHANCED" || kind === "TUNED" ? [{ id: "resemble-enhance", version: "1", artifactSha256: HASH }] : [],
    lineage: [{ parent: parentRef, relation: "DERIVED_FROM",
      component: { name: "worker", version: "1", imageDigest: HASH }, configurations: [CONFIG_REF], correlationId: CORRELATION_ID }],
  };
}

export function completedEvent(projectId: string, trackId: string, eventId = ulid(80)): JobEvent {
  return { schemaVersion: "job-event/1", eventId, eventType: "studio.job.completed", occurredAt: "2026-09-17T00:00:00Z",
    correlationId: CORRELATION_ID, projectId, trackId, aggregateType: "JOB", aggregateId: JOB_ID,
    jobId: JOB_ID, attempt: 1, aggregateVersion: 1, statusSequence: 1 };
}
export function completedAttempt(projectId: string, trackId: string): AttemptRecord {
  return { application: "studio", schemaVersion: "studio-attempt/1", projectId, trackId, createdAt: "2026-09-17T00:00:00Z",
    jobId: JOB_ID, attempt: 1, immutableInputHash: HASH, state: "SUCCEEDED", startedAt: "2026-09-17T00:00:00Z",
    completedAt: "2026-09-17T00:00:00Z", componentProvenance: [{ name: "worker", version: "1", imageDigest: HASH }],
    modelProvenance: [], candidateRefs: [], retryDecision: "NONE", correlationId: CORRELATION_ID };
}
export function failedAttempt(projectId: string, trackId: string): AttemptRecord {
  const stableError: StableErrorRecord = { code: "ASYNC_PROVIDER_FAILED", message: "The asynchronous provider job failed.",
    correlationId: CORRELATION_ID, type: "TERMINAL_DEPENDENCY", component: { name: "worker", version: "1" }, jobId: JOB_ID, attempt: 1 };
  return { ...completedAttempt(projectId, trackId), state: "FAILED", stableError };
}

export async function seedRunningJob(repository: InMemoryRepository, projectId: string, trackId: string): Promise<JobRecord> {
  const job: JobRecord = { application: "studio", schemaVersion: "studio-job/1", projectId, trackId, ownerSub: OWNER,
    createdAt: "2026-09-17T00:00:00Z", version: 1, jobId: JOB_ID, jobType: "TRANSCRIBE", immutableInputHash: HASH,
    inputs: [{ kind: "ASSET", asset: { assetId: ulid(89), version: 1, checksumSha256: HASH }, configurationRefs: [CONFIG_REF] }],
    profileRef: PROFILE_REF, operationConfigurationRef: CONFIG_REF, state: "RUNNING", timeoutAt: "2026-09-17T01:00:00Z",
    latestAttempt: 0, correlationId: CORRELATION_ID };
  const key = jobKey(projectId, trackId, JOB_ID);
  const result = await repository.execute({ checks: [], puts: [{ item: { ...key, entityType: "JOB", payload: job,
    version: 1, state: "RUNNING", immutableInputHash: HASH, provenanceChecksum: jobProvenanceChecksum(job) }, condition: { kind: "NOT_EXISTS" } }] });
  assertExecution(result);
  return job;
}
function assertExecution(result: { ok: boolean }): asserts result is { ok: true } {
  if (!result.ok) throw new Error("fixture Job could not be persisted");
}

export async function seedSucceededAssetJob(repository: InMemoryRepository, candidate: AssetManifest, extras: { component?: boolean; model?: boolean; configuration?: boolean } = {}): Promise<void> {
  const jobInputs = candidate.inputs.length > 0 ? candidate.inputs : [{ assetId: candidate.assetId, version: candidate.version, checksumSha256: candidate.checksumSha256 }];
  const extraConfiguration: VersionedRef = { id: "extra-configuration", version: 1, checksumSha256: OTHER_HASH };
  const job: JobRecord = { application: "studio", schemaVersion: "studio-job/1", projectId: candidate.projectId,
    trackId: candidate.trackId, ownerSub: OWNER, createdAt: "2026-09-17T00:00:00Z", version: 1, jobId: candidate.jobId,
    jobType: candidate.kind === "RAW" ? "VERIFY_UPLOAD"
      : candidate.kind === "WORKING" ? "CANONICALIZE"
      : candidate.kind === "TRANSCRIPTION" ? "TRANSCRIBE"
        : candidate.kind === "ENHANCED" ? "ENHANCE"
          : candidate.kind === "TUNED" ? "TUNE"
            : candidate.kind === "PREVIEW" || candidate.kind === "WAVEFORM" ? "BUILD_PROXY" : "EXPORT",
    immutableInputHash: HASH,
    inputs: candidate.kind === "RAW" ? [{ kind: "UPLOAD" as const, uploadId: ulid(88), uploadVersion: 1,
      declarationChecksumSha256: HASH, object: { bucket: candidate.bucket, key: candidate.key,
        versionId: candidate.s3VersionId!, checksumSha256: candidate.checksumSha256, byteLength: candidate.byteLength, contentType: "audio/wav" as const },
      configurationRefs: extras.configuration ? [CONFIG_REF, extraConfiguration] : [CONFIG_REF] }]
      : jobInputs.map((asset) => ({ kind: "ASSET" as const, asset, configurationRefs: extras.configuration ? [CONFIG_REF, extraConfiguration] : [CONFIG_REF] })), profileRef: PROFILE_REF,
    operationConfigurationRef: CONFIG_REF, state: "SUCCEEDED", timeoutAt: "2026-09-17T01:00:00Z", latestAttempt: 1,
    outcome: { status: "SUCCEEDED", checksumSha256: candidate.checksumSha256 }, correlationId: CORRELATION_ID };
  const attempt: AttemptRecord = { application: "studio", schemaVersion: "studio-attempt/1", projectId: candidate.projectId,
    trackId: candidate.trackId, createdAt: "2026-09-17T00:00:00Z", jobId: candidate.jobId, attempt: 1,
    immutableInputHash: HASH, state: "SUCCEEDED", startedAt: "2026-09-17T00:00:00Z", completedAt: "2026-09-17T00:00:00Z",
    componentProvenance: [
      ...candidate.components.map((value) => ({ name: value.name, version: value.version, imageDigest: value.imageDigest })),
      ...(extras.component ? [{ name: "extra-component", version: "1", imageDigest: OTHER_HASH }] : []),
    ],
    modelProvenance: [
      ...candidate.models.map((value) => ({ id: value.id, version: value.version, ...(value.artifactSha256 === undefined ? {} : { artifactSha256: value.artifactSha256 }) })),
      ...(extras.model ? [{ id: "extra-model", version: "1", artifactSha256: OTHER_HASH }] : []),
    ],
    candidateRefs: [], retryDecision: "NONE", correlationId: CORRELATION_ID };
  const jobItemKey = jobKey(candidate.projectId, candidate.trackId, candidate.jobId);
  const attemptItemKey = { pk: `PROJECT#${candidate.projectId}`, sk: `ATTEMPT#${candidate.jobId}#${String(1).padStart(16, "0")}` };
  const result = await repository.execute({ checks: [], puts: [
    { item: { ...jobItemKey, entityType: "JOB", payload: job, version: 1, state: "SUCCEEDED", immutableInputHash: HASH,
      provenanceChecksum: jobProvenanceChecksum(job) }, condition: { kind: "NOT_EXISTS" } },
    { item: { ...attemptItemKey, entityType: "ATTEMPT", payload: attempt, state: "SUCCEEDED", immutableInputHash: HASH,
      provenanceChecksum: attemptProvenanceChecksum(attempt) }, condition: { kind: "NOT_EXISTS" } },
  ] });
  assertExecution(result);
}

export function previewManifest(parent: AssetManifest, assetId: string, sourceOverride?: { assetId: string; version: number; checksumSha256: string }): AssetManifest {
  const parentRef = { assetId: parent.assetId, version: parent.version, checksumSha256: parent.checksumSha256 };
  return {
    ...parent, assetId, jobId: jobIdFor(Number(assetId.slice(-6))), kind: "PREVIEW", key: `previews/${assetId}.ogg`,
    media: { container: "OGG", codec: "OPUS", channels: 1, sampleRateHz: 48_000, sampleCount: 48_000,
      duration: { numerator: parent.media.sampleCount ?? 44_100, denominator: 44_100 } },
    inputs: [parentRef], models: [], proxy: { source: sourceOverride ?? parentRef,
      sourceRange: { startSample: 0, endSample: parent.media.sampleCount ?? 44_100 }, bitrateBps: 112_000,
      decodedRateHz: 48_000, encoderBuild: CONFIG_REF, settingsChecksumSha256: HASH, mappingVersion: "proxy-map/1",
      encoderDelayFrames: 312, endPaddingFrames: 0, decodedFrameCount: 48_312,
      pageIndexRef: { bucket: "studio-media", key: `previews/${assetId}.pages.json`, checksumSha256: HASH } },
    lineage: [{ parent: parentRef, relation: "DERIVED_FROM", component: { name: "worker", version: "1", imageDigest: HASH },
      configurations: [CONFIG_REF], correlationId: CORRELATION_ID }],
  };
}
