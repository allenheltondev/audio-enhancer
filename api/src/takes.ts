// Punch and roll takes: a track's extra recordings, uploaded straight to storage, checked on finalize, and cleaned up
// when abandoned. All storage access goes through TakeDeps so the logic can be tested without AWS.

export const MAX_TAKE_BYTES = 100 * 1024 * 1024;
export const TAKE_CONTENT_TYPES: string[] = ["audio/wav", "audio/x-wav", "audio/mpeg", "audio/mp4", "audio/x-m4a", "audio/webm"];

/** How long an upload may stay unfinished before cleanupAbandoned may delete it. */
const UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;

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
  /** Throws when the bytes are not decodable media. */
  decode(bytes: Uint8Array, contentType: string): Promise<{ durationSeconds: number }>;
  now(): string;
  newId(): string;
}

export type Refusal = { ok: false; status: number; code: string; message: string };
export type Result<T> = ({ ok: true } & T) | Refusal;

const refuse = (status: number, code: string, message: string): Refusal => ({ ok: false, status, code, message });
const notFound = () => refuse(404, "not-found", "Not found.");

const EXTENSIONS: Record<string, string> = {
  "audio/wav": "wav", "audio/x-wav": "wav", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/x-m4a": "m4a", "audio/webm": "webm",
};

export type TakeService = ReturnType<typeof createTakeService>;

export function createTakeService(deps: TakeDeps) {
  const { store, storage } = deps;

  /** The track when the user owns it and it is not deleted; ownership and absence look the same. */
  async function ownedTrack(userId: unknown, trackId: unknown) {
    if (typeof userId !== "string" || !userId || typeof trackId !== "string" || !trackId) return undefined;
    const track = await store.getTrack(userId, trackId);
    if (!track || track.deleted || track.userId !== userId || track.trackId !== trackId) return undefined;
    return track;
  }

  async function ownedTake(userId: string, trackId: string, takeId: unknown) {
    if (typeof takeId !== "string" || !takeId) return undefined;
    const take = await store.getTake(userId, trackId, takeId);
    if (!take || take.userId !== userId || take.trackId !== trackId || take.takeId !== takeId) return undefined;
    return take;
  }

  const revisionProblem = (expected: unknown, actual: number): Refusal | undefined => {
    if (expected === undefined) return undefined;
    if (typeof expected !== "number" || !Number.isInteger(expected)) return refuse(400, "invalid-revision", "expectedRevision must be an integer.");
    return expected === actual ? undefined : refuse(409, "stale-revision", "The track has changed. Reload and try again.");
  };

  async function removeTake(take: Take): Promise<void> {
    await storage.delete(take.key);
    await store.deleteTake(take.userId, take.trackId, take.takeId);
  }

  return {
    async beginUpload(input: { userId: string; trackId: string; contentType: string; sizeBytes: number; expectedRevision?: number }): Promise<Result<{ take: Take; upload: { url: string; fields: Record<string, string> } }>> {
      const track = await ownedTrack(input.userId, input.trackId);
      if (!track) return notFound();
      const stale = revisionProblem(input.expectedRevision, track.revision);
      if (stale) return stale;
      if (typeof input.contentType !== "string" || !TAKE_CONTENT_TYPES.includes(input.contentType)) {
        return refuse(415, "unsupported-type", `contentType must be one of: ${TAKE_CONTENT_TYPES.join(", ")}.`);
      }
      const size = input.sizeBytes;
      if (typeof size !== "number" || !Number.isFinite(size) || size <= 0) return refuse(400, "invalid-size", "sizeBytes must be a positive number.");
      if (size > MAX_TAKE_BYTES) return refuse(413, "too-large", `A take can be at most ${MAX_TAKE_BYTES} bytes.`);
      const takeId = deps.newId();
      const createdAt = deps.now();
      const take: Take = {
        takeId, trackId: input.trackId, userId: input.userId, status: "uploading", contentType: input.contentType, sizeBytes: size,
        createdAt, expiresAt: new Date(Date.parse(createdAt) + UPLOAD_TTL_MS).toISOString(),
        key: `takes/${input.userId}/${input.trackId}/${takeId}`,
      };
      const upload = await storage.presignUpload(take.key, take.contentType);
      await store.putTake(take);
      return { ok: true, take, upload };
    },

    async finalize(input: { userId: string; trackId: string; takeId: string; expectedRevision?: number }): Promise<Result<{ take: Take }>> {
      const track = await ownedTrack(input.userId, input.trackId);
      if (!track) return notFound();
      const take = await ownedTake(input.userId, input.trackId, input.takeId);
      if (!take || take.status === "discarded") return notFound();
      if (take.status === "ready") return { ok: true, take };
      const stale = revisionProblem(input.expectedRevision, track.revision);
      if (stale) return stale;

      const head = await storage.head(take.key);
      if (!head) return refuse(409, "upload-incomplete", "The upload has not arrived yet.");
      const fail = async (status: number, code: string, message: string) => {
        await store.putTake({ ...take, status: "failed" });
        return refuse(status, code, message);
      };
      if (!(head.sizeBytes > 0)) return fail(422, "invalid-media", "The uploaded file is empty.");
      if (head.sizeBytes > MAX_TAKE_BYTES) return fail(413, "too-large", `A take can be at most ${MAX_TAKE_BYTES} bytes.`);
      const bytes = await storage.read(take.key);
      if (!bytes) return refuse(409, "upload-incomplete", "The upload has not arrived yet.");
      if (bytes.byteLength > MAX_TAKE_BYTES) return fail(413, "too-large", `A take can be at most ${MAX_TAKE_BYTES} bytes.`);
      let durationSeconds: number;
      try {
        durationSeconds = (await deps.decode(bytes, take.contentType)).durationSeconds;
      } catch {
        return fail(422, "invalid-media", "The file is not audio that can be decoded.");
      }
      if (typeof durationSeconds !== "number" || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
        return fail(422, "invalid-media", "The audio has no duration.");
      }
      const ready: Take = { ...take, status: "ready", sizeBytes: bytes.byteLength, durationSeconds };
      await store.putTake(ready);
      return { ok: true, take: ready };
    },

    async list(input: { userId: string; trackId: string }): Promise<Result<{ takes: Take[] }>> {
      if (!(await ownedTrack(input.userId, input.trackId))) return notFound();
      const takes = (await store.listTakes(input.userId, input.trackId))
        .filter((take) => take.status === "uploading" || take.status === "ready")
        .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
      return { ok: true, takes };
    },

    async playback(input: { userId: string; trackId: string; takeId: string }): Promise<Result<{ take: Take; url: string }>> {
      if (!(await ownedTrack(input.userId, input.trackId))) return notFound();
      const take = await ownedTake(input.userId, input.trackId, input.takeId);
      if (!take || take.status === "discarded") return notFound();
      if (take.status !== "ready") return refuse(409, "not-ready", "The take is not ready to play.");
      const url = await storage.presignDownload(take.key, `take-${take.takeId}.${EXTENSIONS[take.contentType] ?? "audio"}`, take.contentType);
      return { ok: true, take, url };
    },

    async discard(input: { userId: string; trackId: string; takeId: string }): Promise<Result<{ take: Take }>> {
      if (!(await ownedTrack(input.userId, input.trackId))) return notFound();
      const take = await ownedTake(input.userId, input.trackId, input.takeId);
      if (!take) return notFound();
      if (take.status === "discarded") return { ok: true, take };
      if ((await store.referencedTakeIds(input.userId, input.trackId)).includes(take.takeId)) {
        return refuse(409, "referenced", "The take is in use and cannot be discarded.");
      }
      await storage.delete(take.key);
      const discarded: Take = { ...take, status: "discarded" };
      await store.putTake(discarded);
      return { ok: true, take: discarded };
    },

    /** Deletes uploads that never finished (or failed) and have expired. Ready and referenced takes stay. */
    async cleanupAbandoned(input: { userId: string; trackId: string; now?: string }): Promise<Result<{ deletedTakeIds: string[] }>> {
      const now = Date.parse(input.now ?? deps.now());
      const referenced = new Set(await store.referencedTakeIds(input.userId, input.trackId));
      const deletedTakeIds: string[] = [];
      for (const take of await store.listTakes(input.userId, input.trackId)) {
        if (take.status !== "uploading" && take.status !== "failed") continue;
        if (referenced.has(take.takeId) || !(Date.parse(take.expiresAt) <= now)) continue;
        await removeTake(take);
        deletedTakeIds.push(take.takeId);
      }
      return { ok: true, deletedTakeIds };
    },

    /** The track is gone: so are all its takes, referenced or not. */
    async handleTrackDeleted(input: { userId: string; trackId: string }): Promise<Result<{ deletedTakeIds: string[] }>> {
      const deletedTakeIds: string[] = [];
      for (const take of await store.listTakes(input.userId, input.trackId)) {
        await removeTake(take);
        deletedTakeIds.push(take.takeId);
      }
      return { ok: true, deletedTakeIds };
    },
  };
}
