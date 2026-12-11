import { randomBytes, randomUUID } from "node:crypto";
interface HttpEvent { headers: Record<string, string | undefined>; rawPath: string; body?: string }
interface HttpResult { statusCode: number; headers: Record<string, string>; body: string }
import { DynamoDbRepository, ProjectStore } from "@studio/project-store";
import { AwsS3Gateway } from "./s3.js";
import { FfmpegMediaInspector } from "./media-inspector.js";
import { CognitoAccessTokenVerifier, ProtectedUploadApi } from "./auth.js";
import { positiveSafeIntegerSetting } from "./runtime-config.js";
import { UploadService } from "./service.js";

function required(name: string): string { const value = process.env[name]; if (!value) throw new Error(`Missing configuration: ${name}`); return value; }
function ulid(): string {
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; const bytes = randomBytes(26); let value = "";
  for (let index = 0; index < 26; index += 1) value += alphabet[bytes[index]! % (index === 0 ? 8 : 32)];
  return value;
}
const repository = new DynamoDbRepository(required("PROJECT_TABLE_NAME"));
const profileRef = { id: "studio-v1", version: 1, checksumSha256: required("PROCESSING_PROFILE_SHA256") } as const;
const projectStore = new ProjectStore({ repository, profileRef, nextUlid: ulid, now: () => new Date().toISOString() });
const inspector = new FfmpegMediaInspector({ id: required("DECODER_ARTIFACT_ID"), version: required("DECODER_ARTIFACT_VERSION"),
  ffmpegSha256: required("FFMPEG_SHA256"), ffprobeSha256: required("FFPROBE_SHA256"), artifactSha256: required("DECODER_ARTIFACT_SHA256") },
required("FFMPEG_PATH"), required("FFPROBE_PATH"));
const service = new UploadService({ projectStore, s3: new AwsS3Gateway(), inspector, bucket: required("MEDIA_BUCKET_NAME"),
  kmsKeyArn: required("KMS_KEY_ARN"), profileRef,
  profile: { maximumUploadBytes: 2_147_483_648, uploadAuthorizationMaximumSeconds: 900,
    acceptedContentTypes: ["audio/wav", "audio/mpeg", "audio/mp4", "audio/flac"],
    maximumDurationSamples: positiveSafeIntegerSetting(process.env, "MAXIMUM_RAW_DURATION_SAMPLES"),
    maximumChannels: 8, maximumSampleRateHz: 192_000, maximumProbeOutputBytes: 1_048_576,
    maximumDecodeWallSeconds: 900, maximumDecodeStderrBytes: 1_048_576 },
  verifierComponent: { name: "studio-upload-verifier", version: "1", imageDigest: required("VERIFIER_ARTIFACT_SHA256") },
  verifierConfiguration: { id: "upload-verifier", version: 1, checksumSha256: required("VERIFIER_CONFIG_SHA256") },
  canonicalizationConfiguration: { id: "canonicalizer", version: 1, checksumSha256: required("CANONICALIZER_CONFIG_SHA256") },
  nextUlid: ulid, now: () => new Date().toISOString() });
const api = new ProtectedUploadApi(new CognitoAccessTokenVerifier(required("USER_POOL_ID"), required("USER_POOL_CLIENT_ID")), service);

export async function handler(event: HttpEvent): Promise<HttpResult> {
  const correlationId = event.headers["x-correlation-id"] ?? randomUUID();
  const authorization = event.headers.authorization ?? "";
  let body: unknown;
  try { body = JSON.parse(event.body ?? "null") as unknown; }
  catch { return { statusCode: 400, headers: { "content-type": "application/json" }, body: JSON.stringify({ code: "REQUEST_INVALID", message: "The request is invalid.", field: "request", correlationId }) }; }
  const path = event.rawPath;
  const result = path.endsWith(":complete") ? await api.complete(authorization, correlationId, body)
    : path.endsWith("download-authorization") ? await api.authorizeGet(authorization, correlationId, body)
      : await api.authorize(authorization, correlationId, body);
  const statusCode = result.ok ? (path.endsWith(":complete") ? 200 : 201)
    : result.error.code === "UNAUTHORIZED" ? 401 : result.error.code === "NOT_FOUND" ? 404
      : result.error.code === "UPLOAD_STORAGE_UNAVAILABLE" || result.error.code === "PROJECT_STORE_UNAVAILABLE" ? 503
        : result.error.code.includes("CONFLICT") || result.error.code === "UPLOAD_ALREADY_ACCEPTED" ? 409 : 400;
  return { statusCode, headers: { "content-type": "application/json", "x-correlation-id": correlationId }, body: JSON.stringify(result.ok ? result.value : result.error) };
}
