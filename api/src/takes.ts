// Punch-and-roll takes: short replacement recordings uploaded against a track, kept until they are
// referenced by an edit or discarded. All store and storage access goes through TakeDeps so the
// service can be tested without AWS. Every method resolves a result object; client errors are
// answers, never throws.

/** The most a take's audio may be, declared or actual. */
export const MAX_TAKE_BYTES = 100 * 1024 * 1024;

/** The content types a take may be uploaded as. */
export const TAKE_CONTENT_TYPES = ["audio/wav", "audio/mpeg", "audio/mp4", "audio/x-m4a", "audio/webm"];

/** How long an unfinished upload is kept before cleanupAbandoned removes it. */
const TAKE_TTL_MS = 60 * 60 * 1000;

export interface Take {
  takeId: string;
  trackId: string;
  userId: string;
  status: "uploading" | "ready" | "failed" | "discarded";
  contentType: string;
  sizeBytes?: number;
  durationSeconds?: number;
  createdAt: string;
  expiresAt: string;
  key: string;
}

export interface TakeDeps {
  store: {
    getTrack(userId: string, trackId: string): Promise<{ trackId: string; userId: string; revision: number; deleted?: boolean } | undefined>;
    getTake(userId: string, trackId: string, takeId: string): Promise<Take | undefined>;
    listTakes(userId: string, trackId: string): Promise<Take[]>;
    putTake(take: Take): Promise<void>;
    deleteTake(userId: string, trackId: string, takeId: string): Promise<void>;
    referencedTakeIds(userId: string, trackId: string): Promise<string[]>;
  };
  storage: {
    presignUpload(key: string, contentType: string): Promise<{ url: string; fields: Record<string, string> }>;
    presignDownload(key: string, filename: string, contentType: string): Promise<string>;
    head(key: string): Promise<{ sizeBytes: number; contentType?: string } | undefined>;
    read(key: string): Promise<Uint8Array | undefined>;
    delete(key: string): Promise<void>;
  };
  /** Decodes the audio and returns its duration; throws when the bytes are not decodable media. */
  decode(bytes: Uint8Array, contentType: string): Promise<{ durationSeconds: number }>;
  now(): string;
  newId(): string;
}

export type TakeResult<T> = { ok: true } & T | { ok: false; status: number; code: string; message: string };

const refusal = (status: number, code: string, message: string): { ok: false; status: number; code: string; message: string } =>
  ({ ok: false, status, code, message });

/** One answer for a missing track, a missing take, another user's and a discarded take: absence. */
const notFound = () => refusal(404, "not-found", "Not found.");

/** The storage key of a take's object: scoped under the user, the track and the take. */
const takeKey = (userId: string, trackId: string, takeId: string) => `takes/${userId}/${trackId}/${takeId}`;

/**
 * The track a take belongs to, or why the request cannot proceed. Ownership is indistinguishable
 * from absence: another user's track, a deleted track and a missing one are all the same 404, and
 * this is decided before any other validation so a non-owner learns nothing from validation errors.
 */
async function ownedTrack(deps: TakeDeps, userId: string, trackId: string) {
  const track = await deps.store.getTrack(userId, trackId);
  if (!track || track.userId !== userId || track.deleted) return undefined;
  return track;
}

/** The take, or the same 404 as a missing track: another user's take reads as absent. */
async function ownedTake(deps: TakeDeps, userId: string, trackId: string, takeId: string) {
  const track = await ownedTrack(deps, userId, trackId);
  if (!track) return { track: undefined, take: undefined };
  const take = await deps.store.getTake(userId, trackId, takeId);
  if (!take || take.userId !== userId) return { track, take: undefined };
  return { track, take };
}

export function createTakeService(deps: TakeDeps) {
  return {
    async beginUpload(input: { userId: string; trackId: string; contentType: string; sizeBytes: number; expectedRevision?: number }):
      Promise<TakeResult<{ take: Take; upload: { url: string; fields: Record<string, string> } }>> {
      const track = await ownedTrack(deps, input.userId, input.trackId);
      if (!track) return notFound();
      if (input.expectedRevision !== undefined && input.expectedRevision !== track.revision) {
        return refusal(409, "stale-revision", "The track has changed since this upload was started. Load it again.");
      }
      if (!TAKE_CONTENT_TYPES.includes(input.contentType)) {
        return refusal(415, "unsupported-type", `contentType must be one of: ${TAKE_CONTENT_TYPES.join(", ")}.`);
      }
      if (typeof input.sizeBytes !== "number" || !Number.isFinite(input.sizeBytes) || input.sizeBytes <= 0) {
        return refusal(400, "invalid-size", "sizeBytes must be a positive number.");
      }
      if (input.sizeBytes > MAX_TAKE_BYTES) {
        return refusal(413, "too-large", `A take can be at most ${MAX_TAKE_BYTES} bytes.`);
      }
      const takeId = deps.newId();
      const createdAt = deps.now();
      const take: Take = {
        takeId, trackId: input.trackId, userId: input.userId, status: "uploading",
        contentType: input.contentType, sizeBytes: input.sizeBytes,
        createdAt, expiresAt: new Date(Date.parse(createdAt) + TAKE_TTL_MS).toISOString(),
        key: takeKey(input.userId, input.trackId, takeId),
      };
      await deps.store.putTake(take);
      const upload = await deps.storage.presignUpload(take.key, take.contentType);
      return { ok: true, take, upload };
    },

    async finalize(input: { userId: string; trackId: string; takeId: string; expectedRevision?: number }):
      Promise<TakeResult<{ take: Take }>> {
      const { track, take } = await ownedTake(deps, input.userId, input.trackId, input.takeId);
      if (!track || !take || take.status === "discarded") return notFound();
      if (input.expectedRevision !== undefined && input.expectedRevision !== track.revision) {
        return refusal(409, "stale-revision", "The track has changed since this upload was started. Load it again.");
      }
      // A second finalize of a ready take changes nothing: the same take comes back, undecoded again.
      if (take.status === "ready") return { ok: true, take };
      const head = await deps.storage.head(take.key);
      if (!head) return refusal(409, "upload-incomplete", "The upload has not finished. Try again once it has.");
      if (head.sizeBytes <= 0) return refusal(400, "invalid-size", "The uploaded object is empty.");
      if (head.sizeBytes > MAX_TAKE_BYTES) {
        return refusal(413, "too-large", `A take can be at most ${MAX_TAKE_BYTES} bytes.`);
      }
      const bytes = await deps.storage.read(take.key);
      if (!bytes) return refusal(409, "upload-incomplete", "The upload has not finished. Try again once it has.");
      if (bytes.length > MAX_TAKE_BYTES) {
        return refusal(413, "too-large", `A take can be at most ${MAX_TAKE_BYTES} bytes.`);
      }
      let durationSeconds: number;
      try {
        durationSeconds = (await deps.decode(bytes, take.contentType)).durationSeconds;
      } catch {
        const failed: Take = { ...take, status: "failed" };
        await deps.store.putTake(failed);
        return refusal(422, "invalid-media", "The uploaded audio could not be decoded. Record the take again.");
      }
      if (typeof durationSeconds !== "number" || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
        const failed: Take = { ...take, status: "failed" };
        await deps.store.putTake(failed);
        return refusal(422, "invalid-media", "The uploaded audio has no playable duration. Record the take again.");
      }
      // Only the status and the decoded duration change: the take keeps its declared contentType/sizeBytes.
      const ready: Take = { ...take, status: "ready", durationSeconds };
      await deps.store.putTake(ready);
      return { ok: true, take: ready };
    },

    async list(input: { userId: string; trackId: string }): Promise<TakeResult<{ takes: Take[] }>> {
      const track = await ownedTrack(deps, input.userId, input.trackId);
      if (!track) return notFound();
      const takes = (await deps.store.listTakes(input.userId, input.trackId))
        .filter((take) => take.status === "uploading" || take.status === "ready")
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      return { ok: true, takes };
    },

    async playback(input: { userId: string; trackId: string; takeId: string }):
      Promise<TakeResult<{ take: Take; url: string }>> {
      const { track, take } = await ownedTake(deps, input.userId, input.trackId, input.takeId);
      if (!track || !take || take.status === "discarded") return notFound();
      if (take.status !== "ready") return refusal(409, "not-ready", "The take is not ready to play yet.");
      const url = await deps.storage.presignDownload(take.key, `${take.takeId}.${extensionOf(take.contentType)}`, take.contentType);
      return { ok: true, take, url };
    },

    async discard(input: { userId: string; trackId: string; takeId: string }): Promise<TakeResult<{ take: Take }>> {
      const { track, take } = await ownedTake(deps, input.userId, input.trackId, input.takeId);
      if (!track || !take) return notFound();
      // Discarding twice is the same answer, and a second call does not try to delete the object again.
      if (take.status === "discarded") return { ok: true, take };
      const referenced = await deps.store.referencedTakeIds(input.userId, input.trackId);
      if (referenced.includes(take.takeId)) {
        return refusal(409, "referenced", "This take is used by an edit. Remove the edit first.");
      }
      const discarded: Take = { ...take, status: "discarded" };
      await deps.store.putTake(discarded);
      await deps.storage.delete(take.key);
      return { ok: true, take: discarded };
    },

    async cleanupAbandoned(input: { userId: string; trackId: string; now?: string }):
      Promise<TakeResult<{ deletedTakeIds: string[] }>> {
      const track = await ownedTrack(deps, input.userId, input.trackId);
      if (!track) return notFound();
      const at = input.now ?? deps.now();
      const referenced = new Set(await deps.store.referencedTakeIds(input.userId, input.trackId));
      const deletedTakeIds: string[] = [];
      for (const take of await deps.store.listTakes(input.userId, input.trackId)) {
        if (take.status !== "uploading" && take.status !== "failed") continue;
        if (referenced.has(take.takeId)) continue;
        if (take.expiresAt > at) continue;
        await deps.storage.delete(take.key);
        await deps.store.deleteTake(input.userId, input.trackId, take.takeId);
        deletedTakeIds.push(take.takeId);
      }
      return { ok: true, deletedTakeIds };
    },

    async handleTrackDeleted(input: { userId: string; trackId: string }):
      Promise<TakeResult<{ deletedTakeIds: string[] }>> {
      const deletedTakeIds: string[] = [];
      for (const take of await deps.store.listTakes(input.userId, input.trackId)) {
        await deps.storage.delete(take.key);
        await deps.store.deleteTake(input.userId, input.trackId, take.takeId);
        deletedTakeIds.push(take.takeId);
      }
      return { ok: true, deletedTakeIds };
    },
  };
}

export type TakeService = ReturnType<typeof createTakeService>;

/** A short file extension for a take's download name, from its content type. */
function extensionOf(contentType: string): string {
  switch (contentType) {
    case "audio/wav": return "wav";
    case "audio/mpeg": return "mp3";
    case "audio/mp4": return "m4a";
    case "audio/x-m4a": return "m4a";
    case "audio/webm": return "webm";
    default: return "audio";
  }
}
