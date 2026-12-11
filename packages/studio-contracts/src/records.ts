import { z } from "zod";
import { StableErrorRecordSchema } from "./errors.js";
import { VersionedObjectRefSchema } from "./uploads.js";
import {
  AssetRefSchema, ClientIdentitySchema, DomainIdSchema, JobIdSchema, PayloadRefSchema,
  PositiveSafeIntegerSchema, Rfc3339Schema, SafeUintSchema, Sha256Schema, VersionedRefSchema, VersionSchema,
} from "./scalars.js";

export const ProjectStateSchema = z.enum(["AWAITING_UPLOAD", "ACTIVE", "DELETED"]);
export const OperationStateSchema = z.enum(["NOT_REQUESTED", "REQUESTED", "RUNNING", "SUCCEEDED", "FAILED"]);
export const CostStateSchema = z.enum(["NOT_APPLICABLE", "PENDING", "COMPLETE"]);
export const JobTypeSchema = z.enum([
  "CANONICALIZE", "VERIFY_UPLOAD", "TRANSCRIBE", "ENHANCE", "ANALYZE", "TUNE", "BUILD_PROXY", "EXPORT", "COST_ACCOUNTING",
]);
export const StudioEventTypeSchema = z.enum([
  "studio.project.created", "studio.project.deleted", "studio.track.status-changed",
  "studio.job.requested", "studio.job.completed", "studio.job.failed",
]);

const DomainBase = z.object({
  application: z.literal("studio"), schemaVersion: z.string().min(1).max(128),
  projectId: DomainIdSchema, trackId: DomainIdSchema, createdAt: Rfc3339Schema,
});
const AuthorizedBase = DomainBase.extend({ ownerSub: z.string().min(1).max(256) });

export const ProjectRecordSchema = AuthorizedBase.extend({
  schemaVersion: z.literal("studio-project/1"), initialTrackId: DomainIdSchema,
  state: ProjectStateSchema, projectVersion: VersionSchema, profileRef: VersionedRefSchema,
  deletedAt: Rfc3339Schema.optional(),
}).strict().superRefine((value, context) => {
  if (value.trackId !== value.initialTrackId) context.addIssue({ code: "custom", path: ["trackId"], message: "must equal initialTrackId" });
  if ((value.state === "DELETED") !== (value.deletedAt !== undefined)) context.addIssue({ code: "custom", path: ["deletedAt"], message: "must be present only for deleted projects" });
});

export const CurrentPointersSchema = z.object({
  raw: AssetRefSchema.optional(), working: AssetRefSchema.optional(), transcriptionAudio: AssetRefSchema.optional(),
  enhanced: AssetRefSchema.optional(), tuned: AssetRefSchema.optional(), workingPreview: AssetRefSchema.optional(),
  tunedPreview: AssetRefSchema.optional(), waveform: AssetRefSchema.optional(), transcript: VersionedRefSchema.optional(),
  editList: VersionedRefSchema.optional(), analysis: VersionedRefSchema.optional(), tune: VersionedRefSchema.optional(),
  export: VersionedRefSchema.optional(),
}).strict();

export const TrackRecordSchema = AuthorizedBase.extend({
  schemaVersion: z.literal("studio-track/1"), version: VersionSchema, profileRef: VersionedRefSchema,
  status: OperationStateSchema, statusSequence: PositiveSafeIntegerSchema, costState: CostStateSchema,
  current: CurrentPointersSchema,
}).strict();

export const TrackStatusHistorySchema = DomainBase.extend({
  schemaVersion: z.literal("studio-track-status/1"), sequence: PositiveSafeIntegerSchema,
  aggregateVersion: VersionSchema, occurredAt: Rfc3339Schema, correlationId: ClientIdentitySchema,
  status: OperationStateSchema, jobId: JobIdSchema.optional(), acceptedAssets: z.array(AssetRefSchema).max(32),
  costState: CostStateSchema,
}).strict();

const AssetJobInput = z.object({ kind: z.literal("ASSET"), asset: AssetRefSchema, configurationRefs: z.array(VersionedRefSchema).max(32) }).strict();
const UploadJobInput = z.object({ kind: z.literal("UPLOAD"), uploadId: DomainIdSchema, uploadVersion: VersionSchema,
  declarationChecksumSha256: Sha256Schema, object: VersionedObjectRefSchema,
  configurationRefs: z.array(VersionedRefSchema).min(1).max(32) }).strict();
const JobInput = z.discriminatedUnion("kind", [AssetJobInput, UploadJobInput]);
const OutcomeRef = z.object({ status: OperationStateSchema, checksumSha256: Sha256Schema, payloadRef: PayloadRefSchema.optional() }).strict();
export const JobRecordSchema = AuthorizedBase.extend({
  schemaVersion: z.literal("studio-job/1"), version: VersionSchema, jobId: JobIdSchema, jobType: JobTypeSchema,
  immutableInputHash: Sha256Schema, inputs: z.array(JobInput).min(1).max(32), profileRef: VersionedRefSchema,
  operationConfigurationRef: VersionedRefSchema, state: OperationStateSchema, timeoutAt: Rfc3339Schema,
  latestAttempt: SafeUintSchema, outcome: OutcomeRef.optional(), terminalError: StableErrorRecordSchema.optional(),
  correlationId: ClientIdentitySchema,
}).strict();

const ComponentProvenance = z.object({ name: z.string().min(1), version: z.string().min(1), imageDigest: Sha256Schema.optional() }).strict();
const ModelProvenance = z.object({ id: z.string().min(1), version: z.string().min(1), artifactSha256: Sha256Schema.optional() }).strict();
export const AttemptRecordSchema = DomainBase.extend({
  schemaVersion: z.literal("studio-attempt/1"), jobId: JobIdSchema, attempt: PositiveSafeIntegerSchema,
  immutableInputHash: Sha256Schema, state: OperationStateSchema, startedAt: Rfc3339Schema,
  completedAt: Rfc3339Schema.optional(), componentProvenance: z.array(ComponentProvenance).max(32),
  modelProvenance: z.array(ModelProvenance).max(32), providerIdentity: z.string().min(1).max(512).optional(),
  candidateRefs: z.array(PayloadRefSchema).max(32), retryDecision: z.enum(["NONE", "RETRY", "EXHAUSTED"]),
  stableError: StableErrorRecordSchema.optional(), fallbackOutcome: z.string().min(1).max(128).optional(),
  correlationId: ClientIdentitySchema,
}).strict();

export const RecordedOutcomeSchema = z.object({
  kind: z.enum(["PROJECT_CREATED", "PROJECT_DELETED", "UPLOAD_AUTHORIZED", "UPLOAD_COMPLETED", "TRACK_TRANSITION", "ASSET_ACCEPTED", "EVENT_CONSUMED", "OUTBOX_PUBLISHED"]),
  statusCode: z.number().int().min(100).max(599), projectId: DomainIdSchema, trackId: DomainIdSchema.optional(),
  uploadId: DomainIdSchema.optional(), uploadVersion: VersionSchema.optional(),
  aggregateVersion: VersionSchema, statusSequence: PositiveSafeIntegerSchema.optional(),
  asset: AssetRefSchema.optional(), eventId: DomainIdSchema.optional(), occurredAt: Rfc3339Schema,
}).strict();

export const RequestRecordSchema = AuthorizedBase.extend({
  schemaVersion: z.literal("studio-request/1"), requestId: ClientIdentitySchema,
  operation: z.string().min(1).max(128), immutableRequestHash: Sha256Schema, correlationId: ClientIdentitySchema,
  recordedOutcomeChecksum: Sha256Schema, recordedOutcome: RecordedOutcomeSchema, completedAt: Rfc3339Schema,
}).strict();

export const CreateRequestRecordSchema = z.object({
  application: z.literal("studio"), schemaVersion: z.literal("studio-create-request/1"),
  ownerSubHash: Sha256Schema, requestId: ClientIdentitySchema, operation: z.literal("CREATE_PROJECT"),
  immutableRequestHash: Sha256Schema, correlationId: ClientIdentitySchema,
  recordedOutcomeChecksum: Sha256Schema, recordedOutcome: RecordedOutcomeSchema, completedAt: Rfc3339Schema,
}).strict();

export const OutboxRecordSchema = DomainBase.extend({
  schemaVersion: z.literal("studio-outbox/1"), eventId: DomainIdSchema, eventType: StudioEventTypeSchema,
  eventSchemaVersion: z.literal("job-event/1"), occurredAt: Rfc3339Schema,
  aggregateType: z.enum(["PROJECT", "TRACK", "JOB"]), aggregateId: z.string().min(1).max(128),
  aggregateVersion: VersionSchema, statusSequence: PositiveSafeIntegerSchema.optional(),
  correlationId: ClientIdentitySchema, jobId: JobIdSchema.optional(), attempt: PositiveSafeIntegerSchema.optional(),
  payloadRef: PayloadRefSchema.optional(), publishState: z.enum(["PENDING", "PUBLISHED"]),
  publishedAt: Rfc3339Schema.optional(), publishReceiptChecksum: Sha256Schema.optional(),
  ttlEpochSeconds: PositiveSafeIntegerSchema.optional(),
}).strict().superRefine((value, context) => {
  const publishedFields = value.publishedAt !== undefined && value.publishReceiptChecksum !== undefined && value.ttlEpochSeconds !== undefined;
  if ((value.publishState === "PUBLISHED") !== publishedFields) context.addIssue({ code: "custom", path: ["publishState"], message: "published outbox records require receipt, time, and TTL; pending records forbid them" });
  const isJobEvent = value.eventType.startsWith("studio.job.");
  if (isJobEvent !== (value.jobId !== undefined && value.attempt !== undefined)) context.addIssue({ code: "custom", path: ["jobId"], message: "job events require jobId and attempt; non-job events forbid them" });
});

export const JobEventSchema = z.object({
  schemaVersion: z.literal("job-event/1"), eventId: DomainIdSchema, eventType: StudioEventTypeSchema,
  occurredAt: Rfc3339Schema, correlationId: ClientIdentitySchema, projectId: DomainIdSchema,
  trackId: DomainIdSchema, aggregateType: z.enum(["PROJECT", "TRACK", "JOB"]),
  aggregateId: z.string().min(1).max(128), jobId: JobIdSchema.optional(), attempt: PositiveSafeIntegerSchema.optional(),
  aggregateVersion: VersionSchema, statusSequence: PositiveSafeIntegerSchema.optional(), payloadRef: PayloadRefSchema.optional(),
}).strict().superRefine((value, context) => {
  const isJobEvent = value.eventType.startsWith("studio.job.");
  if (isJobEvent !== (value.jobId !== undefined && value.attempt !== undefined)) {
    context.addIssue({ code: "custom", path: ["jobId"], message: "job events require jobId and attempt; non-job events forbid them" });
  }
});

export const ConsumedEventRecordSchema = z.object({
  application: z.literal("studio"), schemaVersion: z.literal("studio-consumed-event/1"),
  consumerName: z.string().regex(/^[a-z0-9-]{1,64}$/u), eventId: DomainIdSchema, immutableEventHash: Sha256Schema,
  correlationId: ClientIdentitySchema, recordedOutcomeChecksum: Sha256Schema, recordedOutcome: RecordedOutcomeSchema,
  resultingJobId: JobIdSchema.optional(), resultingAttempt: PositiveSafeIntegerSchema.optional(), completedAt: Rfc3339Schema,
  ttlEpochSeconds: PositiveSafeIntegerSchema,
}).strict();

export type ProjectRecord = z.infer<typeof ProjectRecordSchema>;
export type TrackRecord = z.infer<typeof TrackRecordSchema>;
export type TrackStatusHistory = z.infer<typeof TrackStatusHistorySchema>;
export type JobRecord = z.infer<typeof JobRecordSchema>;
export type AttemptRecord = z.infer<typeof AttemptRecordSchema>;
export type RecordedOutcome = z.infer<typeof RecordedOutcomeSchema>;
export type RequestRecord = z.infer<typeof RequestRecordSchema>;
export type CreateRequestRecord = z.infer<typeof CreateRequestRecordSchema>;
export type OutboxRecord = z.infer<typeof OutboxRecordSchema>;
export type JobEvent = z.infer<typeof JobEventSchema>;
export type ConsumedEventRecord = z.infer<typeof ConsumedEventRecordSchema>;
