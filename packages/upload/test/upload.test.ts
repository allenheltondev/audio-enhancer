import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import ffmpegPath from "ffmpeg-static";
import type { MediaInspection, UploadRecord, VersionedObjectRef, VersionedRef } from "@studio/contracts";
import { InMemoryRepository, ProjectStore } from "@studio/project-store";
import { S3Client } from "@aws-sdk/client-s3";
import { AwsS3Gateway, FfmpegMediaInspector, ProtectedUploadApi, UploadService, positiveSafeIntegerSetting, type InspectionBounds, type PostPolicyBounds, type PresignedPostResult, type S3Gateway } from "../src/index.js";

const HASH = "a".repeat(64); const CORRELATION = "00000000-0000-4000-8000-000000000001"; const OWNER = "owner/sub";
const PROFILE_REF: VersionedRef = { id: "studio-v1", version: 1, checksumSha256: HASH };
const CONFIG: VersionedRef = { id: "upload-verifier", version: 1, checksumSha256: HASH };
const BODY = Buffer.from("bounded-upload-fixture");
const BODY_HASH = createHash("sha256").update(BODY).digest("hex");
const BOUNDS: InspectionBounds & { maximumUploadBytes: number; uploadAuthorizationMaximumSeconds: number; acceptedContentTypes: readonly ["audio/wav", "audio/mpeg", "audio/mp4", "audio/flac"] } = {
  maximumUploadBytes: 2_147_483_648, uploadAuthorizationMaximumSeconds: 900,
  acceptedContentTypes: ["audio/wav", "audio/mpeg", "audio/mp4", "audio/flac"], maximumDurationSamples: 238_140_000,
  maximumChannels: 8, maximumSampleRateHz: 192_000, maximumProbeOutputBytes: 1_048_576,
  maximumDecodeWallSeconds: 900, maximumDecodeStderrBytes: 1_048_576,
};
function ulid(value: number): string { return String(value).padStart(26, "0"); }
function requestId(value: number): string { return `00000000-0000-4000-8000-${String(value).padStart(12, "0")}`; }
class FakeS3 implements S3Gateway {
  headCalls = 0; downloadCalls = 0; getRange: string | undefined; getObject: VersionedObjectRef | undefined;
  objectOverride?: Partial<VersionedObjectRef>;
  async presignPost(upload: UploadRecord, _bounds: PostPolicyBounds): Promise<PresignedPostResult> {
    const checksum = Buffer.from(upload.declaration.checksumSha256, "hex").toString("base64");
    return { url: "https://studio-media.example.test/", fields: { key: upload.key, "Content-Type": upload.declaration.contentType,
      "x-amz-checksum-algorithm": "SHA256", "x-amz-checksum-sha256": checksum,
      "x-amz-server-side-encryption": "aws:kms", "x-amz-server-side-encryption-aws-kms-key-id": "arn:aws:kms:us-east-1:123:key/test",
      "x-amz-tagging": `uploadId=${upload.uploadId}&retentionClass=media90&expiry=eligible`,
      Policy: "policy", "X-Amz-Algorithm": "AWS4-HMAC-SHA256", "X-Amz-Credential": "credential",
      "X-Amz-Date": "20260917T000000Z", "X-Amz-Signature": "signature" } };
  }
  async headVersion(upload: UploadRecord): Promise<VersionedObjectRef> {
    this.headCalls += 1;
    return { bucket: upload.bucket, key: upload.key, versionId: "version-1", checksumSha256: upload.declaration.checksumSha256,
      byteLength: upload.declaration.byteLength, contentType: upload.declaration.contentType, ...this.objectOverride };
  }
  async downloadVersion(object: VersionedObjectRef, destination: string, _maximumBytes: number) {
    this.downloadCalls += 1; await writeFile(destination, BODY, { flag: "wx" });
    return { byteLength: BODY.length, checksumSha256: object.checksumSha256 };
  }
  async presignGet(object: VersionedObjectRef, _expiresSeconds: number, range?: string): Promise<string> {
    this.getRange = range; this.getObject = object; return "https://studio-media.example.test/signed";
  }
}
const DECODER = { id: "ffmpeg-windows-x64", version: "ffmpeg-6.1.1+ffprobe-4.0.2",
  ffmpegSha256: "04e1307997530f9cf2fe35cba2ca7e8875ca91da02f89d6c7243df819c94ad00",
  ffprobeSha256: "4303ec85855340689b1f8aa5d9c1dc06ef3e3090682de3034edc3fca2b0798d5",
  artifactSha256: "ab58454fa04353b9f687534647f34d0b4d36fa7d647e724d2fee72ab0ba1a15f" };
const INSPECTION: MediaInspection = { format: "WAV", container: "WAV", codec: "PCM", channels: 1, sampleRateHz: 44_100,
  bitDepth: { kind: "PCM", value: 16 }, sampleCount: 44_100, duration: { numerator: 44_100, denominator: 44_100 },
  decoder: { id: DECODER.id, version: DECODER.version, checksumSha256: DECODER.artifactSha256 } };
async function setup(inspector = { inspect: async () => INSPECTION }) {
  let projectIdCounter = 1; let uploadIdCounter = 100;
  const repository = new InMemoryRepository();
  const projectStore = new ProjectStore({ repository, profileRef: PROFILE_REF, nextUlid: () => ulid(projectIdCounter++), now: () => "2026-09-17T00:00:00Z" });
  const created = await projectStore.createProject({ principalSub: OWNER, correlationId: CORRELATION,
    mutation: { schemaVersion: "mutation/1", operation: "CREATE_PROJECT", requestId: requestId(1), expectedProjectVersion: null } });
  assert.ok(created.ok && created.value.trackId); if (!created.ok || created.value.trackId === undefined) throw new Error("setup failed");
  const s3 = new FakeS3();
  const service = new UploadService({ projectStore, s3, inspector, bucket: "studio-media", kmsKeyArn: "arn:aws:kms:us-east-1:123:key/test",
    profile: BOUNDS, profileRef: PROFILE_REF, verifierComponent: { name: "upload-verifier", version: "1", imageDigest: HASH },
    verifierConfiguration: CONFIG, canonicalizationConfiguration: { id: "canonicalizer", version: 1, checksumSha256: HASH },
    nextUlid: () => ulid(uploadIdCounter++), now: () => "2026-09-17T00:00:00Z" });
  return { repository, projectStore, service, s3, projectId: created.value.projectId, trackId: created.value.trackId };
}
function authorizeInput(projectId: string, trackId: string) {
  return { schemaVersion: "mutation/1", operation: "AUTHORIZE_UPLOAD", requestId: requestId(2), projectId, trackId,
    expectedProjectVersion: 1, expectedTrackVersion: 1, expectedUploadVersion: null,
    declaration: { byteLength: BODY.length, contentType: "audio/wav", checksumSha256: BODY_HASH, originalFilename: "ignored.wav" } };
}

test("authorization persists scoped POST constraints before signing and replays the same logical upload", async () => {
  const context = await setup();
  const first = await context.service.authorize(OWNER, CORRELATION, authorizeInput(context.projectId, context.trackId));
  assert.ok(first.ok && !first.replayed); if (!first.ok) return;
  assert.match(first.value.key, /^raw\/owners\/b3duZXIvc3Vi\/projects\//u);
  assert.doesNotMatch(first.value.key, /ignored/u);
  assert.equal(first.value.fields["x-amz-checksum-sha256"], Buffer.from(BODY_HASH, "hex").toString("base64"));
  assert.equal(first.value.constraints.maximumBytes, BOUNDS.maximumUploadBytes);
  const replay = await context.service.authorize(OWNER, CORRELATION, authorizeInput(context.projectId, context.trackId));
  assert.ok(replay.ok && replay.replayed && replay.value.uploadId === first.value.uploadId && replay.value.key === first.value.key);
});

test("completion pins S3 VersionId and atomically accepts Raw plus verification and canonicalization Jobs", async () => {
  const context = await setup();
  const authorization = await context.service.authorize(OWNER, CORRELATION, authorizeInput(context.projectId, context.trackId));
  assert.ok(authorization.ok); if (!authorization.ok) return;
  const completionInput = { schemaVersion: "mutation/1", operation: "COMPLETE_UPLOAD", requestId: requestId(3),
    projectId: context.projectId, trackId: context.trackId, uploadId: authorization.value.uploadId,
    expectedProjectVersion: 1, expectedTrackVersion: 1, expectedUploadVersion: 1 };
  const completed = await context.service.complete(OWNER, CORRELATION, completionInput);
  assert.ok(completed.ok && !completed.replayed && completed.value.asset); if (!completed.ok || completed.value.asset === undefined) return;
  const aggregate = await context.projectStore.getProject(OWNER, CORRELATION, context.projectId);
  assert.ok(aggregate.ok && aggregate.value.project.state === "ACTIVE" && aggregate.value.track.current.raw?.assetId === completed.value.asset.assetId);
  const manifest = await context.projectStore.getAcceptedAsset(OWNER, CORRELATION, context.projectId, context.trackId, completed.value.asset.assetId, 1);
  assert.ok(manifest.ok && manifest.value.s3VersionId === "version-1");
  const calls = { head: context.s3.headCalls, download: context.s3.downloadCalls };
  const replay = await context.service.complete(OWNER, CORRELATION, completionInput);
  assert.ok(replay.ok && replay.replayed);
  assert.deepEqual({ head: context.s3.headCalls, download: context.s3.downloadCalls }, calls);
  const download = await context.service.authorizeGet(OWNER, CORRELATION, { schemaVersion: "studio-asset-get-authorization-request/1",
    projectId: context.projectId, trackId: context.trackId, assetId: completed.value.asset.assetId, assetVersion: 1,
    range: { startByte: 0, endByteInclusive: 3 } });
  assert.ok(download.ok && download.value.requiredHeaders.Range === "bytes=0-3");
  assert.equal(context.s3.getRange, "bytes=0-3");
  assert.equal(context.s3.getObject?.versionId, "version-1");
});

test("verification mismatches preserve Upload v1 and the complete Project/Track snapshot", async () => {
  for (const mismatch of ["size", "checksum", "contentType", "format"] as const) {
    const inspector = { inspect: async () => mismatch === "format" ? { ...INSPECTION, format: "MP3" as const, container: "MP3" as const, codec: "MP3" as const, bitDepth: { kind: "NOT_APPLICABLE_COMPRESSED" as const } } : INSPECTION };
    const context = await setup(inspector);
    const authorization = await context.service.authorize(OWNER, CORRELATION, authorizeInput(context.projectId, context.trackId));
    assert.ok(authorization.ok); if (!authorization.ok) continue;
    if (mismatch === "size") context.s3.objectOverride = { byteLength: BODY.length + 1 };
    if (mismatch === "checksum") context.s3.objectOverride = { checksumSha256: HASH };
    if (mismatch === "contentType") context.s3.objectOverride = { contentType: "audio/mpeg" };
    const before = context.repository.snapshot();
    const result = await context.service.complete(OWNER, CORRELATION, { schemaVersion: "mutation/1", operation: "COMPLETE_UPLOAD",
      requestId: requestId(3), projectId: context.projectId, trackId: context.trackId, uploadId: authorization.value.uploadId,
      expectedProjectVersion: 1, expectedTrackVersion: 1, expectedUploadVersion: 1 });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error.code, mismatch === "size" ? "UPLOAD_SIZE_INVALID" : mismatch === "checksum" ? "UPLOAD_CHECKSUM_INVALID" : mismatch === "contentType" ? "UPLOAD_CONTENT_TYPE_INVALID" : "UPLOAD_FORMAT_INVALID");
      assert.equal(result.error.field, mismatch === "size" ? "object.byteLength" : mismatch === "checksum" ? "declaration.checksumSha256" : mismatch === "contentType" ? "declaration.contentType" : "media.format");
      if (mismatch === "size") { assert.equal(result.error.measured?.value, BODY.length + 1); assert.equal(result.error.limit?.value, BODY.length); }
    }
    assert.deepEqual(context.repository.snapshot(), before);
  }
});

test("pinned FFmpeg inspector fully decodes WAV, MP3, M4A/AAC, and FLAC", async (t) => {
  if (ffmpegPath === null) return t.skip("ffmpeg-static binary unavailable");
  const directory = await mkdtemp(join(tmpdir(), "studio-media-fixtures-"));
  try {
    const cases = [
      { extension: "wav", args: ["-c:a", "pcm_s16le"], expected: "WAV" },
      { extension: "mp3", args: ["-c:a", "libmp3lame", "-b:a", "128k"], expected: "MP3" },
      { extension: "m4a", args: ["-c:a", "aac", "-b:a", "128k"], expected: "M4A_AAC" },
      { extension: "flac", args: ["-c:a", "flac"], expected: "FLAC" },
    ] as const;
    const inspector = new FfmpegMediaInspector(DECODER);
    for (const fixture of cases) {
      const path = join(directory, `fixture.${fixture.extension}`);
      const generated: ReturnType<typeof spawnSync> = spawnSync(ffmpegPath, ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=0.1", ...fixture.args, "-y", path], { shell: false });
      assert.equal(generated.status, 0, generated.stderr.toString());
      assert.ok((await readFile(path)).length > 0);
      const inspection = await inspector.inspect(path, BOUNDS);
      assert.equal(inspection.format, fixture.expected);
      assert.equal(inspection.channels, 1); assert.equal(inspection.sampleRateHz, 44_100); assert.ok(inspection.sampleCount > 0);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("AWS presigned POST policy binds exact key, content type, checksum, KMS, and byte range", async () => {
  const context = await setup();
  const authorization = await context.service.authorize(OWNER, CORRELATION, authorizeInput(context.projectId, context.trackId));
  assert.ok(authorization.ok); if (!authorization.ok) return;
  const stored = await context.projectStore.getUpload(OWNER, CORRELATION, context.projectId, context.trackId, authorization.value.uploadId);
  assert.ok(stored.ok); if (!stored.ok) return;
  const gateway = new AwsS3Gateway(new S3Client({ region: "us-east-1", credentials: { accessKeyId: "AKIAEXAMPLE", secretAccessKey: "secret" } }));
  const signed = await gateway.presignPost(stored.value, { maximumBytes: BOUNDS.maximumUploadBytes,
    kmsKeyArn: "arn:aws:kms:us-east-1:123:key/test", expiresSeconds: 900 });
  const policy = JSON.parse(Buffer.from(signed.fields.Policy!, "base64").toString("utf8")) as { conditions: unknown[] };
  const encoded = JSON.stringify(policy.conditions);
  assert.match(encoded, /content-length-range/u); assert.match(encoded, new RegExp(stored.value.key.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
  assert.match(encoded, /audio\/wav/u); assert.match(encoded, /x-amz-checksum-sha256/u); assert.match(encoded, /aws:kms/u);
  assert.match(encoded, /x-amz-tagging/u); assert.match(encoded, /retentionClass=media90/u);
});

test("protected upload API derives owner only from a verified Cognito token", async () => {
  const context = await setup();
  const denied = new ProtectedUploadApi({ verify: async () => { throw new Error("invalid token"); } }, context.service);
  const deniedResult = await denied.authorize("Bearer invalid", CORRELATION, authorizeInput(context.projectId, context.trackId));
  assert.equal(deniedResult.ok, false); if (!deniedResult.ok) assert.equal(deniedResult.error.code, "UNAUTHORIZED");
  assert.equal(context.repository.snapshot().filter((item) => item.entityType === "UPLOAD").length, 0);
  const allowed = new ProtectedUploadApi({ verify: async () => ({ sub: OWNER }) }, context.service);
  const allowedResult = await allowed.authorize("Bearer header.payload.signature", CORRELATION, authorizeInput(context.projectId, context.trackId));
  assert.ok(allowedResult.ok);
});

test("concurrent exact completion accepts one Raw outcome and changed completion identities do not re-read S3", async () => {
  const context = await setup();
  const authorization = await context.service.authorize(OWNER, CORRELATION, authorizeInput(context.projectId, context.trackId));
  assert.ok(authorization.ok); if (!authorization.ok) return;
  const input = { schemaVersion: "mutation/1", operation: "COMPLETE_UPLOAD", requestId: requestId(40), projectId: context.projectId,
    trackId: context.trackId, uploadId: authorization.value.uploadId, expectedProjectVersion: 1, expectedTrackVersion: 1, expectedUploadVersion: 1 };
  const results = await Promise.all([context.service.complete(OWNER, CORRELATION, input), context.service.complete(OWNER, CORRELATION, input)]);
  assert.ok(results.every((result) => result.ok));
  const outcomes = results.filter((result) => result.ok).map((result) => result.value);
  assert.deepEqual(outcomes[0], outcomes[1]); assert.equal(outcomes[0]?.aggregateVersion, 2); assert.equal(outcomes[0]?.statusSequence, 2);
  const beforeCalls = { head: context.s3.headCalls, download: context.s3.downloadCalls };
  const sameIdConflict = await context.service.complete(OWNER, CORRELATION, { ...input, expectedTrackVersion: 2 });
  assert.equal(sameIdConflict.ok, false); if (!sameIdConflict.ok) { assert.equal(sameIdConflict.error.code, "IDEMPOTENCY_CONFLICT"); assert.equal(sameIdConflict.error.field, "requestId"); }
  const changed = await context.service.complete(OWNER, CORRELATION, { ...input, requestId: requestId(41) });
  assert.equal(changed.ok, false); if (!changed.ok) { assert.equal(changed.error.code, "UPLOAD_ALREADY_ACCEPTED"); assert.equal(changed.error.field, "uploadId"); }
  assert.deepEqual({ head: context.s3.headCalls, download: context.s3.downloadCalls }, beforeCalls);
  assert.equal(context.repository.snapshot().filter((item) => item.entityType === "ASSET").length, 1);
});

test("runtime consumes a configurable checksum-deployed Raw duration instead of a 90-minute literal", () => {
  assert.equal(positiveSafeIntegerSetting({ MAXIMUM_RAW_DURATION_SAMPLES: "441000" }, "MAXIMUM_RAW_DURATION_SAMPLES"), 441_000);
  assert.throws(() => positiveSafeIntegerSetting({ MAXIMUM_RAW_DURATION_SAMPLES: "0" }, "MAXIMUM_RAW_DURATION_SAMPLES"));
});
