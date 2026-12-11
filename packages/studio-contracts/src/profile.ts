import { z } from "zod";
import { PositiveSafeIntegerSchema, SafeUintSchema, Sha256Schema, VersionSchema } from "./scalars.js";

const ArtifactRef = z.object({
  id: z.string().min(1).max(512), version: z.string().min(1).max(128), checksumSha256: Sha256Schema.nullable(),
}).strict();
const PinState = z.discriminatedUnion("state", [
  z.object({ state: z.literal("UNRESOLVED") }).strict(),
  z.object({ state: z.literal("PINNED"), ref: ArtifactRef }).strict(),
]);
const ArtifactPins = z.object({
  decoder: PinState, resampler: PinState, transcriptionConverter: PinState, customVocabulary: PinState,
  fillerList: PinState, transcriptNormalizer: PinState, opusEncoder: PinState, analysisEngine: PinState,
  speechPresence: PinState, dnsmosArtifact: PinState, bedrockModel: PinState, strictTuneSchema: PinState,
  preset: PinState, dspRuntime: PinState, exportRuntime: PinState, priceSnapshot: PinState,
}).strict();

const PendingEnhancement = z.object({
  state: z.literal("PENDING_TASK_1_5"), evidence: z.null(), reasonCode: z.literal("ENHANCEMENT_ENVELOPE_UNMEASURED"),
}).strict();
const ActiveEnhancement = z.object({
  state: z.literal("ACTIVE"),
  evidence: z.object({ artifactId: z.string().min(1), version: z.string().min(1), checksumSha256: Sha256Schema, endpointConfig: ArtifactRef, model: ArtifactRef, container: ArtifactRef }).strict(),
  measured: z.object({
    maxRequestObjectBytes: PositiveSafeIntegerSchema, maxPayloadBytes: PositiveSafeIntegerSchema,
    maxProcessingDurationSamples: PositiveSafeIntegerSchema, queueTimeoutSeconds: PositiveSafeIntegerSchema,
    providerTimeoutSeconds: PositiveSafeIntegerSchema,
  }).strict(),
  budgets: z.object({
    maxRequestObjectBytes: PositiveSafeIntegerSchema, maxPayloadBytes: PositiveSafeIntegerSchema,
    maxDurationSamples: PositiveSafeIntegerSchema, coreSamples: PositiveSafeIntegerSchema,
    contextSamples: SafeUintSchema,
  }).strict(),
}).strict().superRefine((value, context) => {
  const { measured, budgets } = value;
  if (budgets.maxRequestObjectBytes > measured.maxRequestObjectBytes) context.addIssue({ code: "custom", path: ["budgets", "maxRequestObjectBytes"], message: "budget exceeds evidence" });
  if (budgets.maxPayloadBytes > measured.maxPayloadBytes) context.addIssue({ code: "custom", path: ["budgets", "maxPayloadBytes"], message: "budget exceeds evidence" });
  if (budgets.maxDurationSamples > measured.maxProcessingDurationSamples || budgets.maxDurationSamples >= 238_140_000) context.addIssue({ code: "custom", path: ["budgets", "maxDurationSamples"], message: "duration budget exceeds evidence or track limit" });
  if (budgets.coreSamples + 2 * budgets.contextSamples > budgets.maxDurationSamples) context.addIssue({ code: "custom", path: ["budgets"], message: "core plus context exceeds duration budget" });
});
export const EnhancementEnvelopeSchema = z.discriminatedUnion("state", [PendingEnhancement, ActiveEnhancement]);
export type ActiveEnhancementEnvelope = z.infer<typeof ActiveEnhancement>;

export const ProcessingProfileSchema = z.object({
  schemaVersion: z.literal("studio-processing-profile/1"), profileId: z.literal("studio-v1"), version: VersionSchema,
  activationState: z.enum(["WORKING_ONLY", "FULL"]),
  ingest: z.object({ acceptedFormats: z.tuple([z.literal("WAV"), z.literal("MP3"), z.literal("M4A_AAC"), z.literal("FLAC")]), acceptedContentTypes: z.tuple([z.literal("audio/wav"), z.literal("audio/mpeg"), z.literal("audio/mp4"), z.literal("audio/flac")]), maximumUploadBytes: z.literal(2_147_483_648), maximumDurationSamples: PositiveSafeIntegerSchema, uploadAuthorizationMaximumSeconds: z.literal(900), maximumChannels: z.literal(8), maximumSampleRateHz: z.literal(192_000), maximumProbeOutputBytes: z.literal(1_048_576), maximumDecodeWallSeconds: z.literal(900), maximumDecodeStderrBytes: z.literal(1_048_576), temporaryStorageBytes: z.literal(6_442_450_944) }).strict(),
  canonicalization: z.object({ sampleRateHz: z.literal(44_100), channels: z.literal(1), bitDepth: z.literal(24), accumulation: z.literal("FLOAT64_FIXED_ORDER"), resamplerQuality: z.literal("SOXR_VHQ"), resamplerPrecisionBits: z.literal(28), phaseResponse: z.literal(50), quantization: z.literal("SIGNED_24_DETERMINISTIC"), randomDither: z.literal(false), riffChunkOrder: z.literal("CANONICAL") }).strict(),
  transcription: z.object({ sampleRateHz: z.literal(44_100), channels: z.literal(1), bitDepth: z.literal(16), mediaFormat: z.literal("wav"), defaultMaximumSpeakers: z.literal(2), maximumSpeakers: z.discriminatedUnion("state", [z.object({ state: z.literal("UNRESOLVED") }).strict(), z.object({ state: z.literal("PINNED"), value: z.number().int().min(2).max(30) }).strict()]), lowConfidenceThreshold: z.literal(0.8), unknownSpeakerLabel: z.literal("speaker_unknown"), timestampMapping: z.literal("floor((milliseconds*441+5)/10)") }).strict(),
  preview: z.object({ container: z.literal("OGG"), codec: z.literal("OPUS"), channels: z.literal(1), bitrateBps: z.literal(112_000), decodedSampleRateHz: z.literal(48_000), frameDurationMilliseconds: z.literal(20), mappingNumerator: z.literal(160), mappingDenominator: z.literal(147), mappingHalfUp: z.literal(73) }).strict(),
  analysis: z.object({ windowSamples: z.literal(220_500), metricFamilies: z.tuple([z.literal("LOUDNESS"), z.literal("PEAK"), z.literal("NOISE"), z.literal("SPEECH_LEVEL"), z.literal("SPECTRAL_BALANCE"), z.literal("SIBILANCE"), z.literal("PLOSIVES"), z.literal("REVERBERATION_PROXY"), z.literal("CREST_FACTOR"), z.literal("DYNAMIC_RANGE")]), nonFinitePolicy: z.literal("TYPED_UNAVAILABLE") }).strict(),
  dnsmos: z.object({ identifier: z.literal("microsoft-dnsmos-p835-sig-bak-ovr"), studioModelVersion: z.literal(1), targetWindowSamples: z.literal(882_000), directRemainderMinimumSamples: z.literal(661_500), minimumSigDelta: z.literal(-0.1), materiallyNegativeBelow: z.literal(-0.02), maximumMateriallyNegativeFraction: z.literal(0.1) }).strict(),
  tuning: z.object({ modelTimeoutSeconds: z.literal(60), maximumModelAttempts: z.literal(3), maximumSchemaValidRenders: z.literal(3), maximumRepairs: z.literal(10), maximumAllRepairSamples: z.literal(5_292_000), maximumAllRepairFraction: z.literal(0.1), maximumEnhancementRepairSamples: z.literal(2_646_000), maximumEnhancementRepairFraction: z.literal(0.05), reinsertionCrossfadeSamples: z.literal(1_103), localityToleranceFullScale: z.literal(0.0001), processorOrder: z.tuple([z.literal("GAIN"), z.literal("EQUALIZER"), z.literal("COMPRESSOR"), z.literal("DEESSER"), z.literal("TRUE_PEAK_LIMITER")]) }).strict(),
  editing: z.object({ intervalSemantics: z.literal("HALF_OPEN"), joinMaximumSamples: z.literal(441), zeroCrossingTie: z.literal("EARLIER_SOURCE_SAMPLE"), overlapShape: z.literal("EQUAL_POWER") }).strict(),
  export: z.object({ targetLufs: z.literal(-19), mp3BitrateBps: z.literal(320_000), programNormalizationPasses: z.literal(2), programNormalizationApplications: z.literal(1), formats: z.tuple([z.literal("WAV"), z.literal("MP3"), z.literal("SRT"), z.literal("WEBVTT")]) }).strict(),
  runtime: z.object({ nonGpuFargateThresholdSamples: z.literal(238_140_000), statusPublicationMaximumSeconds: z.literal(10), enhancementInstanceType: z.literal("ml.g6.xlarge"), enhancementMinimumCapacity: z.literal(0) }).strict(),
  enhancementEnvelope: EnhancementEnvelopeSchema,
  artifactPins: ArtifactPins,
}).strict().superRefine((value, context) => {
  const unresolved = Object.values(value.artifactPins).some((pin) => pin.state === "UNRESOLVED") || value.transcription.maximumSpeakers.state === "UNRESOLVED";
  if (value.activationState === "FULL" && (value.enhancementEnvelope.state !== "ACTIVE" || unresolved)) context.addIssue({ code: "custom", path: ["activationState"], message: "FULL requires active measured enhancement and all artifact pins" });
});

export type ProcessingProfile = z.infer<typeof ProcessingProfileSchema>;
