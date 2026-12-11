import { z } from "zod";
import {
  AssetRefSchema, ClientIdentitySchema, DomainIdSchema, DurationRationalSchema, JobIdSchema,
  PayloadRefSchema, PositiveSafeIntegerSchema, Rfc3339Schema, SampleIntervalSchema, Sha256Schema,
  VersionedRefSchema, VersionSchema,
} from "./scalars.js";

export const AssetKindSchema = z.enum(["RAW", "WORKING", "TRANSCRIPTION", "ENHANCED", "TUNED", "PREVIEW", "WAVEFORM", "RENDER", "CAPTION"]);
export const AssetStateSchema = z.enum(["CANDIDATE", "ACCEPTED", "REJECTED"]);
export const MediaFactsSchema = z.object({
  container: z.enum(["WAV", "MP3", "M4A", "AAC", "FLAC", "OGG", "JSON", "SRT", "WEBVTT"]),
  codec: z.string().min(1).max(64), channels: PositiveSafeIntegerSchema, sampleRateHz: PositiveSafeIntegerSchema,
  bitDepth: PositiveSafeIntegerSchema.optional(), sampleCount: PositiveSafeIntegerSchema.optional(),
  duration: DurationRationalSchema,
}).strict();

const ComponentRef = z.object({ name: z.string().min(1), version: z.string().min(1), imageDigest: Sha256Schema }).strict();
const ModelRef = z.object({ id: z.string().min(1), version: z.string().min(1), artifactSha256: Sha256Schema.optional() }).strict();
export const LineageEdgeSchema = z.object({
  parent: AssetRefSchema, relation: z.literal("DERIVED_FROM"), component: ComponentRef,
  configurations: z.array(VersionedRefSchema).max(32), correlationId: ClientIdentitySchema,
}).strict();

const ProxyFacts = z.object({
  source: AssetRefSchema, sourceRange: SampleIntervalSchema, bitrateBps: z.literal(112_000),
  decodedRateHz: z.literal(48_000), encoderBuild: VersionedRefSchema, settingsChecksumSha256: Sha256Schema,
  mappingVersion: z.string().min(1), encoderDelayFrames: z.number().int().nonnegative(),
  endPaddingFrames: z.number().int().nonnegative(), decodedFrameCount: PositiveSafeIntegerSchema,
  pageIndexRef: PayloadRefSchema,
}).strict();

export const AssetManifestSchema = z.object({
  application: z.literal("studio"), schemaVersion: z.literal("asset-manifest/1"),
  projectId: DomainIdSchema, trackId: DomainIdSchema, ownerSub: z.string().min(1).max(256),
  assetId: DomainIdSchema, version: VersionSchema, kind: AssetKindSchema, state: AssetStateSchema,
  bucket: z.string().min(3).max(63), key: z.string().min(1).max(1024).refine((key) => !key.startsWith("/")),
  checksumSha256: Sha256Schema, byteLength: PositiveSafeIntegerSchema, s3VersionId: z.string().min(1).max(1_024).optional(), media: MediaFactsSchema,
  proxy: ProxyFacts.optional(), inputs: z.array(AssetRefSchema).max(32), profileRef: VersionedRefSchema,
  jobId: JobIdSchema, correlationId: ClientIdentitySchema, components: z.array(ComponentRef).min(1).max(32),
  models: z.array(ModelRef).max(32), configurations: z.array(VersionedRefSchema).max(32),
  lineage: z.array(LineageEdgeSchema).max(64), costRefs: z.array(VersionedRefSchema).max(64),
  createdAt: Rfc3339Schema, acceptedAt: Rfc3339Schema.optional(),
}).strict().superRefine((value, context) => {
  if ((value.state === "ACCEPTED") !== (value.acceptedAt !== undefined)) {
    context.addIssue({ code: "custom", path: ["acceptedAt"], message: "must be present only for accepted assets" });
  }
  if (value.kind === "RAW" && value.state === "ACCEPTED" && value.s3VersionId === undefined) context.addIssue({ code: "custom", path: ["s3VersionId"], message: "accepted Raw assets require an S3 VersionId" });
  if (value.kind === "RAW") {
    if (value.inputs.length !== 0 || value.lineage.length !== 0) context.addIssue({ code: "custom", path: ["lineage"], message: "raw assets cannot have parents" });
  } else {
    if (value.inputs.length === 0) context.addIssue({ code: "custom", path: ["inputs"], message: "derived assets require inputs" });
    const parents = new Set(value.lineage.map((edge) => `${edge.parent.assetId}:${edge.parent.version}:${edge.parent.checksumSha256}`));
    const inputs = new Set(value.inputs.map((input) => `${input.assetId}:${input.version}:${input.checksumSha256}`));
    if (parents.size !== value.lineage.length || inputs.size !== value.inputs.length || parents.size !== inputs.size) {
      context.addIssue({ code: "custom", path: ["lineage"], message: "direct inputs and lineage edges must be unique and set-equal" });
    }
    for (const input of value.inputs) {
      if (!parents.has(`${input.assetId}:${input.version}:${input.checksumSha256}`)) context.addIssue({ code: "custom", path: ["lineage"], message: "every input requires a matching direct lineage edge" });
    }
    for (const edge of value.lineage) {
      if (!inputs.has(`${edge.parent.assetId}:${edge.parent.version}:${edge.parent.checksumSha256}`)) context.addIssue({ code: "custom", path: ["lineage"], message: "every direct lineage edge requires a matching input" });
    }
  }
  if (["WORKING", "ENHANCED", "TUNED"].includes(value.kind)) {
    if (value.media.container !== "WAV" || value.media.codec !== "PCM" || value.media.channels !== 1 || value.media.sampleRateHz !== 44_100 || value.media.bitDepth !== 24 || value.media.sampleCount === undefined) {
      context.addIssue({ code: "custom", path: ["media"], message: "aligned audio must be mono 44100 Hz PCM-24 WAV with sampleCount" });
    }
  }
  if (value.kind === "TRANSCRIPTION" && (value.media.container !== "WAV" || value.media.codec !== "PCM" || value.media.channels !== 1 || value.media.sampleRateHz !== 44_100 || value.media.bitDepth !== 16 || value.media.sampleCount === undefined)) {
    context.addIssue({ code: "custom", path: ["media"], message: "transcription audio must be mono 44100 Hz PCM-16 WAV with sampleCount" });
  }
  if ((value.kind === "PREVIEW") !== (value.proxy !== undefined)) context.addIssue({ code: "custom", path: ["proxy"], message: "proxy facts are required only for preview assets" });
});

export type MediaFacts = z.infer<typeof MediaFactsSchema>;
export type AssetManifest = z.infer<typeof AssetManifestSchema>;
