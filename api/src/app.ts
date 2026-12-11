// Track API: upload a recording, start enhancement, poll for the result, save transcript edits.
// All AWS access goes through Deps so the logic can be tested without AWS.

import { normalizeTranscript } from "./transcript.js";

export type TrackStatus = "UPLOADING" | "ENHANCING" | "ENHANCED" | "FAILED";

export type TranscriptStatus = "NONE" | "TRANSCRIBING" | "READY" | "FAILED";
export type TranscribeJobStatus = "IN_PROGRESS" | "COMPLETED" | "FAILED";

/** Speakers Transcribe is asked to tell apart (a host and a guest). */
export const MAX_SPEAKERS = 2;

export interface Track {
  userId: string;
  trackId: string;
  filename: string;
  contentType: string;
  status: TrackStatus;
  rawKey: string;
  /** Where SageMaker will write the enhanced audio, set once enhancement starts. */
  enhancedKey?: string;
  /** Where SageMaker will write an error report if enhancement fails. */
  failureKey?: string;
  createdAt: string;
  /** Missing on tracks created before transcription existed, which means NONE. */
  transcriptStatus?: TranscriptStatus;
  /** Name of the latest Transcribe job; names must be unique so each attempt gets its own. */
  transcriptJob?: string;
  /** Ranges of the original audio (seconds) the user removed by editing the transcript. Missing means none. */
  cuts?: Cut[];
}

/** A removed range of the original audio, in seconds. */
export interface Cut { start: number; end: number }

/** Plenty for hours of audio cut word by word, while keeping the track item well under DynamoDB's 400 KB. */
export const MAX_CUTS = 5000;

export interface Deps {
  tracks: {
    put(track: Track): Promise<void>;
    /** Writes only the given fields, so concurrent requests changing different fields do not overwrite each other. */
    patch(track: Track, fields: Partial<Track>): Promise<Track>;
    get(userId: string, trackId: string): Promise<Track | undefined>;
    list(userId: string): Promise<Track[]>;
  };
  storage: {
    presignUpload(key: string, contentType: string): Promise<{ url: string; fields: Record<string, string> }>;
    exists(key: string): Promise<boolean>;
    presignDownload(key: string, filename: string, contentType: string): Promise<string>;
    /** A GET URL a browser app can fetch (no attachment disposition). */
    presignInline(key: string, contentType: string): Promise<string>;
    getJson(key: string): Promise<unknown>;
    putJson(key: string, value: unknown): Promise<void>;
  };
  transcriber: {
    /** Transcribes the object at mediaKey and writes the provider's JSON to outputKey in the media bucket. */
    start(jobName: string, mediaKey: string, outputKey: string, maxSpeakers: number): Promise<void>;
    status(jobName: string): Promise<TranscribeJobStatus>;
  };
  enhancer: {
    start(rawKey: string, contentType: string, trackId: string): Promise<{ enhancedKey: string; failureKey: string }>;
  };
  newId(): string;
  now(): string;
}

export interface HttpEvent {
  routeKey: string;
  body?: string;
  isBase64Encoded?: boolean;
  pathParameters?: Record<string, string | undefined>;
  requestContext: { authorizer?: { jwt?: { claims?: Record<string, unknown> } } };
}
export interface HttpResult { statusCode: number; headers: Record<string, string>; body: string }

export const CONTENT_TYPES = ["audio/wav", "audio/x-wav", "audio/mpeg", "audio/mp4", "audio/x-m4a", "audio/flac"];

function json(statusCode: number, body: unknown): HttpResult {
  return { statusCode, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}
const error = (statusCode: number, message: string) => json(statusCode, { message });

function parseBody(event: HttpEvent): Record<string, unknown> | undefined {
  try {
    const text = event.isBase64Encoded ? Buffer.from(event.body ?? "", "base64").toString("utf8") : event.body ?? "";
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** The cut list from a request body, or why it is invalid: sorted, non-overlapping ranges within the audio's timeline. */
export function parseCuts(value: unknown): Cut[] | string {
  if (!Array.isArray(value)) return "cuts must be an array.";
  if (value.length > MAX_CUTS) return `cuts can have at most ${MAX_CUTS} items.`;
  const cuts: Cut[] = [];
  for (const [i, item] of value.entries()) {
    const { start, end } = (typeof item === "object" && item !== null ? item : {}) as Record<string, unknown>;
    if (typeof start !== "number" || typeof end !== "number" || !Number.isFinite(start) || !Number.isFinite(end)) {
      return `cuts[${i}] needs numeric start and end (seconds).`;
    }
    if (start < 0 || end <= start) return `cuts[${i}] must have 0 <= start < end.`;
    const previous = cuts[cuts.length - 1];
    if (previous && start < previous.end) return `cuts[${i}] must start at or after the end of the cut before it (sorted, non-overlapping).`;
    cuts.push({ start, end });
  }
  return cuts;
}

/** Keep the user's file name readable in the S3 key without letting it shape the path. */
function safeName(filename: string): string {
  return filename.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "").slice(-100) || "audio";
}
function enhancedName(filename: string): string {
  return `${filename.replace(/\.[^.]*$/, "")}-enhanced.flac`;
}

/** An ENHANCING track is finished once SageMaker has written its output or failure object. */
async function refresh(deps: Deps, track: Track): Promise<Track> {
  if (track.status !== "ENHANCING" || !track.enhancedKey || !track.failureKey) return track;
  const status: TrackStatus | undefined = (await deps.storage.exists(track.enhancedKey)) ? "ENHANCED"
    : (await deps.storage.exists(track.failureKey)) ? "FAILED" : undefined;
  if (!status) return track;
  return deps.tracks.patch(track, { status });
}

const transcriptKey = (track: Track, name: string) => `transcripts/${track.userId}/${track.trackId}/${name}`;

/** A TRANSCRIBING track is finished once Transcribe completes (normalize its output once) or fails. */
async function refreshTranscript(deps: Deps, track: Track): Promise<Track> {
  if (track.transcriptStatus !== "TRANSCRIBING" || !track.transcriptJob) return track;
  const job = await deps.transcriber.status(track.transcriptJob);
  if (job === "IN_PROGRESS") return track;
  if (job === "COMPLETED") {
    await deps.storage.putJson(transcriptKey(track, "words.json"), normalizeTranscript(await deps.storage.getJson(transcriptKey(track, "provider.json"))));
  }
  return deps.tracks.patch(track, { transcriptStatus: job === "COMPLETED" ? "READY" : "FAILED" });
}

async function view(deps: Deps, track: Track) {
  const { userId: _userId, rawKey, enhancedKey, failureKey: _failureKey, transcriptJob: _transcriptJob, ...shown } = track;
  return {
    ...shown,
    transcriptStatus: track.transcriptStatus ?? "NONE",
    cuts: track.cuts ?? [],
    transcriptUrl: track.transcriptStatus === "READY"
      ? await deps.storage.presignInline(transcriptKey(track, "words.json"), "application/json") : undefined,
    rawUrl: track.status === "UPLOADING" ? undefined : await deps.storage.presignDownload(rawKey, track.filename, track.contentType),
    enhancedUrl: track.status === "ENHANCED" && enhancedKey
      ? await deps.storage.presignDownload(enhancedKey, enhancedName(track.filename), "audio/flac") : undefined,
  };
}

export async function handle(deps: Deps, event: HttpEvent): Promise<HttpResult> {
  const userId = event.requestContext.authorizer?.jwt?.claims?.sub;
  if (typeof userId !== "string" || userId.length === 0) return error(401, "Authentication is required.");
  const trackId = event.pathParameters?.trackId ?? "";

  switch (event.routeKey) {
    case "POST /tracks": {
      const body = parseBody(event);
      const filename = body?.filename;
      const contentType = body?.contentType;
      if (typeof filename !== "string" || filename.length === 0 || filename.length > 200) return error(400, "filename is required (1-200 characters).");
      if (typeof contentType !== "string" || !CONTENT_TYPES.includes(contentType)) return error(400, `contentType must be one of: ${CONTENT_TYPES.join(", ")}.`);
      const id = deps.newId();
      const track: Track = {
        userId, trackId: id, filename, contentType, status: "UPLOADING",
        rawKey: `raw/${userId}/${id}/${safeName(filename)}`, createdAt: deps.now(),
      };
      await deps.tracks.put(track);
      return json(201, { track: await view(deps, track), upload: await deps.storage.presignUpload(track.rawKey, contentType) });
    }
    case "GET /tracks": {
      const tracks = await deps.tracks.list(userId);
      return json(200, { tracks: tracks.map(({ trackId: id, filename, status, createdAt }) => ({ trackId: id, filename, status, createdAt })) });
    }
    case "GET /tracks/{trackId}": {
      const track = await deps.tracks.get(userId, trackId);
      if (!track) return error(404, "Track not found.");
      return json(200, { track: await view(deps, await refreshTranscript(deps, await refresh(deps, track))) });
    }
    case "POST /tracks/{trackId}/enhance": {
      const found = await deps.tracks.get(userId, trackId);
      if (!found) return error(404, "Track not found.");
      const track = await refresh(deps, found);
      if (track.status === "ENHANCING") return json(202, { track: await view(deps, track) });
      if (!(await deps.storage.exists(track.rawKey))) return error(409, "The upload has not finished.");
      const started = await deps.enhancer.start(track.rawKey, track.contentType, track.trackId);
      const updated = await deps.tracks.patch(track, { status: "ENHANCING", ...started });
      return json(202, { track: await view(deps, updated) });
    }
    case "POST /tracks/{trackId}/transcribe": {
      const found = await deps.tracks.get(userId, trackId);
      if (!found) return error(404, "Track not found.");
      const track = await refreshTranscript(deps, found);
      if (track.transcriptStatus === "TRANSCRIBING") return json(202, { track: await view(deps, track) });
      if (!(await deps.storage.exists(track.rawKey))) return error(409, "The upload has not finished.");
      const transcriptJob = `${track.trackId}-${deps.newId()}`;
      await deps.transcriber.start(transcriptJob, track.rawKey, transcriptKey(track, "provider.json"), MAX_SPEAKERS);
      const updated = await deps.tracks.patch(track, { transcriptStatus: "TRANSCRIBING", transcriptJob });
      return json(202, { track: await view(deps, updated) });
    }
    case "PUT /tracks/{trackId}/edits": {
      const track = await deps.tracks.get(userId, trackId);
      if (!track) return error(404, "Track not found.");
      const body = parseBody(event);
      if (!body) return error(400, "The body must be a JSON object with a cuts array.");
      const cuts = parseCuts(body.cuts);
      if (typeof cuts === "string") return error(400, cuts);
      const updated = await deps.tracks.patch(track, { cuts });
      return json(200, { track: await view(deps, updated) });
    }
    default:
      return error(404, "Not found.");
  }
}
