// Track API: upload a recording, start enhancement, poll for the result.
// All AWS access goes through Deps so the logic can be tested without AWS.

export type TrackStatus = "UPLOADING" | "ENHANCING" | "ENHANCED" | "FAILED";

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
}

export interface Deps {
  tracks: {
    put(track: Track): Promise<void>;
    get(userId: string, trackId: string): Promise<Track | undefined>;
    list(userId: string): Promise<Track[]>;
  };
  storage: {
    presignUpload(key: string, contentType: string): Promise<{ url: string; fields: Record<string, string> }>;
    exists(key: string): Promise<boolean>;
    presignDownload(key: string, filename: string, contentType: string): Promise<string>;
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
  const updated = { ...track, status };
  await deps.tracks.put(updated);
  return updated;
}

async function view(deps: Deps, track: Track) {
  const { userId: _userId, rawKey, enhancedKey, failureKey: _failureKey, ...shown } = track;
  return {
    ...shown,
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
      return json(200, { track: await view(deps, await refresh(deps, track)) });
    }
    case "POST /tracks/{trackId}/enhance": {
      const found = await deps.tracks.get(userId, trackId);
      if (!found) return error(404, "Track not found.");
      const track = await refresh(deps, found);
      if (track.status === "ENHANCING") return json(202, { track: await view(deps, track) });
      if (!(await deps.storage.exists(track.rawKey))) return error(409, "The upload has not finished.");
      const started = await deps.enhancer.start(track.rawKey, track.contentType, track.trackId);
      const updated: Track = { ...track, status: "ENHANCING", ...started };
      await deps.tracks.put(updated);
      return json(202, { track: await view(deps, updated) });
    }
    default:
      return error(404, "Not found.");
  }
}
