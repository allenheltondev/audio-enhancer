// Takes: alternative recordings of a track (punch and roll). Uploaded straight to storage, then finalized
// once the object has landed and decodes. All access goes through TakeDeps so the logic runs without AWS.

export const MAX_TAKE_BYTES = 100 * 1024 * 1024;
export const TAKE_CONTENT_TYPES: string[] = ["audio/wav", "audio/x-wav", "audio/mpeg", "audio/mp4", "audio/x-m4a", "audio/webm"];

/** How long an upload may stay unfinished before cleanupAbandoned removes it. */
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
  /** Throws when the bytes cannot be decoded. */
  decode(bytes: Uint8Array, contentType: string): Promise<{ durationSeconds: number }>;
  now(): string;
  newId(): string;
}

export type Refusal = { ok: false; status: number; code: string; message: string };
type Result<T> = ({ ok: true } & T) | Refusal;

const refuse = (status: number, code: string, message: string): Refusal => ({ ok: false, status, code, message });
const NOT_FOUND = () => refuse(404, "not-found", "Not found.");

export interface TakeService {
  beginUpload(input: { userId: string; trackId: string; contentType: string; sizeBytes: number; expectedRevision?: number }): Promise<Result<{ take: Take; upload: { url: string; fields: Record<string, string> } }>>;
  finalize(input: { userId: string; trackId: string; takeId: string; expectedRevision?: number }): Promise<Result<{ take: Take }>>;
  list(input: { userId: string; trackId: string }): Promise<Result<{ takes: Take[] }>>;
  playback(input: { userId: string; trackId: string; takeId: string }): Promise<Result<{ take: Take; url: string }>>;
  discard(input: { userId: string; trackId: string; takeId: string }): Promise<Result<{ take: Take }>>;
  cleanupAbandoned(input: { userId: string; trackId: string; now?: string }): Promise<Result<{ deletedTakeIds: string[] }>>;
  handleTrackDeleted(input: { userId: string; trackId: string }): Promise<Result<{ deletedTakeIds: string[] }>>;
}

export function createTakeService(deps: TakeDeps): TakeService {
  const { store, storage } = deps;

  async function liveTrack(userId: string, trackId: string) {
    const track = await store.getTrack(userId, trackId);
    return track && track.userId === userId && !track.deleted ? track : undefined;
  }

  /** A take of this user and track that is not discarded, or undefined. */
  async function visibleTake(userId: string, trackId: string, takeId: string) {
    const take = await store.getTake(userId, trackId, takeId);
    return take && take.userId === userId && take.trackId === trackId ? take : undefined;
  }

  const stale = (expected: number | undefined, revision: number) =>
    expected !== undefined && expected !== revision ? refuse(409, "stale-revision", "The track has changed since it was loaded.") : undefined;

  return {
    async beginUpload({ userId, trackId, contentType, sizeBytes, expectedRevision }) {
      const track = await liveTrack(userId, trackId);
      if (!track) return NOT_FOUND();
      if (typeof contentType !== "string" || !TAKE_CONTENT_TYPES.includes(contentType)) {
        return refuse(415, "unsupported-type", `contentType must be one of: ${TAKE_CONTENT_TYPES.join(", ")}.`);
      }
      if (typeof sizeBytes !== "number" || !Number.isFinite(sizeBytes) || sizeBytes <= 0) return refuse(400, "invalid-size", "sizeBytes must be a positive number.");
      if (sizeBytes > MAX_TAKE_BYTES) return refuse(413, "too-large", `A take can be at most ${MAX_TAKE_BYTES} bytes.`);
      const conflict = stale(expectedRevision, track.revision);
      if (conflict) return conflict;
      const takeId = deps.newId();
      const createdAt = deps.now();
      const take: Take = {
        takeId, trackId, userId, status: "uploading", contentType, sizeBytes, createdAt,
        expiresAt: new Date(Date.parse(createdAt) + UPLOAD_TTL_MS).toISOString(),
        key: `takes/${userId}/${trackId}/${takeId}`,
      };
      const upload = await storage.presignUpload(take.key, contentType);
      await store.putTake(take);
      return { ok: true, take, upload };
    },

    async finalize({ userId, trackId, takeId, expectedRevision }) {
      const track = await liveTrack(userId, trackId);
      if (!track) return NOT_FOUND();
      const take = await visibleTake(userId, trackId, takeId);
      if (!take || take.status === "discarded") return NOT_FOUND();
      const conflict = stale(expectedRevision, track.revision);
      if (conflict) return conflict;
      if (take.status === "ready") return { ok: true, take };

      const head = await storage.head(take.key);
      if (!head) return refuse(409, "upload-incomplete", "The upload has not arrived yet.");
      const fail = async (refusal: Refusal): Promise<Refusal> => {
        await store.putTake({ ...take, status: "failed" });
        return refusal;
      };
      if (head.sizeBytes <= 0) return fail(refuse(422, "invalid-media", "The uploaded file is empty."));
      if (head.sizeBytes > MAX_TAKE_BYTES) return fail(refuse(413, "too-large", `A take can be at most ${MAX_TAKE_BYTES} bytes.`));
      const bytes = await storage.read(take.key);
      if (!bytes) return refuse(409, "upload-incomplete", "The upload has not arrived yet.");
      if (bytes.byteLength > MAX_TAKE_BYTES) return fail(refuse(413, "too-large", `A take can be at most ${MAX_TAKE_BYTES} bytes.`));
      let durationSeconds: number;
      try {
        durationSeconds = (await deps.decode(bytes, take.contentType)).durationSeconds;
      } catch {
        return fail(refuse(422, "invalid-media", "The uploaded file could not be decoded as audio."));
      }
      if (typeof durationSeconds !== "number" || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
        return fail(refuse(422, "invalid-media", "The uploaded audio has no duration."));
      }
      const ready: Take = { ...take, status: "ready", sizeBytes: head.sizeBytes, durationSeconds };
      await store.putTake(ready);
      return { ok: true, take: ready };
    },

    async list({ userId, trackId }) {
      if (!(await liveTrack(userId, trackId))) return NOT_FOUND();
      const takes = (await store.listTakes(userId, trackId))
        .filter((t) => t.userId === userId && t.trackId === trackId && (t.status === "uploading" || t.status === "ready"))
        .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
      return { ok: true, takes };
    },

    async playback({ userId, trackId, takeId }) {
      if (!(await liveTrack(userId, trackId))) return NOT_FOUND();
      const take = await visibleTake(userId, trackId, takeId);
      if (!take || take.status === "discarded") return NOT_FOUND();
      if (take.status !== "ready") return refuse(409, "not-ready", "The take is not ready to play.");
      const url = await storage.presignDownload(take.key, `take-${take.takeId}`, take.contentType);
      return { ok: true, take, url };
    },

    async discard({ userId, trackId, takeId }) {
      if (!(await liveTrack(userId, trackId))) return NOT_FOUND();
      const take = await visibleTake(userId, trackId, takeId);
      if (!take) return NOT_FOUND();
      if (take.status === "discarded") return { ok: true, take };
      if ((await store.referencedTakeIds(userId, trackId)).includes(takeId)) {
        return refuse(409, "referenced", "The take is in use and cannot be discarded.");
      }
      await storage.delete(take.key);
      const discarded: Take = { ...take, status: "discarded" };
      await store.putTake(discarded);
      return { ok: true, take: discarded };
    },

    async cleanupAbandoned({ userId, trackId, now }) {
      const cutoff = Date.parse(now ?? deps.now());
      const referenced = new Set(await store.referencedTakeIds(userId, trackId));
      const deletedTakeIds: string[] = [];
      for (const take of await store.listTakes(userId, trackId)) {
        if (take.userId !== userId || take.trackId !== trackId) continue;
        if (take.status !== "uploading" && take.status !== "failed") continue;
        if (referenced.has(take.takeId) || Date.parse(take.expiresAt) > cutoff) continue;
        await storage.delete(take.key);
        await store.deleteTake(userId, trackId, take.takeId);
        deletedTakeIds.push(take.takeId);
      }
      return { ok: true, deletedTakeIds };
    },

    async handleTrackDeleted({ userId, trackId }) {
      const deletedTakeIds: string[] = [];
      for (const take of await store.listTakes(userId, trackId)) {
        if (take.userId !== userId || take.trackId !== trackId) continue;
        await storage.delete(take.key);
        await store.deleteTake(userId, trackId, take.takeId);
        deletedTakeIds.push(take.takeId);
      }
      return { ok: true, deletedTakeIds };
    },
  };
}
