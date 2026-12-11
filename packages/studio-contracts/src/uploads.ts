import { z } from "zod";
import {
  AssetRefSchema, ClientIdentitySchema, DomainIdSchema, DurationRationalSchema, PositiveSafeIntegerSchema,
  Rfc3339Schema, SafeUintSchema, Sha256Schema, VersionedRefSchema, VersionSchema,
} from "./scalars.js";

export const RawContentTypeSchema = z.enum(["audio/wav", "audio/mpeg", "audio/mp4", "audio/flac"]);
export const RawFormatSchema = z.enum(["WAV", "MP3", "M4A_AAC", "FLAC"]);
export const UploadDeclarationSchema = z.object({
  byteLength: PositiveSafeIntegerSchema, contentType: RawContentTypeSchema, checksumSha256: Sha256Schema,
  originalFilename: z.string().min(1).max(255).optional(),
}).strict();
export const VersionedObjectRefSchema = z.object({
  bucket: z.string().min(3).max(63), key: z.string().min(1).max(1_024), versionId: z.string().min(1).max(1_024),
  checksumSha256: Sha256Schema, byteLength: PositiveSafeIntegerSchema, contentType: RawContentTypeSchema,
}).strict();
export const SourceBitDepthSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("PCM"), value: PositiveSafeIntegerSchema }).strict(),
  z.object({ kind: z.literal("NOT_APPLICABLE_COMPRESSED") }).strict(),
]);
export const MediaInspectionSchema = z.object({
  format: RawFormatSchema, container: z.enum(["WAV", "MP3", "M4A", "FLAC"]), codec: z.enum(["PCM", "MP3", "AAC", "FLAC"]),
  channels: PositiveSafeIntegerSchema, sampleRateHz: PositiveSafeIntegerSchema, bitDepth: SourceBitDepthSchema,
  sampleCount: PositiveSafeIntegerSchema, duration: DurationRationalSchema, decoder: VersionedRefSchema,
}).strict();

export const UploadRecordSchema = z.object({
  application: z.literal("studio"), schemaVersion: z.literal("studio-upload/1"), projectId: DomainIdSchema,
  trackId: DomainIdSchema, ownerSub: z.string().min(1).max(256), uploadId: DomainIdSchema, assetId: DomainIdSchema,
  version: VersionSchema, state: z.enum(["AUTHORIZED", "COMPLETED"]), declaration: UploadDeclarationSchema,
  bucket: z.string().min(3).max(63), key: z.string().min(1).max(1_024), extension: z.enum(["wav", "mp3", "m4a", "flac"]),
  profileRef: VersionedRefSchema, policyChecksumSha256: Sha256Schema, issuedAt: Rfc3339Schema, expiresAt: Rfc3339Schema,
  completedAt: Rfc3339Schema.optional(), object: VersionedObjectRefSchema.optional(), acceptedRaw: AssetRefSchema.optional(),
  completionRequestId: ClientIdentitySchema.optional(), completionMutationHash: Sha256Schema.optional(),
  completionOutcome: z.lazy(() => z.object({ kind: z.literal("UPLOAD_COMPLETED"), statusCode: z.literal(200),
    projectId: DomainIdSchema, trackId: DomainIdSchema, uploadId: DomainIdSchema, uploadVersion: z.literal(2),
    aggregateVersion: VersionSchema, statusSequence: VersionSchema, asset: AssetRefSchema, occurredAt: Rfc3339Schema }).strict()).optional(),
}).strict().superRefine((value, context) => {
  const complete = value.completedAt !== undefined && value.object !== undefined && value.acceptedRaw !== undefined
    && value.completionRequestId !== undefined && value.completionMutationHash !== undefined && value.completionOutcome !== undefined && value.version === 2;
  if ((value.state === "COMPLETED") !== complete) context.addIssue({ code: "custom", path: ["state"], message: "completed uploads require version 2 and immutable object/Asset facts" });
  if (value.state === "AUTHORIZED" && value.version !== 1) context.addIssue({ code: "custom", path: ["version"], message: "authorized uploads are version 1" });
});

const PresignedPostFieldsSchema = z.object({
  key: z.string(), "Content-Type": RawContentTypeSchema, "x-amz-checksum-algorithm": z.literal("SHA256"),
  "x-amz-checksum-sha256": z.string().min(44).max(44), "x-amz-server-side-encryption": z.literal("aws:kms"),
  "x-amz-server-side-encryption-aws-kms-key-id": z.string().min(1), "x-amz-tagging": z.string().min(1).max(2_048), Policy: z.string().min(1),
  "X-Amz-Algorithm": z.string().min(1), "X-Amz-Credential": z.string().min(1), "X-Amz-Date": z.string().min(1),
  "X-Amz-Signature": z.string().min(1), "X-Amz-Security-Token": z.string().min(1).optional(),
}).strict();
export const UploadAuthorizationSchema = z.object({
  schemaVersion: z.literal("studio-upload-authorization/1"), uploadId: DomainIdSchema, uploadVersion: z.literal(1),
  assetId: DomainIdSchema, projectId: DomainIdSchema, trackId: DomainIdSchema, method: z.literal("POST"),
  bucket: z.string().min(3).max(63), key: z.string().min(1), url: z.string().url(), expiresAt: Rfc3339Schema,
  fields: PresignedPostFieldsSchema,
  constraints: z.object({ minimumBytes: z.literal(1), maximumBytes: PositiveSafeIntegerSchema,
    declaredBytes: PositiveSafeIntegerSchema, contentType: RawContentTypeSchema, checksumSha256: Sha256Schema }).strict(),
}).strict();
export const ByteRangeSchema = z.object({ startByte: SafeUintSchema, endByteInclusive: SafeUintSchema }).strict()
  .refine((value) => value.endByteInclusive >= value.startByte, { path: ["endByteInclusive"], message: "range end must not precede start" });
export const AssetGetAuthorizationRequestSchema = z.object({
  schemaVersion: z.literal("studio-asset-get-authorization-request/1"), projectId: DomainIdSchema,
  trackId: DomainIdSchema, assetId: DomainIdSchema, assetVersion: VersionSchema, range: ByteRangeSchema.optional(),
}).strict();
export const AssetGetAuthorizationSchema = z.object({
  schemaVersion: z.literal("studio-asset-get-authorization/1"), method: z.literal("GET"), url: z.string().url(),
  expiresAt: Rfc3339Schema, asset: AssetRefSchema, requiredHeaders: z.object({ Range: z.string().regex(/^bytes=\d+-\d+$/u).optional() }).strict(),
}).strict();

export type RawContentType = z.infer<typeof RawContentTypeSchema>;
export type UploadDeclaration = z.infer<typeof UploadDeclarationSchema>;
export type VersionedObjectRef = z.infer<typeof VersionedObjectRefSchema>;
export type MediaInspection = z.infer<typeof MediaInspectionSchema>;
export type UploadRecord = z.infer<typeof UploadRecordSchema>;
export type UploadAuthorization = z.infer<typeof UploadAuthorizationSchema>;
export type AssetGetAuthorizationRequest = z.infer<typeof AssetGetAuthorizationRequestSchema>;
export type AssetGetAuthorization = z.infer<typeof AssetGetAuthorizationSchema>;
