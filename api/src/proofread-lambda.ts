// AWS wiring for the proofreading worker: a plain Node Lambda the API invokes asynchronously with a
// ProofreadJob. The model is Claude in Amazon Bedrock, called through bedrock-runtime with a US
// inference profile (newer models are not served in a single region), signed with the function's
// IAM role; there is no API key.
import { AnthropicBedrock } from "@anthropic-ai/bedrock-sdk";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type { ProofreadJob, Track } from "./app.js";
import type { Model } from "./proofread.js";
import { runProofread, type ProofreadDeps } from "./proofread-worker.js";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing configuration: ${name}`);
  return value;
}
const TABLE = required("TRACKS_TABLE");
const BUCKET = required("MEDIA_BUCKET");
const MODEL = required("PROOFREAD_MODEL");

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
const s3 = new S3Client({});
// The SDK retries throttling, 5xx and connection errors itself; one request is a few thousand tokens.
const claude = new AnthropicBedrock({ awsRegion: process.env.AWS_REGION, maxRetries: 4, timeout: 5 * 60 * 1000 });

const model: Model = {
  async generate({ instructions, context, prompt, schema, maxTokens }) {
    const response = await claude.messages.create({
      model: MODEL,
      max_tokens: maxTokens,
      // The recording's glossary is the same for every chunk: cache the system prompt through it.
      system: [
        { type: "text", text: instructions, ...(context ? {} : { cache_control: { type: "ephemeral" as const } }) },
        ...(context ? [{ type: "text" as const, text: context, cache_control: { type: "ephemeral" as const } }] : []),
      ],
      messages: [{ role: "user", content: prompt }],
      output_config: { effort: "medium", format: { type: "json_schema", schema } },
    });
    if (response.stop_reason !== "end_turn") throw new Error(`The model stopped early: ${response.stop_reason}`);
    const text = response.content.find((block) => block.type === "text");
    if (!text || text.type !== "text") throw new Error("The model returned no text.");
    return JSON.parse(text.text);
  },
};

const deps: ProofreadDeps = {
  tracks: {
    async get(userId, trackId) {
      return (await db.send(new GetCommand({ TableName: TABLE, Key: { userId, trackId } }))).Item as Track | undefined;
    },
    async finish(track, jobId, outcome) {
      const done = outcome.status === "DONE";
      try {
        await db.send(new UpdateCommand({ TableName: TABLE, Key: { userId: track.userId, trackId: track.trackId },
          UpdateExpression: done
            ? "SET proofreadStatus = :status, proofreadCorrections = :corrections, transcriptRevision = if_not_exists(transcriptRevision, :zero) + :one REMOVE proofreadError"
            : "SET proofreadStatus = :status, proofreadError = :error",
          ConditionExpression: "proofreadJob = :job AND proofreadStatus = :running",
          ExpressionAttributeValues: { ":status": outcome.status, ":job": jobId, ":running": "RUNNING",
            ...(done ? { ":corrections": outcome.corrections, ":zero": 0, ":one": 1 } : { ":error": outcome.error }) } }));
        return true;
      } catch (error) {
        if (error instanceof Error && error.name === "ConditionalCheckFailedException") return false; // reverted or run again meanwhile
        throw error;
      }
    },
  },
  storage: {
    async getJson(key) {
      const result = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
      return JSON.parse((await result.Body?.transformToString()) ?? "null");
    },
    async putJson(key, value) {
      await s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: key, Body: JSON.stringify(value), ContentType: "application/json" }));
    },
  },
  model,
};

export async function handler(job: ProofreadJob): Promise<void> {
  const status = await runProofread(deps, job);
  console.log(`Proofreading ${job.trackId} (job ${job.jobId}): ${status ?? "no longer current"}`);
}
