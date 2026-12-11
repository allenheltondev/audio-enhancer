import { z } from "zod";
import { ClientIdentitySchema, DomainIdSchema, PositiveSafeIntegerSchema, Sha256Schema, VersionSchema } from "./scalars.js";
import { RawContentTypeSchema } from "./uploads.js";

const BaseMutation = z.object({
  schemaVersion: z.literal("mutation/1"),
  requestId: ClientIdentitySchema,
});
const Ref = z.object({ id: DomainIdSchema, version: VersionSchema, checksumSha256: Sha256Schema }).strict();

export const ProjectCreateMutationSchema = BaseMutation.extend({
  operation: z.literal("CREATE_PROJECT"),
  expectedProjectVersion: z.null(),
}).strict();
export const ProjectDeleteMutationSchema = BaseMutation.extend({
  operation: z.literal("DELETE_PROJECT"), projectId: DomainIdSchema, expectedProjectVersion: VersionSchema,
}).strict();
export const UploadAuthorizationMutationSchema = BaseMutation.extend({
  operation: z.literal("AUTHORIZE_UPLOAD"), projectId: DomainIdSchema, trackId: DomainIdSchema,
  expectedProjectVersion: VersionSchema, expectedTrackVersion: VersionSchema, expectedUploadVersion: z.null(),
  declaration: z.object({ byteLength: PositiveSafeIntegerSchema, contentType: RawContentTypeSchema,
    checksumSha256: Sha256Schema, originalFilename: z.string().min(1).max(255).optional() }).strict(),
}).strict();
export const UploadCompleteMutationSchema = BaseMutation.extend({
  operation: z.literal("COMPLETE_UPLOAD"), projectId: DomainIdSchema, trackId: DomainIdSchema,
  uploadId: DomainIdSchema, expectedProjectVersion: VersionSchema, expectedTrackVersion: VersionSchema,
  expectedUploadVersion: VersionSchema,
}).strict();
export const TranscriptPatchMutationSchema = BaseMutation.extend({
  operation: z.literal("PATCH_TRANSCRIPT"), projectId: DomainIdSchema, trackId: DomainIdSchema,
  expectedTranscriptVersion: VersionSchema, patchRef: Ref,
}).strict();
export const EditListSaveMutationSchema = BaseMutation.extend({
  operation: z.literal("SAVE_EDIT_LIST"), projectId: DomainIdSchema, trackId: DomainIdSchema,
  expectedEditListVersion: VersionSchema, transcriptVersion: VersionSchema.optional(),
  analysisVersion: VersionSchema.optional(), editListRef: Ref,
}).strict();
export const AnalysisRequestMutationSchema = BaseMutation.extend({
  operation: z.literal("REQUEST_ANALYSIS"), projectId: DomainIdSchema, trackId: DomainIdSchema,
  expectedAnalysisVersion: VersionSchema.nullable(), source: Ref,
}).strict();
export const EnhancementRequestMutationSchema = BaseMutation.extend({
  operation: z.literal("REQUEST_ENHANCEMENT"), projectId: DomainIdSchema, trackId: DomainIdSchema,
  expectedTrackVersion: VersionSchema, working: Ref,
}).strict();
export const TuneRequestMutationSchema = BaseMutation.extend({
  operation: z.literal("REQUEST_TUNE"), projectId: DomainIdSchema, trackId: DomainIdSchema,
  expectedTuneVersion: VersionSchema.nullable(), analysis: Ref, notes: z.string().max(4_000),
}).strict();
export const ExportRequestMutationSchema = BaseMutation.extend({
  operation: z.literal("REQUEST_EXPORT"), projectId: DomainIdSchema, trackId: DomainIdSchema,
  expectedExportVersion: z.null(), source: Ref, editList: Ref, tune: Ref.nullable(),
}).strict();
export const AssetStarMutationSchema = BaseMutation.extend({
  operation: z.literal("SET_ASSET_STAR"), projectId: DomainIdSchema, trackId: DomainIdSchema,
  assetId: DomainIdSchema, expectedAssetManifestVersion: VersionSchema, starred: z.boolean(),
}).strict();

export const MutationSchema = z.discriminatedUnion("operation", [
  ProjectCreateMutationSchema, ProjectDeleteMutationSchema, UploadAuthorizationMutationSchema,
  UploadCompleteMutationSchema, TranscriptPatchMutationSchema, EditListSaveMutationSchema,
  AnalysisRequestMutationSchema, EnhancementRequestMutationSchema, TuneRequestMutationSchema,
  ExportRequestMutationSchema, AssetStarMutationSchema,
]);
export type Mutation = z.infer<typeof MutationSchema>;
