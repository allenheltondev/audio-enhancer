import { z } from "zod";
import { ClientIdentitySchema, JobIdSchema, SafeUintSchema, SampleIntervalSchema, VersionSchema } from "./scalars.js";

export const ErrorTypeSchema = z.enum([
  "VALIDATION", "CONFLICT", "AUTHORIZATION", "RETRYABLE_DEPENDENCY",
  "TERMINAL_DEPENDENCY", "ALIGNMENT", "INTERNAL",
]);

export const StableErrorCodeSchema = z.enum([
  "UNAUTHORIZED", "NOT_FOUND", "V1_MULTITRACK_UNSUPPORTED", "VERSION_CONFLICT",
  "IDEMPOTENCY_CONFLICT", "UNKNOWN_FIELD_INVALID", "UPLOAD_SIZE_INVALID",
  "UPLOAD_CHECKSUM_INVALID", "UPLOAD_CONTENT_TYPE_INVALID", "UPLOAD_FORMAT_INVALID",
  "UPLOAD_DECODE_INVALID", "UPLOAD_CHANNELS_INVALID", "UPLOAD_SAMPLE_RATE_INVALID",
  "UPLOAD_BIT_DEPTH_INVALID", "UPLOAD_DURATION_INVALID", "CANONICAL_MEDIA_INVALID",
  "TRANSCRIPT_INVALID", "ASYNC_JOB_TIMEOUT", "ASYNC_PROVIDER_FAILED",
  "SAMPLE_COUNT_MISMATCH", "TUNE_SCHEMA_INVALID", "TUNE_LIMIT_EXCEEDED",
  "DNSMOS_VERSION_MISMATCH", "DNSMOS_GATE_REJECTED", "PROTECTED_SPEECH_CONFLICT",
  "EDITLIST_INVALID", "LOUDNESS_UNAVAILABLE", "EXPORT_FAILED", "COST_PENDING",
  "V1_RETRANSCRIPTION_REVIEW_RESET_REQUIRED", "ENHANCEMENT_ENVELOPE_UNMEASURED",
  "UPLOAD_AUTHORIZATION_EXPIRED", "UPLOAD_OBJECT_MISSING", "UPLOAD_ALREADY_ACCEPTED", "UPLOAD_STORAGE_UNAVAILABLE",
  "REQUEST_INVALID", "ASSET_LINEAGE_INVALID", "PROJECT_STORE_UNAVAILABLE", "INTERNAL_ERROR",
]);

export const SafeErrorDetailsSchema = z.object({
  reasonCode: z.string().min(1).max(128).optional(),
  currentVersion: VersionSchema.optional(),
  conflictingIntervals: z.array(SampleIntervalSchema).max(100).optional(),
}).strict();

export const StableApiErrorSchema = z.object({
  code: StableErrorCodeSchema,
  message: z.string().min(1).max(512),
  field: z.string().min(1).max(256).optional(),
  measured: z.object({ value: z.number().finite(), unit: z.string().min(1).max(64) }).strict().optional(),
  limit: z.object({ value: z.number().finite(), unit: z.string().min(1).max(64) }).strict().optional(),
  correlationId: ClientIdentitySchema,
  details: SafeErrorDetailsSchema.optional(),
}).strict();

export const StableErrorRecordSchema = StableApiErrorSchema.extend({
  type: ErrorTypeSchema,
  component: z.object({ name: z.string().min(1).max(128), version: z.string().min(1).max(128) }).strict(),
  jobId: JobIdSchema.optional(),
  attempt: SafeUintSchema.refine((value) => value > 0, "must be positive").optional(),
}).strict();

export type StableApiError = z.infer<typeof StableApiErrorSchema>;
export type StableErrorRecord = z.infer<typeof StableErrorRecordSchema>;
