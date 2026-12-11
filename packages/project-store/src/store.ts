import {
  AssetManifestSchema, AttemptRecordSchema, ConsumedEventRecordSchema, CreateRequestRecordSchema,
  JobEventSchema, JobRecordSchema, OperationStateSchema, OutboxRecordSchema, ProjectCreateMutationSchema,
  ProjectDeleteMutationSchema, ProjectRecordSchema, RecordedOutcomeSchema, RequestRecordSchema,
  StableApiErrorSchema, TrackRecordSchema, TrackStatusHistorySchema, UploadAuthorizationMutationSchema,
  UploadCompleteMutationSchema, UploadRecordSchema,
  type AssetManifest, type AssetRef, type AttemptRecord, type CreateRequestRecord, type JobEvent, type JobRecord,
  type OutboxRecord, type ProjectRecord, type RecordedOutcome, type RequestRecord,
  type StableApiError, type TrackRecord, type TrackStatusHistory, type UploadRecord,
  type MediaInspection, type VersionedObjectRef, type VersionedRef,
} from "@studio/contracts";
import { canonicalHash, equalOwner, immutableRequestHash, ownerSubHash } from "./canonical.js";
import {
  assetKey, attemptKey, createRequestKey, eventResultKey, jobKey, outboxKey, projectKey, requestKey,
  statusKey, trackKey, uploadKey, type ItemKey,
} from "./keys.js";
import { validateLineageClosure } from "./lineage.js";
import type { AtomicRepository, StoredItem, TransactionPlan } from "./repository.js";

export type StoreResult<T> = { ok: true; value: T; replayed: boolean } | { ok: false; error: StableApiError };
type CreateMutation = ReturnType<typeof ProjectCreateMutationSchema.parse>;
type DeleteMutation = ReturnType<typeof ProjectDeleteMutationSchema.parse>;
type UploadAuthorizationMutation = ReturnType<typeof UploadAuthorizationMutationSchema.parse>;
type UploadCompleteMutation = ReturnType<typeof UploadCompleteMutationSchema.parse>;
type OperationState = ReturnType<typeof OperationStateSchema.parse>;
type AssetPointerName = "raw" | "working" | "transcriptionAudio" | "enhanced" | "tuned" | "workingPreview" | "tunedPreview" | "waveform";

export interface ProjectStoreDependencies {
  repository: AtomicRepository;
  nextUlid(): string;
  now(): string;
  profileRef: VersionedRef;
}
export interface ProjectAggregate { project: ProjectRecord; track: TrackRecord }
export interface CreateProjectCommand { principalSub: string; correlationId: string; mutation: CreateMutation }
export interface DeleteProjectOutcome { kind: "PROJECT_DELETED"; statusCode: 204; occurredAt: string }
export interface DeleteProjectCommand { principalSub: string; correlationId: string; mutation: DeleteMutation }
export interface ResolveTrackCommand { principalSub: string; correlationId: string; projectId: string; requestedTrackId?: string }
export interface CreateUploadRecordCommand {
  principalSub: string; correlationId: string; mutation: UploadAuthorizationMutation; uploadId: string; assetId: string;
  bucket: string; key: string; extension: "wav" | "mp3" | "m4a" | "flac"; policyChecksumSha256: string;
  issuedAt: string; expiresAt: string;
}
export interface CompleteVerifiedRawUploadCommand {
  principalSub: string; correlationId: string; mutation: UploadCompleteMutation; object: VersionedObjectRef;
  inspection: MediaInspection; verifierComponent: { name: string; version: string; imageDigest: string };
  verifierConfiguration: VersionedRef; canonicalizationConfiguration: VersionedRef; completedAt: string;
}
export interface TrackTransitionCommand {
  principalSub: string; correlationId: string; projectId: string; trackId: string; requestId: string;
  expectedProjectVersion: number; expectedTrackVersion: number; nextStatus: OperationState;
  jobId?: string;
}
export interface AcceptAssetCommand {
  principalSub: string; correlationId: string; projectId: string; trackId: string; requestId: string;
  expectedProjectVersion: number; expectedTrackVersion: number; pointer: AssetPointerName;
  candidate: AssetManifest;
}
export interface ConsumeJobEventCommand {
  consumerName: string; event: JobEvent; expectedTrackVersion: number; attemptRecord: AttemptRecord;
  ttlEpochSeconds: number;
}
export interface MarkOutboxPublishedCommand {
  projectId: string; eventId: string; correlationId: string; publishReceiptChecksum: string; publishedAt: string; ttlEpochSeconds: number;
}

const ERROR_MESSAGES: Record<StableApiError["code"], string> = {
  UNAUTHORIZED: "Authentication is required.", NOT_FOUND: "Project was not found.",
  V1_MULTITRACK_UNSUPPORTED: "Version 1 supports only the initial Track.", VERSION_CONFLICT: "The expected version is stale.",
  IDEMPOTENCY_CONFLICT: "The request identity was reused with different immutable inputs.", UNKNOWN_FIELD_INVALID: "The request contains an unknown field.",
  UPLOAD_SIZE_INVALID: "Upload size is invalid.", UPLOAD_CHECKSUM_INVALID: "Upload checksum is invalid.",
  UPLOAD_CONTENT_TYPE_INVALID: "Upload content type is invalid.", UPLOAD_FORMAT_INVALID: "Upload format is invalid.",
  UPLOAD_DECODE_INVALID: "Upload cannot be decoded.", UPLOAD_CHANNELS_INVALID: "Upload channel count is invalid.",
  UPLOAD_SAMPLE_RATE_INVALID: "Upload sample rate is invalid.", UPLOAD_BIT_DEPTH_INVALID: "Upload bit depth is invalid.",
  UPLOAD_DURATION_INVALID: "Upload duration is invalid.", CANONICAL_MEDIA_INVALID: "Canonical media is invalid.",
  TRANSCRIPT_INVALID: "Transcript is invalid.", ASYNC_JOB_TIMEOUT: "The asynchronous job timed out.",
  ASYNC_PROVIDER_FAILED: "The asynchronous provider job failed.", SAMPLE_COUNT_MISMATCH: "Sample count does not match.",
  TUNE_SCHEMA_INVALID: "Tune proposal is invalid.", TUNE_LIMIT_EXCEEDED: "Tune proposal exceeds configured limits.",
  DNSMOS_VERSION_MISMATCH: "DNSMOS versions do not match.", DNSMOS_GATE_REJECTED: "DNSMOS quality gate rejected the candidate.",
  PROTECTED_SPEECH_CONFLICT: "The edit intersects protected speech.", EDITLIST_INVALID: "EditList is invalid.",
  LOUDNESS_UNAVAILABLE: "Program loudness is unavailable.", EXPORT_FAILED: "Export failed.", COST_PENDING: "Cost accounting is pending.",
  V1_RETRANSCRIPTION_REVIEW_RESET_REQUIRED: "Retranscription requires an explicit review reset.",
  ENHANCEMENT_ENVELOPE_UNMEASURED: "Enhancement envelope has not been measured.",
  UPLOAD_AUTHORIZATION_EXPIRED: "Upload authorization has expired.", UPLOAD_OBJECT_MISSING: "Upload object was not found.",
  UPLOAD_ALREADY_ACCEPTED: "A Raw Source has already been accepted.", UPLOAD_STORAGE_UNAVAILABLE: "Upload storage is temporarily unavailable.",
  REQUEST_INVALID: "The request is invalid.",
  ASSET_LINEAGE_INVALID: "Asset lineage is invalid.", PROJECT_STORE_UNAVAILABLE: "Project Store is temporarily unavailable.",
  INTERNAL_ERROR: "An internal Project Store invariant failed.",
};

function redactedDeletion(outcome: RecordedOutcome): DeleteProjectOutcome {
  return { kind: "PROJECT_DELETED", statusCode: 204, occurredAt: outcome.occurredAt };
}
function failure(code: StableApiError["code"], correlationId: string, currentVersion?: number): StoreResult<never> {
  return { ok: false, error: StableApiErrorSchema.parse({
    code, message: ERROR_MESSAGES[code], correlationId,
    ...(currentVersion === undefined ? {} : { details: { currentVersion } }),
  }) };
}
function item<T>(key: ItemKey, entityType: string, payload: T, indexed: Record<string, unknown> = {}): StoredItem {
  return { ...key, entityType, payload, ...indexed };
}
function payload<T>(stored: StoredItem | undefined, parse: (value: unknown) => T): T | undefined {
  return stored === undefined ? undefined : parse(stored.payload);
}
const POINTER_KINDS: Record<AssetPointerName, readonly AssetManifest["kind"][]> = {
  raw: ["RAW"], working: ["WORKING"], transcriptionAudio: ["TRANSCRIPTION"], enhanced: ["ENHANCED"],
  tuned: ["TUNED"], workingPreview: ["PREVIEW"], tunedPreview: ["PREVIEW"], waveform: ["WAVEFORM"],
};
function eventStatus(event: JobEvent, attempt: AttemptRecord): OperationState | undefined {
  if (event.aggregateType !== "JOB" || event.aggregateId !== event.jobId || attempt.completedAt === undefined && event.eventType !== "studio.job.requested") return undefined;
  if (event.eventType === "studio.job.requested" && attempt.state === "REQUESTED" && attempt.completedAt === undefined) return "REQUESTED";
  if (event.eventType === "studio.job.completed" && attempt.state === "SUCCEEDED" && attempt.completedAt !== undefined) return "SUCCEEDED";
  if (event.eventType === "studio.job.failed" && attempt.state === "FAILED" && attempt.completedAt !== undefined && attempt.stableError !== undefined) return "FAILED";
  return undefined;
}
function sameVersionedRef(left: VersionedRef, right: VersionedRef): boolean {
  return left.id === right.id && left.version === right.version && left.checksumSha256 === right.checksumSha256;
}
function hasAssetReference(references: readonly AssetRef[], expected: AssetRef | undefined): boolean {
  return expected !== undefined && references.some((reference) => reference.assetId === expected.assetId && reference.version === expected.version && reference.checksumSha256 === expected.checksumSha256);
}
function sourceMatchesPointer(candidate: AssetManifest, pointer: AssetPointerName, track: TrackRecord): boolean {
  if (!POINTER_KINDS[pointer].includes(candidate.kind)) return false;
  if (pointer === "raw") return track.current.raw === undefined;
  if (pointer === "working") return hasAssetReference(candidate.inputs, track.current.raw);
  if (pointer === "transcriptionAudio") return hasAssetReference(candidate.inputs, track.current.working);
  if (pointer === "enhanced") return hasAssetReference(candidate.inputs, track.current.working);
  if (pointer === "tuned") return hasAssetReference(candidate.inputs, track.current.enhanced);
  if (pointer === "workingPreview") return candidate.proxy !== undefined && hasAssetReference([candidate.proxy.source], track.current.working);
  if (pointer === "tunedPreview") return candidate.proxy !== undefined && hasAssetReference([candidate.proxy.source], track.current.tuned);
  return hasAssetReference(candidate.inputs, track.current.working) || hasAssetReference(candidate.inputs, track.current.tuned);
}
function expectedJobType(kind: AssetManifest["kind"]): JobRecord["jobType"] {
  if (kind === "RAW") return "VERIFY_UPLOAD";
  if (kind === "WORKING") return "CANONICALIZE";
  if (kind === "TRANSCRIPTION") return "TRANSCRIBE";
  if (kind === "ENHANCED") return "ENHANCE";
  if (kind === "TUNED") return "TUNE";
  if (kind === "PREVIEW" || kind === "WAVEFORM") return "BUILD_PROXY";
  return "EXPORT";
}
export function jobProvenanceChecksum(job: JobRecord): string {
  return canonicalHash({ jobId: job.jobId, jobType: job.jobType, immutableInputHash: job.immutableInputHash,
    inputs: job.inputs, profileRef: job.profileRef, operationConfigurationRef: job.operationConfigurationRef });
}
export function attemptProvenanceChecksum(attempt: AttemptRecord): string {
  return canonicalHash({ jobId: attempt.jobId, attempt: attempt.attempt, immutableInputHash: attempt.immutableInputHash,
    componentProvenance: attempt.componentProvenance, modelProvenance: attempt.modelProvenance });
}
function refKey(value: VersionedRef): string { return `${value.id}:${String(value.version)}:${value.checksumSha256}`; }
function componentKey(value: { name: string; version: string; imageDigest?: string | undefined }): string { return `${value.name}:${value.version}:${value.imageDigest ?? ""}`; }
function modelKey(value: { id: string; version: string; artifactSha256?: string | undefined }): string { return `${value.id}:${value.version}:${value.artifactSha256 ?? ""}`; }
function exactSet(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && new Set(left).size === left.length && new Set(right).size === right.length
    && left.every((value) => right.includes(value));
}
function base32Sha256(value: unknown): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  const bytes = Buffer.from(canonicalHash(value), "hex");
  let bits = 0; let buffer = 0; let output = "";
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte; bits += 8;
    while (bits >= 5) { output += alphabet[(buffer >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) output += alphabet[(buffer << (5 - bits)) & 31];
  return output;
}
function executionMatchesManifest(candidate: AssetManifest, job: JobRecord, attempt: AttemptRecord): boolean {
  if (candidate.jobId !== job.jobId || job.jobType !== expectedJobType(candidate.kind) || job.state !== "SUCCEEDED" || attempt.state !== "SUCCEEDED" || attempt.completedAt === undefined
    || job.latestAttempt !== attempt.attempt || job.immutableInputHash !== attempt.immutableInputHash
    || !sameVersionedRef(candidate.profileRef, job.profileRef)) return false;
  if (candidate.kind !== "RAW") {
    const jobInputs = job.inputs.filter((input) => input.kind === "ASSET").map((input) => input.asset);
    if (candidate.inputs.length !== jobInputs.length || candidate.inputs.some((input) => !hasAssetReference(jobInputs, input))) return false;
  }
  const expectedConfigurations = [...new Set([job.operationConfigurationRef, ...job.inputs.flatMap((input) => input.configurationRefs)].map(refKey))];
  if (!exactSet(candidate.configurations.map(refKey), expectedConfigurations)) return false;
  for (const edge of candidate.lineage) {
    const input = job.inputs.find((value) => value.kind === "ASSET" && hasAssetReference([value.asset], edge.parent));
    if (input === undefined || !exactSet(edge.configurations.map(refKey), input.configurationRefs.map(refKey))) return false;
  }
  if (!exactSet(candidate.components.map(componentKey), attempt.componentProvenance.map(componentKey))) return false;
  return exactSet(candidate.models.map(modelKey), attempt.modelProvenance.map(modelKey));
}

export class ProjectStore {
  readonly #repository: AtomicRepository;
  readonly #nextUlid: () => string;
  readonly #now: () => string;
  readonly #profileRef: VersionedRef;
  constructor(dependencies: ProjectStoreDependencies) {
    this.#repository = dependencies.repository; this.#nextUlid = dependencies.nextUlid;
    this.#now = dependencies.now; this.#profileRef = dependencies.profileRef;
  }

  async createProject(command: CreateProjectCommand): Promise<StoreResult<RecordedOutcome>> {
    try { return await this.#createProject(command); } catch { return failure("PROJECT_STORE_UNAVAILABLE", command.correlationId); }
  }
  async #createProject(command: CreateProjectCommand): Promise<StoreResult<RecordedOutcome>> {
    const parsed = ProjectCreateMutationSchema.safeParse(command.mutation);
    if (!parsed.success) return failure("REQUEST_INVALID", command.correlationId);
    const hash = immutableRequestHash(command.principalSub, parsed.data as Record<string, unknown>);
    const requestLookup = createRequestKey(ownerSubHash(command.principalSub), parsed.data.requestId);
    const existing = payload(await this.#repository.get(requestLookup), CreateRequestRecordSchema.parse);
    if (existing !== undefined) {
      if (existing.immutableRequestHash !== hash) return failure("IDEMPOTENCY_CONFLICT", command.correlationId);
      const resultingProject = payload(await this.#repository.get(projectKey(existing.recordedOutcome.projectId)), ProjectRecordSchema.parse);
      if (resultingProject === undefined || resultingProject.state === "DELETED" || !equalOwner(resultingProject.ownerSub, command.principalSub)) return failure("NOT_FOUND", command.correlationId);
      return { ok: true, value: existing.recordedOutcome, replayed: true };
    }

    const projectId = this.#nextUlid(); const trackId = this.#nextUlid(); const eventId = this.#nextUlid(); const now = this.#now();
    const project = ProjectRecordSchema.parse({ application: "studio", schemaVersion: "studio-project/1", projectId, trackId,
      ownerSub: command.principalSub, initialTrackId: trackId, state: "AWAITING_UPLOAD", projectVersion: 1, profileRef: this.#profileRef, createdAt: now });
    const track = TrackRecordSchema.parse({ application: "studio", schemaVersion: "studio-track/1", projectId, trackId,
      ownerSub: command.principalSub, version: 1, profileRef: this.#profileRef, status: "NOT_REQUESTED", statusSequence: 1,
      costState: "NOT_APPLICABLE", current: {}, createdAt: now });
    const status = TrackStatusHistorySchema.parse({ application: "studio", schemaVersion: "studio-track-status/1", projectId, trackId,
      createdAt: now, sequence: 1, aggregateVersion: 1, occurredAt: now, correlationId: command.correlationId,
      status: "NOT_REQUESTED", acceptedAssets: [], costState: "NOT_APPLICABLE" });
    const outcome = RecordedOutcomeSchema.parse({ kind: "PROJECT_CREATED", statusCode: 201, projectId, trackId,
      aggregateVersion: 1, statusSequence: 1, occurredAt: now });
    const outcomeChecksum = canonicalHash(outcome);
    const request = CreateRequestRecordSchema.parse({ application: "studio", schemaVersion: "studio-create-request/1",
      ownerSubHash: ownerSubHash(command.principalSub), requestId: parsed.data.requestId, operation: "CREATE_PROJECT",
      immutableRequestHash: hash, correlationId: command.correlationId,
      recordedOutcomeChecksum: outcomeChecksum, recordedOutcome: outcome, completedAt: now });
    const outbox = OutboxRecordSchema.parse({ application: "studio", schemaVersion: "studio-outbox/1", projectId, trackId,
      createdAt: now, eventId, eventType: "studio.project.created", eventSchemaVersion: "job-event/1", occurredAt: now,
      aggregateType: "PROJECT", aggregateId: projectId, aggregateVersion: 1, statusSequence: 1,
      correlationId: command.correlationId, publishState: "PENDING" });
    const plan: TransactionPlan = { checks: [], puts: [
      { item: item(requestLookup, "CREATE_REQUEST", request, { immutableRequestHash: hash }), condition: { kind: "NOT_EXISTS" } },
      { item: item(projectKey(projectId), "PROJECT", project, { ownerSub: command.principalSub, state: project.state, projectVersion: 1, initialTrackId: trackId }), condition: { kind: "NOT_EXISTS" } },
      { item: item(trackKey(projectId, trackId), "TRACK", track, { ownerSub: command.principalSub, version: 1, statusSequence: 1, hasRaw: false }), condition: { kind: "NOT_EXISTS" } },
      { item: item(statusKey(projectId, trackId, 1), "TRACK_STATUS", status), condition: { kind: "NOT_EXISTS" } },
      { item: item(outboxKey(projectId, eventId), "OUTBOX", outbox, { publishState: "PENDING", eventId }), condition: { kind: "NOT_EXISTS" } },
    ] };
    const execution = await this.#repository.execute(plan);
    if (execution.ok) return { ok: true, value: outcome, replayed: false };
    if (execution.reason === "RETRYABLE") return failure("PROJECT_STORE_UNAVAILABLE", command.correlationId);
    const raced = payload(await this.#repository.get(requestLookup), CreateRequestRecordSchema.parse);
    if (raced !== undefined) {
      if (raced.immutableRequestHash !== hash) return failure("IDEMPOTENCY_CONFLICT", command.correlationId);
      const resultingProject = payload(await this.#repository.get(projectKey(raced.recordedOutcome.projectId)), ProjectRecordSchema.parse);
      if (resultingProject === undefined || resultingProject.state === "DELETED" || !equalOwner(resultingProject.ownerSub, command.principalSub)) return failure("NOT_FOUND", command.correlationId);
      return { ok: true, value: raced.recordedOutcome, replayed: true };
    }
    return failure("PROJECT_STORE_UNAVAILABLE", command.correlationId);
  }

  async getProject(principalSub: string, correlationId: string, projectId: string): Promise<StoreResult<ProjectAggregate>> {
    try {
      const firstProject = payload(await this.#repository.get(projectKey(projectId)), ProjectRecordSchema.parse);
      if (firstProject === undefined || firstProject.state === "DELETED" || !equalOwner(firstProject.ownerSub, principalSub)) return failure("NOT_FOUND", correlationId);
      const [projectItem, trackItem] = await this.#repository.getMany([
        projectKey(projectId), trackKey(projectId, firstProject.initialTrackId),
      ]);
      const project = payload(projectItem, ProjectRecordSchema.parse);
      const track = payload(trackItem, TrackRecordSchema.parse);
      if (project === undefined || track === undefined || project.state === "DELETED"
        || project.initialTrackId !== track.trackId || !equalOwner(project.ownerSub, principalSub)
        || !equalOwner(track.ownerSub, principalSub)) return failure("NOT_FOUND", correlationId);
      return { ok: true, value: { project, track }, replayed: false };
    } catch { return failure("PROJECT_STORE_UNAVAILABLE", correlationId); }
  }

  async resolveInitialTrack(command: ResolveTrackCommand): Promise<StoreResult<ProjectAggregate>> {
    const aggregate = await this.getProject(command.principalSub, command.correlationId, command.projectId);
    if (!aggregate.ok) return aggregate;
    if (command.requestedTrackId !== undefined && command.requestedTrackId !== aggregate.value.project.initialTrackId) return failure("V1_MULTITRACK_UNSUPPORTED", command.correlationId);
    return aggregate;
  }

  async createUploadRecord(command: CreateUploadRecordCommand): Promise<StoreResult<UploadRecord>> {
    try {
      const parsed = UploadAuthorizationMutationSchema.safeParse(command.mutation);
      if (!parsed.success) return failure("REQUEST_INVALID", command.correlationId);
      const authorized = await this.resolveInitialTrack({ principalSub: command.principalSub, correlationId: command.correlationId,
        projectId: parsed.data.projectId, requestedTrackId: parsed.data.trackId });
      if (!authorized.ok) return authorized;
      const { project, track } = authorized.value;
      const hash = immutableRequestHash(command.principalSub, parsed.data as Record<string, unknown>);
      const lookup = requestKey(project.projectId, parsed.data.requestId);
      const prior = payload(await this.#repository.get(lookup), RequestRecordSchema.parse);
      if (prior !== undefined) {
        if (prior.immutableRequestHash !== hash) return failure("IDEMPOTENCY_CONFLICT", command.correlationId);
        if (prior.recordedOutcome.uploadId === undefined) return failure("INTERNAL_ERROR", command.correlationId);
        const replay = payload(await this.#repository.get(uploadKey(project.projectId, track.trackId, prior.recordedOutcome.uploadId)), UploadRecordSchema.parse);
        return replay === undefined ? failure("INTERNAL_ERROR", command.correlationId) : { ok: true, value: replay, replayed: true };
      }
      if (track.current.raw !== undefined) return failure("UPLOAD_ALREADY_ACCEPTED", command.correlationId);
      if (project.projectVersion !== parsed.data.expectedProjectVersion) return failure("VERSION_CONFLICT", command.correlationId, project.projectVersion);
      if (track.version !== parsed.data.expectedTrackVersion) return failure("VERSION_CONFLICT", command.correlationId, track.version);
      const upload = UploadRecordSchema.parse({ application: "studio", schemaVersion: "studio-upload/1", projectId: project.projectId,
        trackId: track.trackId, ownerSub: project.ownerSub, uploadId: command.uploadId, assetId: command.assetId, version: 1,
        state: "AUTHORIZED", declaration: parsed.data.declaration, bucket: command.bucket, key: command.key, extension: command.extension,
        profileRef: project.profileRef, policyChecksumSha256: command.policyChecksumSha256, issuedAt: command.issuedAt, expiresAt: command.expiresAt });
      const outcome = RecordedOutcomeSchema.parse({ kind: "UPLOAD_AUTHORIZED", statusCode: 201, projectId: project.projectId,
        trackId: track.trackId, uploadId: upload.uploadId, uploadVersion: 1, aggregateVersion: track.version,
        statusSequence: track.statusSequence, occurredAt: command.issuedAt });
      const request = this.#requestRecord(project, parsed.data.requestId, "AUTHORIZE_UPLOAD", hash, outcome, command.issuedAt, command.correlationId);
      const plan: TransactionPlan = { checks: [
        { key: projectKey(project.projectId), expected: { ownerSub: project.ownerSub, state: project.state, projectVersion: project.projectVersion, initialTrackId: track.trackId } },
        { key: trackKey(project.projectId, track.trackId), expected: { ownerSub: project.ownerSub, version: track.version, hasRaw: false } },
      ], puts: [
        { item: item(uploadKey(project.projectId, track.trackId, upload.uploadId), "UPLOAD", upload,
          { ownerSub: project.ownerSub, state: "AUTHORIZED", version: 1, declarationChecksum: canonicalHash(upload.declaration) }), condition: { kind: "NOT_EXISTS" } },
        { item: item(lookup, "REQUEST", request, { ownerSub: project.ownerSub, immutableRequestHash: hash }), condition: { kind: "NOT_EXISTS" } },
      ] };
      const execution = await this.#repository.execute(plan);
      if (execution.ok) return { ok: true, value: upload, replayed: false };
      if (execution.reason === "RETRYABLE") return failure("PROJECT_STORE_UNAVAILABLE", command.correlationId);
      const raced = payload(await this.#repository.get(lookup), RequestRecordSchema.parse);
      if (raced !== undefined && raced.immutableRequestHash === hash && raced.recordedOutcome.uploadId !== undefined) {
        const replay = payload(await this.#repository.get(uploadKey(project.projectId, track.trackId, raced.recordedOutcome.uploadId)), UploadRecordSchema.parse);
        if (replay !== undefined) return { ok: true, value: replay, replayed: true };
      }
      const current = await this.getProject(command.principalSub, command.correlationId, project.projectId);
      return current.ok && current.value.track.version !== track.version
        ? failure("VERSION_CONFLICT", command.correlationId, current.value.track.version)
        : failure("PROJECT_STORE_UNAVAILABLE", command.correlationId);
    } catch { return failure("PROJECT_STORE_UNAVAILABLE", command.correlationId); }
  }

  async getUpload(principalSub: string, correlationId: string, projectId: string, trackId: string, uploadId: string): Promise<StoreResult<UploadRecord>> {
    const authorized = await this.resolveInitialTrack({ principalSub, correlationId, projectId, requestedTrackId: trackId });
    if (!authorized.ok) return authorized;
    try {
      const upload = payload(await this.#repository.get(uploadKey(projectId, trackId, uploadId)), UploadRecordSchema.parse);
      if (upload === undefined || !equalOwner(upload.ownerSub, principalSub)) return failure("NOT_FOUND", correlationId);
      return { ok: true, value: upload, replayed: false };
    } catch { return failure("PROJECT_STORE_UNAVAILABLE", correlationId); }
  }

  async getAcceptedAsset(principalSub: string, correlationId: string, projectId: string, trackId: string, assetId: string, version: number): Promise<StoreResult<AssetManifest>> {
    const authorized = await this.resolveInitialTrack({ principalSub, correlationId, projectId, requestedTrackId: trackId });
    if (!authorized.ok) return authorized;
    try {
      const manifest = payload(await this.#repository.get(assetKey(projectId, trackId, assetId, version)), AssetManifestSchema.parse);
      if (manifest === undefined || manifest.state !== "ACCEPTED" || !equalOwner(manifest.ownerSub, principalSub)) return failure("NOT_FOUND", correlationId);
      return { ok: true, value: manifest, replayed: false };
    } catch { return failure("PROJECT_STORE_UNAVAILABLE", correlationId); }
  }

  async completeVerifiedRawUpload(command: CompleteVerifiedRawUploadCommand): Promise<StoreResult<RecordedOutcome>> {
    try { return await this.#completeVerifiedRawUpload(command); } catch { return failure("PROJECT_STORE_UNAVAILABLE", command.correlationId); }
  }
  async #completeVerifiedRawUpload(command: CompleteVerifiedRawUploadCommand): Promise<StoreResult<RecordedOutcome>> {
    const parsed = UploadCompleteMutationSchema.safeParse(command.mutation);
    if (!parsed.success) return failure("REQUEST_INVALID", command.correlationId);
    const authorized = await this.resolveInitialTrack({ principalSub: command.principalSub, correlationId: command.correlationId,
      projectId: parsed.data.projectId, requestedTrackId: parsed.data.trackId });
    if (!authorized.ok) return authorized;
    const { project, track } = authorized.value;
    const hash = immutableRequestHash(command.principalSub, { ...parsed.data, object: command.object, inspection: command.inspection,
      verifierComponent: command.verifierComponent, verifierConfiguration: command.verifierConfiguration,
      canonicalizationConfiguration: command.canonicalizationConfiguration });
    const requestLookup = requestKey(project.projectId, parsed.data.requestId);
    const replay = await this.#requestReplay(requestLookup, command.principalSub, hash, command.correlationId);
    if (replay !== undefined) return replay;
    const uploadItemKey = uploadKey(project.projectId, track.trackId, parsed.data.uploadId);
    const upload = payload(await this.#repository.get(uploadItemKey), UploadRecordSchema.parse);
    if (upload === undefined || !equalOwner(upload.ownerSub, command.principalSub)) return failure("NOT_FOUND", command.correlationId);
    if (upload.state === "COMPLETED") return failure("UPLOAD_ALREADY_ACCEPTED", command.correlationId);
    if (upload.version !== parsed.data.expectedUploadVersion || project.projectVersion !== parsed.data.expectedProjectVersion
      || track.version !== parsed.data.expectedTrackVersion) return failure("VERSION_CONFLICT", command.correlationId, track.version);
    if (track.current.raw !== undefined) return failure("UPLOAD_ALREADY_ACCEPTED", command.correlationId);
    if (upload.bucket !== command.object.bucket || upload.key !== command.object.key || upload.declaration.byteLength !== command.object.byteLength
      || upload.declaration.checksumSha256 !== command.object.checksumSha256 || upload.declaration.contentType !== command.object.contentType) return failure("UPLOAD_CHECKSUM_INVALID", command.correlationId);
    if (command.inspection.duration.numerator !== command.inspection.sampleCount || command.inspection.duration.denominator !== command.inspection.sampleRateHz) return failure("UPLOAD_DECODE_INVALID", command.correlationId);

    const verificationInputHash = canonicalHash({ uploadId: upload.uploadId, uploadVersion: upload.version, declaration: upload.declaration,
      object: command.object, profileRef: project.profileRef, verifierConfiguration: command.verifierConfiguration });
    const verificationJobId = base32Sha256({ type: "VERIFY_UPLOAD", projectId: project.projectId, trackId: track.trackId, verificationInputHash });
    const canonicalizationJobId = base32Sha256({ type: "CANONICALIZE", projectId: project.projectId, trackId: track.trackId,
      assetId: upload.assetId, objectChecksum: command.object.checksumSha256, profileRef: project.profileRef,
      configuration: command.canonicalizationConfiguration });
    const rawRef = { assetId: upload.assetId, version: 1, checksumSha256: command.object.checksumSha256 };
    const components = [command.verifierComponent, { name: command.inspection.decoder.id,
      version: String(command.inspection.decoder.version), imageDigest: command.inspection.decoder.checksumSha256 }];
    const raw = AssetManifestSchema.parse({ application: "studio", schemaVersion: "asset-manifest/1", projectId: project.projectId,
      trackId: track.trackId, ownerSub: project.ownerSub, assetId: upload.assetId, version: 1, kind: "RAW", state: "ACCEPTED",
      bucket: command.object.bucket, key: command.object.key, checksumSha256: command.object.checksumSha256,
      byteLength: command.object.byteLength, s3VersionId: command.object.versionId,
      media: { container: command.inspection.container, codec: command.inspection.codec, channels: command.inspection.channels,
        sampleRateHz: command.inspection.sampleRateHz, ...(command.inspection.bitDepth.kind === "PCM" ? { bitDepth: command.inspection.bitDepth.value } : {}),
        sampleCount: command.inspection.sampleCount, duration: command.inspection.duration }, inputs: [], profileRef: project.profileRef,
      jobId: verificationJobId, correlationId: command.correlationId, components, models: [],
      configurations: [command.verifierConfiguration], lineage: [], costRefs: [], createdAt: command.completedAt, acceptedAt: command.completedAt });
    const verificationJob = JobRecordSchema.parse({ application: "studio", schemaVersion: "studio-job/1", projectId: project.projectId,
      trackId: track.trackId, ownerSub: project.ownerSub, createdAt: command.completedAt, version: 1, jobId: verificationJobId,
      jobType: "VERIFY_UPLOAD", immutableInputHash: verificationInputHash, inputs: [{ kind: "UPLOAD", uploadId: upload.uploadId,
        uploadVersion: upload.version, declarationChecksumSha256: canonicalHash(upload.declaration), object: command.object,
        configurationRefs: [command.verifierConfiguration] }], profileRef: project.profileRef,
      operationConfigurationRef: command.verifierConfiguration, state: "SUCCEEDED", timeoutAt: command.completedAt,
      latestAttempt: 1, outcome: { status: "SUCCEEDED", checksumSha256: canonicalHash(command.inspection) }, correlationId: command.correlationId });
    const verificationAttempt = AttemptRecordSchema.parse({ application: "studio", schemaVersion: "studio-attempt/1", projectId: project.projectId,
      trackId: track.trackId, createdAt: command.completedAt, jobId: verificationJobId, attempt: 1, immutableInputHash: verificationInputHash,
      state: "SUCCEEDED", startedAt: command.completedAt, completedAt: command.completedAt,
      componentProvenance: components, modelProvenance: [], candidateRefs: [], retryDecision: "NONE", correlationId: command.correlationId });
    const canonicalizationInputHash = canonicalHash({ raw: rawRef, profileRef: project.profileRef, configuration: command.canonicalizationConfiguration });
    const canonicalizationJob = JobRecordSchema.parse({ application: "studio", schemaVersion: "studio-job/1", projectId: project.projectId,
      trackId: track.trackId, ownerSub: project.ownerSub, createdAt: command.completedAt, version: 1, jobId: canonicalizationJobId,
      jobType: "CANONICALIZE", immutableInputHash: canonicalizationInputHash,
      inputs: [{ kind: "ASSET", asset: rawRef, configurationRefs: [command.canonicalizationConfiguration] }], profileRef: project.profileRef,
      operationConfigurationRef: command.canonicalizationConfiguration, state: "REQUESTED",
      timeoutAt: new Date(Date.parse(command.completedAt) + 3_600_000).toISOString(), latestAttempt: 0, correlationId: command.correlationId });
    const nextProject = ProjectRecordSchema.parse({ ...project, state: "ACTIVE", projectVersion: project.projectVersion + 1 });
    const nextTrack = TrackRecordSchema.parse({ ...track, version: track.version + 1, status: "REQUESTED", statusSequence: track.statusSequence + 1,
      current: { ...track.current, raw: rawRef } });
    const outcome = RecordedOutcomeSchema.parse({ kind: "UPLOAD_COMPLETED", statusCode: 200, projectId: project.projectId,
      trackId: track.trackId, uploadId: upload.uploadId, uploadVersion: 2, aggregateVersion: nextTrack.version,
      statusSequence: nextTrack.statusSequence, asset: rawRef, occurredAt: command.completedAt });
    const completedUpload = UploadRecordSchema.parse({ ...upload, version: 2, state: "COMPLETED", completedAt: command.completedAt,
      object: command.object, acceptedRaw: rawRef, completionRequestId: parsed.data.requestId,
      completionMutationHash: immutableRequestHash(command.principalSub, parsed.data as Record<string, unknown>), completionOutcome: outcome });
    const request = this.#requestRecord(project, parsed.data.requestId, "COMPLETE_UPLOAD", hash, outcome, command.completedAt, command.correlationId);
    const status = TrackStatusHistorySchema.parse({ application: "studio", schemaVersion: "studio-track-status/1", projectId: project.projectId,
      trackId: track.trackId, createdAt: command.completedAt, sequence: nextTrack.statusSequence, aggregateVersion: nextTrack.version,
      occurredAt: command.completedAt, correlationId: command.correlationId, status: "REQUESTED", jobId: canonicalizationJobId,
      acceptedAssets: [rawRef], costState: track.costState });
    const eventId = this.#nextUlid();
    const outbox = OutboxRecordSchema.parse({ application: "studio", schemaVersion: "studio-outbox/1", projectId: project.projectId,
      trackId: track.trackId, createdAt: command.completedAt, eventId, eventType: "studio.job.requested", eventSchemaVersion: "job-event/1",
      occurredAt: command.completedAt, aggregateType: "JOB", aggregateId: canonicalizationJobId, aggregateVersion: 1,
      statusSequence: nextTrack.statusSequence, correlationId: command.correlationId, jobId: canonicalizationJobId, attempt: 1, publishState: "PENDING" });
    const plan: TransactionPlan = { checks: [], puts: [
      { item: item(projectKey(project.projectId), "PROJECT", nextProject, { ownerSub: project.ownerSub, state: "ACTIVE", projectVersion: nextProject.projectVersion, initialTrackId: track.trackId }), condition: { kind: "MATCH", expected: { ownerSub: project.ownerSub, state: "AWAITING_UPLOAD", projectVersion: project.projectVersion } } },
      { item: item(trackKey(project.projectId, track.trackId), "TRACK", nextTrack, { ownerSub: project.ownerSub, version: nextTrack.version, statusSequence: nextTrack.statusSequence, hasRaw: true }), condition: { kind: "MATCH", expected: { ownerSub: project.ownerSub, version: track.version, statusSequence: track.statusSequence, hasRaw: false } } },
      { item: item(uploadItemKey, "UPLOAD", completedUpload, { ownerSub: project.ownerSub, state: "COMPLETED", version: 2, declarationChecksum: canonicalHash(upload.declaration) }), condition: { kind: "MATCH", expected: { ownerSub: project.ownerSub, state: "AUTHORIZED", version: 1, declarationChecksum: canonicalHash(upload.declaration) } } },
      { item: item(assetKey(project.projectId, track.trackId, raw.assetId, 1), "ASSET", raw, { ownerSub: project.ownerSub, state: "ACCEPTED", checksumSha256: raw.checksumSha256, version: 1 }), condition: { kind: "NOT_EXISTS" } },
      { item: item(jobKey(project.projectId, track.trackId, verificationJobId), "JOB", verificationJob, { state: "SUCCEEDED", version: 1, immutableInputHash: verificationInputHash, provenanceChecksum: jobProvenanceChecksum(verificationJob) }), condition: { kind: "NOT_EXISTS" } },
      { item: item(attemptKey(project.projectId, verificationJobId, 1), "ATTEMPT", verificationAttempt, { state: "SUCCEEDED", immutableInputHash: verificationInputHash, provenanceChecksum: attemptProvenanceChecksum(verificationAttempt) }), condition: { kind: "NOT_EXISTS" } },
      { item: item(jobKey(project.projectId, track.trackId, canonicalizationJobId), "JOB", canonicalizationJob, { state: "REQUESTED", version: 1, immutableInputHash: canonicalizationInputHash, provenanceChecksum: jobProvenanceChecksum(canonicalizationJob) }), condition: { kind: "NOT_EXISTS" } },
      { item: item(statusKey(project.projectId, track.trackId, nextTrack.statusSequence), "TRACK_STATUS", status), condition: { kind: "NOT_EXISTS" } },
      { item: item(requestLookup, "REQUEST", request, { ownerSub: project.ownerSub, immutableRequestHash: hash }), condition: { kind: "NOT_EXISTS" } },
      { item: item(outboxKey(project.projectId, eventId), "OUTBOX", outbox, { publishState: "PENDING", eventId }), condition: { kind: "NOT_EXISTS" } },
    ] };
    const execution = await this.#repository.execute(plan);
    if (execution.ok) return { ok: true, value: outcome, replayed: false };
    if (execution.reason === "RETRYABLE") return failure("PROJECT_STORE_UNAVAILABLE", command.correlationId);
    const raced = await this.#requestReplay(requestLookup, command.principalSub, hash, command.correlationId);
    if (raced !== undefined) return raced;
    const current = await this.getProject(command.principalSub, command.correlationId, project.projectId);
    return current.ok && (current.value.project.projectVersion !== project.projectVersion || current.value.track.version !== track.version)
      ? failure("VERSION_CONFLICT", command.correlationId, current.value.track.version)
      : failure("INTERNAL_ERROR", command.correlationId);
  }

  async deleteProject(command: DeleteProjectCommand): Promise<StoreResult<DeleteProjectOutcome>> {
    try { return await this.#deleteProject(command); } catch { return failure("PROJECT_STORE_UNAVAILABLE", command.correlationId); }
  }
  async #deleteProject(command: DeleteProjectCommand): Promise<StoreResult<DeleteProjectOutcome>> {
    const parsed = ProjectDeleteMutationSchema.safeParse(command.mutation);
    if (!parsed.success) return failure("REQUEST_INVALID", command.correlationId);
    const hash = immutableRequestHash(command.principalSub, parsed.data as Record<string, unknown>);
    const lookup = requestKey(parsed.data.projectId, parsed.data.requestId);
    const projectItem = await this.#repository.get(projectKey(parsed.data.projectId));
    const project = payload(projectItem, ProjectRecordSchema.parse);
    if (project === undefined || !equalOwner(project.ownerSub, command.principalSub)) return failure("NOT_FOUND", command.correlationId);
    const existing = payload(await this.#repository.get(lookup), RequestRecordSchema.parse);
    if (project.state === "DELETED") {
      if (existing !== undefined && existing.operation === "DELETE_PROJECT" && equalOwner(existing.ownerSub, command.principalSub) && existing.immutableRequestHash === hash) {
        return { ok: true, value: redactedDeletion(existing.recordedOutcome), replayed: true };
      }
      return failure("NOT_FOUND", command.correlationId);
    }
    if (existing !== undefined) return existing.immutableRequestHash === hash
      ? { ok: true, value: redactedDeletion(existing.recordedOutcome), replayed: true }
      : failure("IDEMPOTENCY_CONFLICT", command.correlationId);
    if (project.projectVersion !== parsed.data.expectedProjectVersion) return failure("VERSION_CONFLICT", command.correlationId, project.projectVersion);
    const now = this.#now(); const eventId = this.#nextUlid(); const nextVersion = project.projectVersion + 1;
    const deleted = ProjectRecordSchema.parse({ ...project, state: "DELETED", projectVersion: nextVersion, deletedAt: now });
    const outcome = RecordedOutcomeSchema.parse({ kind: "PROJECT_DELETED", statusCode: 204, projectId: project.projectId,
      aggregateVersion: nextVersion, occurredAt: now });
    const request = RequestRecordSchema.parse({ application: "studio", schemaVersion: "studio-request/1", projectId: project.projectId,
      trackId: project.initialTrackId, ownerSub: project.ownerSub, createdAt: now, requestId: parsed.data.requestId,
      operation: parsed.data.operation, immutableRequestHash: hash, correlationId: command.correlationId,
      recordedOutcomeChecksum: canonicalHash(outcome), recordedOutcome: outcome, completedAt: now });
    const outbox = OutboxRecordSchema.parse({ application: "studio", schemaVersion: "studio-outbox/1", projectId: project.projectId,
      trackId: project.initialTrackId, createdAt: now, eventId, eventType: "studio.project.deleted", eventSchemaVersion: "job-event/1",
      occurredAt: now, aggregateType: "PROJECT", aggregateId: project.projectId, aggregateVersion: nextVersion,
      correlationId: command.correlationId, publishState: "PENDING" });
    const plan: TransactionPlan = { checks: [], puts: [
      { item: item(projectKey(project.projectId), "PROJECT", deleted, { ownerSub: project.ownerSub, state: "DELETED", projectVersion: nextVersion, initialTrackId: project.initialTrackId }), condition: { kind: "MATCH", expected: { ownerSub: project.ownerSub, state: project.state, projectVersion: project.projectVersion } } },
      { item: item(lookup, "REQUEST", request, { ownerSub: project.ownerSub, immutableRequestHash: hash }), condition: { kind: "NOT_EXISTS" } },
      { item: item(outboxKey(project.projectId, eventId), "OUTBOX", outbox, { publishState: "PENDING", eventId }), condition: { kind: "NOT_EXISTS" } },
    ] };
    const execution = await this.#repository.execute(plan);
    if (execution.ok) return { ok: true, value: redactedDeletion(outcome), replayed: false };
    if (execution.reason === "RETRYABLE") return failure("PROJECT_STORE_UNAVAILABLE", command.correlationId);
    const raced = payload(await this.#repository.get(lookup), RequestRecordSchema.parse);
    if (raced !== undefined && equalOwner(raced.ownerSub, command.principalSub)) return raced.immutableRequestHash === hash
      ? { ok: true, value: redactedDeletion(raced.recordedOutcome), replayed: true } : failure("IDEMPOTENCY_CONFLICT", command.correlationId);
    const current = payload(await this.#repository.get(projectKey(project.projectId)), ProjectRecordSchema.parse);
    if (current !== undefined && equalOwner(current.ownerSub, command.principalSub) && current.state !== "DELETED") return failure("VERSION_CONFLICT", command.correlationId, current.projectVersion);
    return failure("NOT_FOUND", command.correlationId);
  }

  async commitTrackTransition(command: TrackTransitionCommand): Promise<StoreResult<RecordedOutcome>> {
    try { return await this.#commitTrackTransition(command); } catch { return failure("PROJECT_STORE_UNAVAILABLE", command.correlationId); }
  }
  async #commitTrackTransition(command: TrackTransitionCommand): Promise<StoreResult<RecordedOutcome>> {
    const hash = immutableRequestHash(command.principalSub, { ...command, principalSub: undefined, correlationId: undefined });
    const lookup = requestKey(command.projectId, command.requestId);
    const authorized = await this.resolveInitialTrack({ principalSub: command.principalSub, correlationId: command.correlationId, projectId: command.projectId, requestedTrackId: command.trackId });
    if (!authorized.ok) return authorized;
    const replay = await this.#requestReplay(lookup, command.principalSub, hash, command.correlationId);
    if (replay !== undefined) return replay;
    const { project, track } = authorized.value;
    if (project.projectVersion !== command.expectedProjectVersion) return failure("VERSION_CONFLICT", command.correlationId, project.projectVersion);
    if (track.version !== command.expectedTrackVersion) return failure("VERSION_CONFLICT", command.correlationId, track.version);
    const now = this.#now(); const eventId = this.#nextUlid(); const nextVersion = track.version + 1; const nextSequence = track.statusSequence + 1;
    const nextTrack = TrackRecordSchema.parse({ ...track, version: nextVersion, status: command.nextStatus, statusSequence: nextSequence });
    const status = TrackStatusHistorySchema.parse({ application: "studio", schemaVersion: "studio-track-status/1", projectId: project.projectId,
      trackId: track.trackId, createdAt: now, sequence: nextSequence, aggregateVersion: nextVersion, occurredAt: now,
      correlationId: command.correlationId, status: command.nextStatus, ...(command.jobId === undefined ? {} : { jobId: command.jobId }),
      acceptedAssets: [], costState: track.costState });
    const outcome = RecordedOutcomeSchema.parse({ kind: "TRACK_TRANSITION", statusCode: 200, projectId: project.projectId,
      trackId: track.trackId, aggregateVersion: nextVersion, statusSequence: nextSequence, occurredAt: now });
    const request = this.#requestRecord(project, command.requestId, "TRACK_TRANSITION", hash, outcome, now, command.correlationId);
    const outbox = this.#statusOutbox(project, nextTrack, eventId, command.correlationId, now);
    const plan: TransactionPlan = { checks: [{ key: projectKey(project.projectId), expected: { ownerSub: project.ownerSub, state: project.state, projectVersion: project.projectVersion, initialTrackId: track.trackId } }], puts: [
      { item: item(trackKey(project.projectId, track.trackId), "TRACK", nextTrack, { ownerSub: project.ownerSub, version: nextVersion, statusSequence: nextSequence, hasRaw: nextTrack.current.raw !== undefined }), condition: { kind: "MATCH", expected: { ownerSub: project.ownerSub, version: track.version, statusSequence: track.statusSequence } } },
      { item: item(statusKey(project.projectId, track.trackId, nextSequence), "TRACK_STATUS", status), condition: { kind: "NOT_EXISTS" } },
      { item: item(lookup, "REQUEST", request, { ownerSub: project.ownerSub, immutableRequestHash: hash }), condition: { kind: "NOT_EXISTS" } },
      { item: item(outboxKey(project.projectId, eventId), "OUTBOX", outbox, { publishState: "PENDING", eventId }), condition: { kind: "NOT_EXISTS" } },
    ] };
    return this.#executeRequestPlan(plan, lookup, command.principalSub, hash, command.correlationId, outcome, track.version, project.projectId, track.trackId);
  }

  async acceptAsset(command: AcceptAssetCommand): Promise<StoreResult<RecordedOutcome>> {
    try { return await this.#acceptAsset(command); } catch { return failure("PROJECT_STORE_UNAVAILABLE", command.correlationId); }
  }
  async #acceptAsset(command: AcceptAssetCommand): Promise<StoreResult<RecordedOutcome>> {
    const candidateResult = AssetManifestSchema.safeParse(command.candidate);
    if (!candidateResult.success) return failure("ASSET_LINEAGE_INVALID", command.correlationId);
    const candidate = candidateResult.data;
    const hash = immutableRequestHash(command.principalSub, { projectId: command.projectId, trackId: command.trackId,
      requestId: command.requestId, expectedProjectVersion: command.expectedProjectVersion, expectedTrackVersion: command.expectedTrackVersion,
      pointer: command.pointer, candidate });
    const lookup = requestKey(command.projectId, command.requestId);
    const authorized = await this.resolveInitialTrack({ principalSub: command.principalSub, correlationId: command.correlationId, projectId: command.projectId, requestedTrackId: command.trackId });
    if (!authorized.ok) return authorized;
    const replay = await this.#requestReplay(lookup, command.principalSub, hash, command.correlationId);
    if (replay !== undefined) return replay;
    const { project, track } = authorized.value;
    if (project.projectVersion !== command.expectedProjectVersion) return failure("VERSION_CONFLICT", command.correlationId, project.projectVersion);
    if (track.version !== command.expectedTrackVersion) return failure("VERSION_CONFLICT", command.correlationId, track.version);
    if (candidate.projectId !== project.projectId || candidate.trackId !== track.trackId || !equalOwner(candidate.ownerSub, project.ownerSub)) return failure("ASSET_LINEAGE_INVALID", command.correlationId);
    if (!sourceMatchesPointer(candidate, command.pointer, track)) return failure("ASSET_LINEAGE_INVALID", command.correlationId);
    const jobItem = await this.#repository.get(jobKey(project.projectId, track.trackId, candidate.jobId));
    const job = payload(jobItem, JobRecordSchema.parse);
    if (job === undefined || job.latestAttempt < 1 || jobItem?.provenanceChecksum !== jobProvenanceChecksum(job)) return failure("ASSET_LINEAGE_INVALID", command.correlationId);
    const executionAttemptItem = await this.#repository.get(attemptKey(project.projectId, candidate.jobId, job.latestAttempt));
    const executionAttempt = payload(executionAttemptItem, AttemptRecordSchema.parse);
    if (executionAttempt === undefined || executionAttemptItem?.provenanceChecksum !== attemptProvenanceChecksum(executionAttempt)
      || !executionMatchesManifest(candidate, job, executionAttempt)) return failure("ASSET_LINEAGE_INVALID", command.correlationId);
    const candidateRef = { assetId: candidate.assetId, version: candidate.version, checksumSha256: candidate.checksumSha256 };
    const expectedRaw = candidate.kind === "RAW" ? candidateRef : track.current.raw;
    if (expectedRaw === undefined) return failure("ASSET_LINEAGE_INVALID", command.correlationId);
    const ancestors = await this.#loadAncestors(candidate);
    if (ancestors === undefined) return failure("ASSET_LINEAGE_INVALID", command.correlationId);
    const lineage = validateLineageClosure(candidate, ancestors, expectedRaw, project.profileRef);
    if (!lineage.ok) return failure("ASSET_LINEAGE_INVALID", command.correlationId);
    const now = this.#now(); const eventId = this.#nextUlid(); const nextVersion = track.version + 1; const nextSequence = track.statusSequence + 1;
    const nextTrack = TrackRecordSchema.parse({ ...track, version: nextVersion, status: "SUCCEEDED", statusSequence: nextSequence,
      current: { ...track.current, [command.pointer]: candidateRef } });
    const status = TrackStatusHistorySchema.parse({ application: "studio", schemaVersion: "studio-track-status/1", projectId: project.projectId,
      trackId: track.trackId, createdAt: now, sequence: nextSequence, aggregateVersion: nextVersion, occurredAt: now,
      correlationId: command.correlationId, status: "SUCCEEDED", jobId: candidate.jobId, acceptedAssets: [candidateRef], costState: track.costState });
    const outcome = RecordedOutcomeSchema.parse({ kind: "ASSET_ACCEPTED", statusCode: 200, projectId: project.projectId,
      trackId: track.trackId, aggregateVersion: nextVersion, statusSequence: nextSequence, asset: candidateRef, occurredAt: now });
    const request = this.#requestRecord(project, command.requestId, "ACCEPT_ASSET", hash, outcome, now, command.correlationId);
    const outbox = this.#statusOutbox(project, nextTrack, eventId, command.correlationId, now);
    const directChecks = candidate.inputs.map((parent) => ({ key: assetKey(project.projectId, track.trackId, parent.assetId, parent.version), expected: { state: "ACCEPTED", checksumSha256: parent.checksumSha256 } }));
    const plan: TransactionPlan = { checks: [
      { key: projectKey(project.projectId), expected: { ownerSub: project.ownerSub, state: project.state, projectVersion: project.projectVersion, initialTrackId: track.trackId } },
      { key: jobKey(project.projectId, track.trackId, job.jobId), expected: { state: "SUCCEEDED", version: job.version, immutableInputHash: job.immutableInputHash, provenanceChecksum: jobProvenanceChecksum(job) } },
      { key: attemptKey(project.projectId, job.jobId, executionAttempt.attempt), expected: { state: "SUCCEEDED", immutableInputHash: executionAttempt.immutableInputHash, provenanceChecksum: attemptProvenanceChecksum(executionAttempt) } },
      ...directChecks,
    ], puts: [
      { item: item(trackKey(project.projectId, track.trackId), "TRACK", nextTrack, { ownerSub: project.ownerSub, version: nextVersion, statusSequence: nextSequence, hasRaw: nextTrack.current.raw !== undefined }), condition: { kind: "MATCH", expected: { ownerSub: project.ownerSub, version: track.version, statusSequence: track.statusSequence } } },
      { item: item(assetKey(project.projectId, track.trackId, candidate.assetId, candidate.version), "ASSET", candidate, { ownerSub: project.ownerSub, state: "ACCEPTED", checksumSha256: candidate.checksumSha256, version: candidate.version }), condition: { kind: "NOT_EXISTS" } },
      { item: item(statusKey(project.projectId, track.trackId, nextSequence), "TRACK_STATUS", status), condition: { kind: "NOT_EXISTS" } },
      { item: item(lookup, "REQUEST", request, { ownerSub: project.ownerSub, immutableRequestHash: hash }), condition: { kind: "NOT_EXISTS" } },
      { item: item(outboxKey(project.projectId, eventId), "OUTBOX", outbox, { publishState: "PENDING", eventId }), condition: { kind: "NOT_EXISTS" } },
    ] };
    return this.#executeRequestPlan(plan, lookup, command.principalSub, hash, command.correlationId, outcome, track.version, project.projectId, track.trackId);
  }

  async consumeJobEvent(command: ConsumeJobEventCommand): Promise<StoreResult<RecordedOutcome>> {
    try { return await this.#consumeJobEvent(command); } catch { return failure("PROJECT_STORE_UNAVAILABLE", command.event.correlationId); }
  }
  async #consumeJobEvent(command: ConsumeJobEventCommand): Promise<StoreResult<RecordedOutcome>> {
    const eventResult = JobEventSchema.safeParse(command.event); const attemptResult = AttemptRecordSchema.safeParse(command.attemptRecord);
    if (!eventResult.success || !attemptResult.success) return failure("REQUEST_INVALID", command.event.correlationId);
    const event = eventResult.data; const attempt = attemptResult.data;
    const project = payload(await this.#repository.get(projectKey(event.projectId)), ProjectRecordSchema.parse);
    if (project === undefined || project.state === "DELETED" || project.initialTrackId !== event.trackId) return failure("NOT_FOUND", event.correlationId);
    const derivedStatus = eventStatus(event, attempt);
    if (derivedStatus === undefined || attempt.projectId !== event.projectId || attempt.trackId !== event.trackId || attempt.jobId !== event.jobId || attempt.attempt !== event.attempt) return failure("REQUEST_INVALID", event.correlationId);
    const hash = canonicalHash({ event, expectedTrackVersion: command.expectedTrackVersion, attemptRecord: attempt });
    const markerKey = eventResultKey(command.consumerName, event.eventId);
    const prior = payload(await this.#repository.get(markerKey), ConsumedEventRecordSchema.parse);
    if (prior !== undefined) return prior.immutableEventHash === hash
      ? { ok: true, value: prior.recordedOutcome, replayed: true }
      : failure("IDEMPOTENCY_CONFLICT", event.correlationId);
    const durableAttempt = await this.#repository.get(attemptKey(event.projectId, event.jobId!, event.attempt!));
    if (durableAttempt !== undefined && typeof durableAttempt.immutableEventHash === "string") {
      return durableAttempt.immutableEventHash === hash
        ? { ok: true, value: RecordedOutcomeSchema.parse(durableAttempt.recordedOutcome), replayed: true }
        : failure("IDEMPOTENCY_CONFLICT", event.correlationId);
    }
    const track = payload(await this.#repository.get(trackKey(event.projectId, event.trackId)), TrackRecordSchema.parse);
    if (track === undefined) return failure("NOT_FOUND", event.correlationId);
    if (track.version !== command.expectedTrackVersion) return failure("VERSION_CONFLICT", event.correlationId, track.version);
    const jobItem = await this.#repository.get(jobKey(event.projectId, event.trackId, event.jobId!));
    const job = payload(jobItem, JobRecordSchema.parse);
    if (job === undefined || jobItem?.provenanceChecksum !== jobProvenanceChecksum(job)
      || job.jobId !== event.jobId || job.trackId !== event.trackId || job.immutableInputHash !== attempt.immutableInputHash) return failure("REQUEST_INVALID", event.correlationId);
    if (job.version !== event.aggregateVersion || (event.statusSequence !== undefined && event.statusSequence !== track.statusSequence)) return failure("VERSION_CONFLICT", event.correlationId, track.version);
    if (job.state !== "RUNNING" && !(event.eventType === "studio.job.requested" && job.state === "REQUESTED")) return failure("VERSION_CONFLICT", event.correlationId, track.version);
    const now = this.#now(); const outEventId = this.#nextUlid(); const nextVersion = track.version + 1; const nextSequence = track.statusSequence + 1;
    const nextJob = JobRecordSchema.parse({ ...job, version: job.version + 1, state: derivedStatus, latestAttempt: event.attempt,
      outcome: { status: derivedStatus, checksumSha256: canonicalHash(attempt) } });
    const nextTrack = TrackRecordSchema.parse({ ...track, version: nextVersion, status: derivedStatus, statusSequence: nextSequence });
    const status = TrackStatusHistorySchema.parse({ application: "studio", schemaVersion: "studio-track-status/1", projectId: project.projectId,
      trackId: track.trackId, createdAt: now, sequence: nextSequence, aggregateVersion: nextVersion, occurredAt: now,
      correlationId: event.correlationId, status: derivedStatus, jobId: event.jobId, acceptedAssets: [], costState: track.costState });
    const outcome = RecordedOutcomeSchema.parse({ kind: "EVENT_CONSUMED", statusCode: 200, projectId: project.projectId,
      trackId: track.trackId, aggregateVersion: nextVersion, statusSequence: nextSequence, eventId: event.eventId, occurredAt: now });
    const marker = ConsumedEventRecordSchema.parse({ application: "studio", schemaVersion: "studio-consumed-event/1",
      consumerName: command.consumerName, eventId: event.eventId, immutableEventHash: hash, correlationId: event.correlationId,
      recordedOutcomeChecksum: canonicalHash(outcome),
      recordedOutcome: outcome, resultingJobId: event.jobId, resultingAttempt: event.attempt, completedAt: now,
      ttlEpochSeconds: command.ttlEpochSeconds });
    const outbox = this.#statusOutbox(project, nextTrack, outEventId, event.correlationId, now);
    const plan: TransactionPlan = { checks: [{ key: projectKey(project.projectId), expected: { state: project.state, projectVersion: project.projectVersion, initialTrackId: track.trackId } }], puts: [
      { item: item(trackKey(project.projectId, track.trackId), "TRACK", nextTrack, { ownerSub: project.ownerSub, version: nextVersion, statusSequence: nextSequence, hasRaw: nextTrack.current.raw !== undefined }), condition: { kind: "MATCH", expected: { version: track.version, statusSequence: track.statusSequence } } },
      { item: item(jobKey(project.projectId, track.trackId, job.jobId), "JOB", nextJob, { version: nextJob.version, state: nextJob.state, immutableInputHash: nextJob.immutableInputHash, provenanceChecksum: jobProvenanceChecksum(nextJob) }), condition: { kind: "MATCH", expected: { version: job.version, state: job.state, immutableInputHash: job.immutableInputHash, provenanceChecksum: jobProvenanceChecksum(job) } } },
      { item: item(statusKey(project.projectId, track.trackId, nextSequence), "TRACK_STATUS", status), condition: { kind: "NOT_EXISTS" } },
      { item: item(attemptKey(project.projectId, event.jobId!, event.attempt!), "ATTEMPT", attempt, { state: attempt.state, immutableInputHash: attempt.immutableInputHash, provenanceChecksum: attemptProvenanceChecksum(attempt), immutableEventHash: hash, recordedOutcome: outcome }), condition: { kind: "NOT_EXISTS" } },
      { item: item(markerKey, "CONSUMED_EVENT", marker, { immutableEventHash: hash, ttl: command.ttlEpochSeconds }), condition: { kind: "NOT_EXISTS" } },
      { item: item(outboxKey(project.projectId, outEventId), "OUTBOX", outbox, { publishState: "PENDING", eventId: outEventId }), condition: { kind: "NOT_EXISTS" } },
    ] };
    const execution = await this.#repository.execute(plan);
    if (execution.ok) return { ok: true, value: outcome, replayed: false };
    if (execution.reason === "RETRYABLE") return failure("PROJECT_STORE_UNAVAILABLE", event.correlationId);
    const raced = payload(await this.#repository.get(markerKey), ConsumedEventRecordSchema.parse);
    if (raced !== undefined) return raced.immutableEventHash === hash
      ? { ok: true, value: raced.recordedOutcome, replayed: true }
      : failure("IDEMPOTENCY_CONFLICT", event.correlationId);
    const racedAttempt = await this.#repository.get(attemptKey(project.projectId, event.jobId!, event.attempt!));
    if (racedAttempt !== undefined && typeof racedAttempt.immutableEventHash === "string") return racedAttempt.immutableEventHash === hash
      ? { ok: true, value: RecordedOutcomeSchema.parse(racedAttempt.recordedOutcome), replayed: true }
      : failure("IDEMPOTENCY_CONFLICT", event.correlationId);
    const [currentProjectItem, currentTrackItem, currentJobItem] = await this.#repository.getMany([
      projectKey(project.projectId), trackKey(project.projectId, track.trackId), jobKey(project.projectId, track.trackId, job.jobId),
    ]);
    const currentProject = payload(currentProjectItem, ProjectRecordSchema.parse);
    if (currentProject === undefined || currentProject.state === "DELETED") return failure("NOT_FOUND", event.correlationId);
    const current = payload(currentTrackItem, TrackRecordSchema.parse);
    const currentJob = payload(currentJobItem, JobRecordSchema.parse);
    if (currentProject.projectVersion !== project.projectVersion) return failure("VERSION_CONFLICT", event.correlationId, currentProject.projectVersion);
    if (current?.version !== track.version) return failure("VERSION_CONFLICT", event.correlationId, current?.version);
    if (currentJob?.version !== job.version || currentJob?.state !== job.state) return failure("VERSION_CONFLICT", event.correlationId);
    return failure("INTERNAL_ERROR", event.correlationId);
  }

  async markOutboxPublished(command: MarkOutboxPublishedCommand): Promise<StoreResult<RecordedOutcome>> {
    try {
      const key = outboxKey(command.projectId, command.eventId); const stored = await this.#repository.get(key);
      const outbox = payload(stored, OutboxRecordSchema.parse);
      if (outbox === undefined) return failure("NOT_FOUND", command.correlationId);
      const outcome = RecordedOutcomeSchema.parse({ kind: "OUTBOX_PUBLISHED", statusCode: 200, projectId: outbox.projectId,
        trackId: outbox.trackId, aggregateVersion: outbox.aggregateVersion, ...(outbox.statusSequence === undefined ? {} : { statusSequence: outbox.statusSequence }),
        eventId: outbox.eventId, occurredAt: outbox.publishedAt ?? command.publishedAt });
      if (outbox.publishState === "PUBLISHED") return { ok: true, value: outcome, replayed: true };
      const published = OutboxRecordSchema.parse({ ...outbox, publishState: "PUBLISHED", publishedAt: command.publishedAt,
        publishReceiptChecksum: command.publishReceiptChecksum, ttlEpochSeconds: command.ttlEpochSeconds });
      const plan: TransactionPlan = { checks: [], puts: [{ item: item(key, "OUTBOX", published, { publishState: "PUBLISHED", eventId: outbox.eventId, ttl: command.ttlEpochSeconds }),
        condition: { kind: "MATCH", expected: { publishState: "PENDING", eventId: outbox.eventId } } }] };
      const execution = await this.#repository.execute(plan);
      if (execution.ok) return { ok: true, value: outcome, replayed: false };
      if (execution.reason === "RETRYABLE") return failure("PROJECT_STORE_UNAVAILABLE", command.correlationId);
      const raced = payload(await this.#repository.get(key), OutboxRecordSchema.parse);
      return raced?.publishState === "PUBLISHED" ? { ok: true, value: { ...outcome, occurredAt: raced.publishedAt! }, replayed: true }
        : failure("PROJECT_STORE_UNAVAILABLE", outbox.correlationId);
    } catch { return failure("PROJECT_STORE_UNAVAILABLE", command.correlationId); }
  }

  async #loadAncestors(candidate: AssetManifest): Promise<readonly AssetManifest[] | undefined> {
    const queue = [...candidate.inputs];
    const seen = new Set<string>();
    const ancestors: AssetManifest[] = [];
    while (queue.length > 0) {
      if (ancestors.length >= 64) return undefined;
      const reference = queue.shift()!;
      const identity = `${reference.assetId}:V${reference.version}`;
      if (seen.has(identity)) continue;
      seen.add(identity);
      const stored = await this.#repository.get(assetKey(candidate.projectId, candidate.trackId, reference.assetId, reference.version));
      const parsed = stored === undefined ? undefined : AssetManifestSchema.safeParse(stored.payload);
      if (parsed === undefined || !parsed.success || parsed.data.state !== "ACCEPTED" || parsed.data.checksumSha256 !== reference.checksumSha256) return undefined;
      ancestors.push(parsed.data);
      queue.push(...parsed.data.inputs);
    }
    return ancestors;
  }

  async #requestReplay(key: ItemKey, principalSub: string, hash: string, correlationId: string): Promise<StoreResult<RecordedOutcome> | undefined> {
    const existing = payload(await this.#repository.get(key), RequestRecordSchema.parse);
    if (existing === undefined) return undefined;
    if (!equalOwner(existing.ownerSub, principalSub)) return failure("NOT_FOUND", correlationId);
    return existing.immutableRequestHash === hash ? { ok: true, value: existing.recordedOutcome, replayed: true } : failure("IDEMPOTENCY_CONFLICT", correlationId);
  }
  #requestRecord(project: ProjectRecord, requestId: string, operation: string, hash: string, outcome: RecordedOutcome, now: string, correlationId: string): RequestRecord {
    return RequestRecordSchema.parse({ application: "studio", schemaVersion: "studio-request/1", projectId: project.projectId,
      trackId: project.initialTrackId, ownerSub: project.ownerSub, createdAt: now, requestId, operation,
      immutableRequestHash: hash, correlationId, recordedOutcomeChecksum: canonicalHash(outcome), recordedOutcome: outcome, completedAt: now });
  }
  #statusOutbox(project: ProjectRecord, track: TrackRecord, eventId: string, correlationId: string, now: string): OutboxRecord {
    return OutboxRecordSchema.parse({ application: "studio", schemaVersion: "studio-outbox/1", projectId: project.projectId,
      trackId: track.trackId, createdAt: now, eventId, eventType: "studio.track.status-changed", eventSchemaVersion: "job-event/1",
      occurredAt: now, aggregateType: "TRACK", aggregateId: track.trackId, aggregateVersion: track.version,
      statusSequence: track.statusSequence, correlationId, publishState: "PENDING" });
  }
  async #executeRequestPlan(plan: TransactionPlan, lookup: ItemKey, principalSub: string, hash: string, correlationId: string, outcome: RecordedOutcome, priorVersion: number, projectId: string, trackId: string): Promise<StoreResult<RecordedOutcome>> {
    const execution = await this.#repository.execute(plan);
    if (execution.ok) return { ok: true, value: outcome, replayed: false };
    if (execution.reason === "RETRYABLE") return failure("PROJECT_STORE_UNAVAILABLE", correlationId);
    const replay = await this.#requestReplay(lookup, principalSub, hash, correlationId);
    if (replay !== undefined) return replay;
    const project = payload(await this.#repository.get(projectKey(projectId)), ProjectRecordSchema.parse);
    if (project === undefined || project.state === "DELETED" || !equalOwner(project.ownerSub, principalSub)) return failure("NOT_FOUND", correlationId);
    const track = payload(await this.#repository.get(trackKey(projectId, trackId)), TrackRecordSchema.parse);
    if (track !== undefined && track.version !== priorVersion) return failure("VERSION_CONFLICT", correlationId, track.version);
    return failure("INTERNAL_ERROR", correlationId);
  }
}
