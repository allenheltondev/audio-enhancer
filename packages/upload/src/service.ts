import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { timingSafeEqual } from "node:crypto";
import {
  AssetGetAuthorizationRequestSchema, AssetGetAuthorizationSchema, StableApiErrorSchema,
  UploadAuthorizationMutationSchema, UploadAuthorizationSchema, UploadCompleteMutationSchema,
  type AssetGetAuthorization, type MediaInspection, type RawContentType, type RecordedOutcome, type StableApiError,
  type UploadAuthorization, type VersionedObjectRef, type VersionedRef,
} from "@studio/contracts";
import { ProjectStore, canonicalHash, immutableRequestHash } from "@studio/project-store";
import { MediaInspectionError, type InspectionBounds, type MediaInspector } from "./media-inspector.js";
import type { S3Gateway } from "./s3.js";

export interface UploadProfile extends InspectionBounds {
  maximumUploadBytes: number; uploadAuthorizationMaximumSeconds: number; acceptedContentTypes: readonly RawContentType[];
}
export interface UploadServiceDependencies {
  projectStore: ProjectStore; s3: S3Gateway; inspector: MediaInspector; bucket: string; kmsKeyArn: string;
  profile: UploadProfile; profileRef: VersionedRef; verifierComponent: { name: string; version: string; imageDigest: string };
  verifierConfiguration: VersionedRef; canonicalizationConfiguration: VersionedRef; nextUlid(): string; now(): string;
}
export type UploadResult<T> = { ok: true; value: T; replayed: boolean } | { ok: false; error: StableApiError };
const CONTENT_EXTENSION: Record<RawContentType, "wav" | "mp3" | "m4a" | "flac"> = {
  "audio/wav": "wav", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/flac": "flac",
};
const FORMAT_CONTENT: Record<MediaInspection["format"], RawContentType> = {
  WAV: "audio/wav", MP3: "audio/mpeg", M4A_AAC: "audio/mp4", FLAC: "audio/flac",
};
const MESSAGES: Partial<Record<StableApiError["code"], string>> = {
  REQUEST_INVALID: "The request is invalid.", IDEMPOTENCY_CONFLICT: "The request identity was reused with different immutable inputs.", UPLOAD_SIZE_INVALID: "Upload size is invalid.",
  UPLOAD_CHECKSUM_INVALID: "Upload checksum is invalid.", UPLOAD_CONTENT_TYPE_INVALID: "Upload content type is invalid.",
  UPLOAD_FORMAT_INVALID: "Upload format is invalid.", UPLOAD_DECODE_INVALID: "Upload cannot be decoded.",
  UPLOAD_CHANNELS_INVALID: "Upload channel count is invalid.", UPLOAD_SAMPLE_RATE_INVALID: "Upload sample rate is invalid.",
  UPLOAD_BIT_DEPTH_INVALID: "Upload bit depth is invalid.", UPLOAD_DURATION_INVALID: "Upload duration is invalid.",
  UPLOAD_AUTHORIZATION_EXPIRED: "Upload authorization has expired.", UPLOAD_OBJECT_MISSING: "Upload object was not found.",
  UPLOAD_ALREADY_ACCEPTED: "A Raw Source has already been accepted.",
  UPLOAD_STORAGE_UNAVAILABLE: "Upload storage is temporarily unavailable.",
};
const FIELDS: Partial<Record<StableApiError["code"], string>> = {
  REQUEST_INVALID: "request", UPLOAD_SIZE_INVALID: "declaration.byteLength", UPLOAD_CHECKSUM_INVALID: "declaration.checksumSha256",
  UPLOAD_CONTENT_TYPE_INVALID: "declaration.contentType", UPLOAD_FORMAT_INVALID: "media.format", UPLOAD_DECODE_INVALID: "media.decode",
  UPLOAD_CHANNELS_INVALID: "media.channels", UPLOAD_SAMPLE_RATE_INVALID: "media.sampleRateHz", UPLOAD_BIT_DEPTH_INVALID: "media.bitDepth",
  UPLOAD_DURATION_INVALID: "media.duration", UPLOAD_AUTHORIZATION_EXPIRED: "authorization.expiresAt",
  UPLOAD_OBJECT_MISSING: "object", UPLOAD_STORAGE_UNAVAILABLE: "objectStore",
};
function fail<T>(code: StableApiError["code"], correlationId: string, measured?: number, limit?: number, unit = "bytes", field?: string): UploadResult<T> {
  return { ok: false, error: StableApiErrorSchema.parse({ code, message: MESSAGES[code] ?? "Upload request failed.", correlationId,
    field: field ?? FIELDS[code] ?? "request",
    ...(measured === undefined ? {} : { measured: { value: measured, unit } }),
    ...(limit === undefined ? {} : { limit: { value: limit, unit } }) }) };
}
function sameHash(left: string, right: string): boolean {
  return /^[0-9a-f]{64}$/u.test(left) && /^[0-9a-f]{64}$/u.test(right)
    && timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}
function ownerSegment(ownerSub: string): string { return Buffer.from(ownerSub, "utf8").toString("base64url"); }
function addSeconds(timestamp: string, seconds: number): string { return new Date(Date.parse(timestamp) + seconds * 1_000).toISOString(); }

export class UploadService {
  constructor(private readonly dependencies: UploadServiceDependencies) {}

  async authorize(principalSub: string, correlationId: string, input: unknown): Promise<UploadResult<UploadAuthorization>> {
    const parsed = UploadAuthorizationMutationSchema.safeParse(input);
    if (!parsed.success) return fail("REQUEST_INVALID", correlationId);
    const { profile } = this.dependencies;
    if (!profile.acceptedContentTypes.includes(parsed.data.declaration.contentType)) return fail("UPLOAD_CONTENT_TYPE_INVALID", correlationId);
    if (parsed.data.declaration.byteLength > profile.maximumUploadBytes) return fail("UPLOAD_SIZE_INVALID", correlationId, parsed.data.declaration.byteLength, profile.maximumUploadBytes);
    const issuedAt = this.dependencies.now(); const expiresAt = addSeconds(issuedAt, Math.min(900, profile.uploadAuthorizationMaximumSeconds));
    const uploadId = this.dependencies.nextUlid(); const assetId = this.dependencies.nextUlid();
    const extension = CONTENT_EXTENSION[parsed.data.declaration.contentType];
    const key = `raw/owners/${ownerSegment(principalSub)}/projects/${parsed.data.projectId}/tracks/${parsed.data.trackId}/assets/${assetId}/source.${extension}`;
    const policyChecksumSha256 = canonicalHash({ key, declaration: parsed.data.declaration, expiresAt,
      maximumBytes: profile.maximumUploadBytes, kmsKeyArn: this.dependencies.kmsKeyArn });
    const stored = await this.dependencies.projectStore.createUploadRecord({ principalSub, correlationId, mutation: parsed.data,
      uploadId, assetId, bucket: this.dependencies.bucket, key, extension, policyChecksumSha256, issuedAt, expiresAt });
    if (!stored.ok) return stored;
    const nowMilliseconds = Date.parse(this.dependencies.now()); const expiryMilliseconds = Date.parse(stored.value.expiresAt);
    if (nowMilliseconds >= expiryMilliseconds) return fail("UPLOAD_AUTHORIZATION_EXPIRED", correlationId);
    try {
      const signed = await this.dependencies.s3.presignPost(stored.value, { maximumBytes: profile.maximumUploadBytes,
        kmsKeyArn: this.dependencies.kmsKeyArn, expiresSeconds: Math.max(1, Math.floor((expiryMilliseconds - nowMilliseconds) / 1_000)) });
      const fields = {
        key: signed.fields.key, "Content-Type": signed.fields["Content-Type"],
        "x-amz-checksum-algorithm": signed.fields["x-amz-checksum-algorithm"],
        "x-amz-checksum-sha256": signed.fields["x-amz-checksum-sha256"],
        "x-amz-server-side-encryption": signed.fields["x-amz-server-side-encryption"],
        "x-amz-server-side-encryption-aws-kms-key-id": signed.fields["x-amz-server-side-encryption-aws-kms-key-id"],
        "x-amz-tagging": signed.fields["x-amz-tagging"],
        Policy: signed.fields.Policy, "X-Amz-Algorithm": signed.fields["X-Amz-Algorithm"],
        "X-Amz-Credential": signed.fields["X-Amz-Credential"], "X-Amz-Date": signed.fields["X-Amz-Date"],
        "X-Amz-Signature": signed.fields["X-Amz-Signature"],
        ...(signed.fields["X-Amz-Security-Token"] === undefined ? {} : { "X-Amz-Security-Token": signed.fields["X-Amz-Security-Token"] }),
      };
      return { ok: true, replayed: stored.replayed, value: UploadAuthorizationSchema.parse({
        schemaVersion: "studio-upload-authorization/1", uploadId: stored.value.uploadId, uploadVersion: 1,
        assetId: stored.value.assetId, projectId: stored.value.projectId, trackId: stored.value.trackId,
        method: "POST", bucket: stored.value.bucket, key: stored.value.key, url: signed.url, expiresAt: stored.value.expiresAt,
        fields, constraints: { minimumBytes: 1, maximumBytes: profile.maximumUploadBytes,
          declaredBytes: stored.value.declaration.byteLength, contentType: stored.value.declaration.contentType,
          checksumSha256: stored.value.declaration.checksumSha256 } }) };
    } catch { return fail("UPLOAD_STORAGE_UNAVAILABLE", correlationId); }
  }

  async complete(principalSub: string, correlationId: string, input: unknown): Promise<UploadResult<RecordedOutcome>> {
    const parsed = UploadCompleteMutationSchema.safeParse(input);
    if (!parsed.success) return fail("REQUEST_INVALID", correlationId);
    const existing = await this.dependencies.projectStore.getUpload(principalSub, correlationId, parsed.data.projectId, parsed.data.trackId, parsed.data.uploadId);
    if (!existing.ok) return existing;
    if (existing.value.state === "COMPLETED") {
      const mutationHash = immutableRequestHash(principalSub, parsed.data as Record<string, unknown>);
      if (existing.value.completionRequestId === parsed.data.requestId) {
        if (existing.value.completionMutationHash === mutationHash && existing.value.completionOutcome !== undefined) return { ok: true, value: existing.value.completionOutcome, replayed: true };
        return fail("IDEMPOTENCY_CONFLICT", correlationId, undefined, undefined, "value", "requestId");
      }
      return fail("UPLOAD_ALREADY_ACCEPTED", correlationId, undefined, undefined, "value", "uploadId");
    }
    let object: VersionedObjectRef;
    try { object = await this.dependencies.s3.headVersion(existing.value); }
    catch (error) { return fail(error instanceof Error && ["NotFound", "NoSuchKey"].includes(error.name) ? "UPLOAD_OBJECT_MISSING" : "UPLOAD_STORAGE_UNAVAILABLE", correlationId); }
    if (object.byteLength !== existing.value.declaration.byteLength) return fail("UPLOAD_SIZE_INVALID", correlationId, object.byteLength, existing.value.declaration.byteLength, "bytes", "object.byteLength");
    if (object.byteLength > this.dependencies.profile.maximumUploadBytes) return fail("UPLOAD_SIZE_INVALID", correlationId, object.byteLength, this.dependencies.profile.maximumUploadBytes, "bytes", "object.byteLength");
    if (object.contentType !== existing.value.declaration.contentType) return fail("UPLOAD_CONTENT_TYPE_INVALID", correlationId);
    if (!sameHash(object.checksumSha256, existing.value.declaration.checksumSha256)) return fail("UPLOAD_CHECKSUM_INVALID", correlationId);
    const directory = await mkdtemp(join(tmpdir(), "studio-upload-")); const path = join(directory, "source");
    try {
      const downloaded = await this.dependencies.s3.downloadVersion(object, path, this.dependencies.profile.maximumUploadBytes);
      if (downloaded.byteLength !== object.byteLength) return fail("UPLOAD_SIZE_INVALID", correlationId, downloaded.byteLength, object.byteLength, "bytes", "object.byteLength");
      if (!sameHash(downloaded.checksumSha256, object.checksumSha256)) return fail("UPLOAD_CHECKSUM_INVALID", correlationId);
      let inspection: MediaInspection;
      try { inspection = await this.dependencies.inspector.inspect(path, this.dependencies.profile); }
      catch (error) {
        if (error instanceof MediaInspectionError) return fail(error.code, correlationId, error.measured, error.limit, error.unit ?? "value", error.field);
        return fail("UPLOAD_DECODE_INVALID", correlationId);
      }
      if (FORMAT_CONTENT[inspection.format] !== existing.value.declaration.contentType) return fail("UPLOAD_FORMAT_INVALID", correlationId);
      const accepted = await this.dependencies.projectStore.completeVerifiedRawUpload({ principalSub, correlationId, mutation: parsed.data,
        object, inspection, verifierComponent: this.dependencies.verifierComponent,
        verifierConfiguration: this.dependencies.verifierConfiguration,
        canonicalizationConfiguration: this.dependencies.canonicalizationConfiguration, completedAt: this.dependencies.now() });
      return accepted;
    } catch { return fail("UPLOAD_STORAGE_UNAVAILABLE", correlationId); }
    finally { await rm(directory, { recursive: true, force: true }); }
  }

  async authorizeGet(principalSub: string, correlationId: string, input: unknown): Promise<UploadResult<AssetGetAuthorization>> {
    const parsed = AssetGetAuthorizationRequestSchema.safeParse(input);
    if (!parsed.success) return fail("REQUEST_INVALID", correlationId);
    const accepted = await this.dependencies.projectStore.getAcceptedAsset(principalSub, correlationId, parsed.data.projectId,
      parsed.data.trackId, parsed.data.assetId, parsed.data.assetVersion);
    if (!accepted.ok) return accepted;
    if (accepted.value.s3VersionId === undefined) return fail("UPLOAD_STORAGE_UNAVAILABLE", correlationId);
    const range = parsed.data.range;
    if (range !== undefined && range.endByteInclusive >= accepted.value.byteLength) return fail("REQUEST_INVALID", correlationId);
    const rangeHeader = range === undefined ? undefined : `bytes=${range.startByte}-${range.endByteInclusive}`;
    const contentType: RawContentType = accepted.value.media.container === "MP3" ? "audio/mpeg"
      : accepted.value.media.container === "M4A" || accepted.value.media.container === "AAC" ? "audio/mp4"
        : accepted.value.media.container === "FLAC" ? "audio/flac" : "audio/wav";
    const object: VersionedObjectRef = { bucket: accepted.value.bucket, key: accepted.value.key, versionId: accepted.value.s3VersionId,
      checksumSha256: accepted.value.checksumSha256, byteLength: accepted.value.byteLength, contentType };
    try {
      const expiresSeconds = Math.min(900, this.dependencies.profile.uploadAuthorizationMaximumSeconds);
      const url = await this.dependencies.s3.presignGet(object, expiresSeconds, rangeHeader);
      return { ok: true, replayed: false, value: AssetGetAuthorizationSchema.parse({ schemaVersion: "studio-asset-get-authorization/1",
        method: "GET", url, expiresAt: addSeconds(this.dependencies.now(), expiresSeconds),
        asset: { assetId: accepted.value.assetId, version: accepted.value.version, checksumSha256: accepted.value.checksumSha256 },
        requiredHeaders: rangeHeader === undefined ? {} : { Range: rangeHeader } }) };
    } catch { return fail("UPLOAD_STORAGE_UNAVAILABLE", correlationId); }
  }
}
