// AWS wiring for the export worker. It runs in a container image that has ffmpeg (export.Dockerfile)
// and is invoked asynchronously by the API with an ExportJob.
import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { Upload } from "@aws-sdk/lib-storage";
import type { ExportJob, Track } from "./app.js";
import { putActivity } from "./activity.js";
import { runExport, type WorkerDeps } from "./exporter.js";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing configuration: ${name}`);
  return value;
}
const TABLE = required("TRACKS_TABLE");
const BUCKET = required("MEDIA_BUCKET");

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
const s3 = new S3Client({});

const deps: WorkerDeps = {
  activity: { track: putActivity },
  tracks: {
    async get(userId, trackId) {
      return (await db.send(new GetCommand({ TableName: TABLE, Key: { userId, trackId } }))).Item as Track | undefined;
    },
    async finishExport(track, result) {
      try {
        await db.send(new UpdateCommand({ TableName: TABLE, Key: { userId: track.userId, trackId: track.trackId },
          UpdateExpression: "SET #export = :export", ConditionExpression: "#export.exportId = :id",
          ExpressionAttributeNames: { "#export": "export" }, ExpressionAttributeValues: { ":export": result, ":id": result.exportId } }));
        return true;
      } catch (error) {
        if (error instanceof Error && error.name === "ConditionalCheckFailedException") return false; // a newer export replaced this one
        throw error;
      }
    },
  },
  storage: {
    async download(key, path) {
      const result = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
      await pipeline(result.Body as Readable, createWriteStream(path));
    },
    async upload(key, path, contentType) {
      await new Upload({ client: s3, params: { Bucket: BUCKET, Key: key, Body: createReadStream(path), ContentType: contentType } }).done();
    },
    async getJson(key) {
      const result = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
      return JSON.parse((await result.Body?.transformToString()) ?? "null");
    },
    async putText(key, text, contentType) {
      await s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: key, Body: text, ContentType: contentType }));
    },
  },
};

export async function handler(job: ExportJob): Promise<void> {
  await runExport(deps, job);
}
