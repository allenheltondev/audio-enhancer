import { randomUUID } from "node:crypto";
import { ConditionalCheckFailedException, DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { CopyObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { InvokeEndpointAsyncCommand, SageMakerRuntimeClient } from "@aws-sdk/client-sagemaker-runtime";
import { TranscribeClient, GetTranscriptionJobCommand, StartTranscriptionJobCommand } from "@aws-sdk/client-transcribe";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { putActivity } from "./activity.js";
import { putNarration } from "./narration.js";
import { handle, resendNarrations, type Deps, type HttpEvent, type HttpResult, type Track } from "./app.js";
import { createBookedClient } from "./booked.js";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing configuration: ${name}`);
  return value;
}
const TABLE = required("TRACKS_TABLE");
const BUCKET = required("MEDIA_BUCKET");
const ENDPOINT = required("ENHANCEMENT_ENDPOINT");
const EXPORT_FUNCTION = required("EXPORT_FUNCTION");
const PROOFREAD_FUNCTION = required("PROOFREAD_FUNCTION");
/** The stack resolves this to Booked's URL or "none"; anything that is not a URL turns linking blog posts off. */
const BOOKED_API_URL = /^https?:\/\//.test(process.env.BOOKED_API_URL ?? "") ? process.env.BOOKED_API_URL! : "";
/** The public bucket finished narrations are published to ("none" or empty turns publishing off), and an optional folder in it. */
const PUBLISH_BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(process.env.PUBLISH_BUCKET ?? "") && process.env.PUBLISH_BUCKET !== "none" ? process.env.PUBLISH_BUCKET! : "";
const PUBLISH_PREFIX = (process.env.PUBLISH_PREFIX === "none" ? "" : process.env.PUBLISH_PREFIX ?? "").replace(/^\/+/, "").replace(/([^/])$/, "$1/");
const MAX_UPLOAD_BYTES = 1024 ** 3; // SageMaker async inference accepts payloads up to 1 GB
const URL_SECONDS = 900;

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
const s3 = new S3Client({});
// The public bucket may live in another region than this stack.
const publishS3 = new S3Client({ followRegionRedirects: true });
const sagemaker = new SageMakerRuntimeClient({});
const transcribe = new TranscribeClient({});
const lambda = new LambdaClient({});

function keyOf(location: string | undefined): string {
  const prefix = `s3://${BUCKET}/`;
  if (!location?.startsWith(prefix)) throw new Error(`Unexpected SageMaker location: ${location}`);
  return location.slice(prefix.length);
}

/** An update of only the given fields of a track that exists; a field given as undefined is removed. */
function patchInput(track: Track, fields: Partial<Track>) {
  const names = Object.keys(fields) as (keyof Track)[];
  const set = names.filter((name) => fields[name] !== undefined);
  const remove = names.filter((name) => fields[name] === undefined);
  const clauses = [
    set.length ? `SET ${set.map((_, index) => `#s${index} = :v${index}`).join(", ")}` : "",
    remove.length ? `REMOVE ${remove.map((_, index) => `#r${index}`).join(", ")}` : "",
  ];
  return {
    TableName: TABLE, Key: { userId: track.userId, trackId: track.trackId },
    UpdateExpression: clauses.filter(Boolean).join(" "),
    ExpressionAttributeNames: Object.fromEntries([...set.map((name, index) => [`#s${index}`, name]), ...remove.map((name, index) => [`#r${index}`, name])]) as Record<string, string>,
    ...(set.length ? { ExpressionAttributeValues: Object.fromEntries(set.map((name, index) => [`:v${index}`, fields[name]])) as Record<string, unknown> } : {}),
    ConditionExpression: "attribute_exists(trackId)",
  };
}

const deps: Deps = {
  tracks: {
    async put(track) { await db.send(new PutCommand({ TableName: TABLE, Item: track })); },
    async patch(track, fields) {
      await db.send(new UpdateCommand(patchInput(track, fields)));
      return { ...track, ...fields };
    },
    async patchIf(track, fields, seq) {
      const input = patchInput(track, fields);
      try {
        const result = await db.send(new UpdateCommand({
          ...input,
          ConditionExpression: `${input.ConditionExpression} AND ${seq === undefined ? "attribute_not_exists(#narrated)" : "#narrated.#seq = :seq"}`,
          ExpressionAttributeNames: { ...input.ExpressionAttributeNames, "#narrated": "narrated", ...(seq === undefined ? {} : { "#seq": "seq" }) },
          ...(seq === undefined ? {} : { ExpressionAttributeValues: { ...input.ExpressionAttributeValues, ":seq": seq } }),
          ReturnValues: "ALL_NEW",
        }));
        return result.Attributes as Track;
      } catch (cause) {
        if (cause instanceof ConditionalCheckFailedException) return undefined;
        throw cause;
      }
    },
    async get(userId, trackId, options) {
      return (await db.send(new GetCommand({ TableName: TABLE, Key: { userId, trackId }, ConsistentRead: options?.consistent === true })))
        .Item as Track | undefined;
    },
    async list(userId) {
      const result = await db.send(new QueryCommand({ TableName: TABLE, KeyConditionExpression: "userId = :u",
        ExpressionAttributeValues: { ":u": userId } }));
      return ((result.Items ?? []) as Track[]).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },
    async unsent(limit) {
      // A sparse index: only rows with updates still to send have the attribute, so this reads those rows alone.
      const result = await db.send(new QueryCommand({ TableName: TABLE, IndexName: "unsent", KeyConditionExpression: "unsent = :y",
        ExpressionAttributeValues: { ":y": "1" }, Limit: limit }));
      return (result.Items ?? []) as { userId: string; trackId: string }[];
    },
  },
  storage: {
    async presignUpload(key, contentType) {
      const { url, fields } = await createPresignedPost(s3, { Bucket: BUCKET, Key: key, Expires: URL_SECONDS,
        Fields: { "Content-Type": contentType },
        Conditions: [["content-length-range", 1, MAX_UPLOAD_BYTES], ["eq", "$Content-Type", contentType]] });
      return { url, fields };
    },
    async exists(key) {
      try { await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key })); return true; }
      catch (error) {
        if (error instanceof Error && (error.name === "NotFound" || error.name === "NoSuchKey")) return false;
        throw error;
      }
    },
    presignDownload(key, filename, contentType) {
      return getSignedUrl(s3, new GetObjectCommand({ Bucket: BUCKET, Key: key, ResponseContentType: contentType,
        ResponseContentDisposition: `attachment; filename*=UTF-8''${encodeURIComponent(filename)}` }), { expiresIn: URL_SECONDS });
    },
    presignInline(key, contentType) {
      return getSignedUrl(s3, new GetObjectCommand({ Bucket: BUCKET, Key: key, ResponseContentType: contentType }), { expiresIn: URL_SECONDS });
    },
    async getJson(key) {
      const result = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
      return JSON.parse((await result.Body?.transformToString()) ?? "null");
    },
    async putJson(key, value) {
      await s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: key, Body: JSON.stringify(value), ContentType: "application/json" }));
    },
  },
  transcriber: {
    async start(jobName, mediaKey, outputKey, maxSpeakers) {
      await transcribe.send(new StartTranscriptionJobCommand({ TranscriptionJobName: jobName, LanguageCode: "en-US",
        Media: { MediaFileUri: `s3://${BUCKET}/${mediaKey}` }, OutputBucketName: BUCKET, OutputKey: outputKey,
        Settings: { ShowSpeakerLabels: true, MaxSpeakerLabels: maxSpeakers } }));
    },
    async status(jobName) {
      const result = await transcribe.send(new GetTranscriptionJobCommand({ TranscriptionJobName: jobName }));
      const status = result.TranscriptionJob?.TranscriptionJobStatus;
      return status === "COMPLETED" ? "COMPLETED" : status === "FAILED" ? "FAILED" : "IN_PROGRESS";
    },
  },
  enhancer: {
    async start(rawKey, contentType, trackId) {
      const result = await sagemaker.send(new InvokeEndpointAsyncCommand({ EndpointName: ENDPOINT,
        InputLocation: `s3://${BUCKET}/${rawKey}`, ContentType: contentType, InferenceId: trackId, InvocationTimeoutSeconds: 3600 }));
      return { enhancedKey: keyOf(result.OutputLocation), failureKey: keyOf(result.FailureLocation) };
    },
  },
  exporter: {
    async start(job) {
      await lambda.send(new InvokeCommand({ FunctionName: EXPORT_FUNCTION, InvocationType: "Event", Payload: JSON.stringify(job) }));
    },
  },
  proofreader: {
    async start(job) {
      await lambda.send(new InvokeCommand({ FunctionName: PROOFREAD_FUNCTION, InvocationType: "Event", Payload: JSON.stringify(job) }));
    },
  },
  activity: { track: putActivity },
  narration: { report: putNarration },
  publisher: PUBLISH_BUCKET ? {
    async publish(sourceKey, name, contentType) {
      const key = `${PUBLISH_PREFIX}${name}`;
      // Readable by anyone through the object's own ACL, the way the files were published by hand.
      await publishS3.send(new CopyObjectCommand({ Bucket: PUBLISH_BUCKET, Key: key, ACL: "public-read",
        CopySource: `${BUCKET}/${sourceKey.split("/").map(encodeURIComponent).join("/")}`,
        MetadataDirective: "REPLACE", ContentType: contentType }));
      return `https://${PUBLISH_BUCKET}.s3.amazonaws.com/${key.split("/").map(encodeURIComponent).join("/")}`;
    },
  } : undefined,
  booked: BOOKED_API_URL ? createBookedClient(BOOKED_API_URL) : undefined,
  newId: randomUUID,
  now: () => new Date().toISOString(),
};

/** The schedule's event (see ResendNarrations in template.yaml), as opposed to an HTTP request. */
const scheduled = (event: unknown): boolean => (event as { source?: unknown }).source === "aws.events";

export async function handler(event: HttpEvent): Promise<HttpResult | { resent: number }> {
  if (scheduled(event)) return { resent: await resendNarrations(deps) };
  try { return await handle(deps, event); }
  catch (error) {
    console.error(error);
    return { statusCode: 500, headers: { "content-type": "application/json" }, body: JSON.stringify({ message: "Internal error." }) };
  }
}
