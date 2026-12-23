// Punch-and-roll takes (#25): track-scoped upload, finalize, list, playback and discard of short
// re-recorded passages. All store and storage access goes through TakeDeps so the logic can be
// tested without AWS. Every method resolves a result object; client errors are values, never throws.

/** The most a take's audio may be, declared or actual (100 MB). */
export const MAX_TAKE_BYTES = 100 * 1024 * 1024;

/** The media types a take may be uploaded as. */
export const TAKE_CONTENT_TYPES = ["audio/wav", "audio/mpeg", "audio/mp4", "audio/x-m4a", "audio/webm"];

export type TakeStatus = "uploading" | "ready" | "failed" | "discarded";

export interface Take {
  takeId: string;
  trackId: string;
  userId: string;
  status: TakeStatus;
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
  /** Decodes the audio and returns its length; throws when the bytes are not decodable media. */
  decode(bytes: Uint8Array, contentType: string): Promise<{ durationSeconds: number }>;
  now(): string;
  newId(): string;
}

export type TakeFailure = { ok: false; status: number; code: string; message: string };
export type TakeResult<T> = ({ ok: true } & T) | TakeFailure;

/** How long an upload may take before its take counts as abandoned (well over the 1 hour minimum). */
const UPLOAD_WINDOW_MS = 24 * 60 * 60 * 1000;

const failure = (status: number, code: string, message: string): TakeFailure => ({ ok: false, status, code, message });

/** Ownership is indistinguishable from absence: one answer for another user's, a deleted and a missing track/take. */
const notFound = (): TakeFailure => failure(404, "not-found", "Not found.");

/** The storage key of a take's object: scoped under the user, the track and the take. */
export const takeKey = (userId: string, trackId: string, takeId: string) => `takes/${userId}/${trackId}/${takeId}`;

export interface TakeService {
  beginUpload(input: { userId: string; trackId: string; contentType: string; sizeBytes: number; expectedRevision?: number }):
    Promise<TakeResult<{ take: Take; upload: { url: string; fields: Record<string, string> } }>>;
  finalize(input: { userId: string; trackId: string; takeId: string; expectedRevision?: number }):
    Promise<TakeResult<{ take: Take }>>;
  list(input: { userId: string; trackId: string }): Promise<TakeResult<{ takes: Take[] }>>;
  playback(input: { userId: string; trackId: string; takeId: string }): Promise<TakeResult<{ take: Take; url: string }>>;
  discard(input: { userId: string; trackId: string; takeId: string }): Promise<TakeResult<{ take: Take }>>;
  cleanupAbandoned(input: { userId: string; trackId: string; now?: string }): Promise<TakeResult<{ deletedTakeIds: string[] }>>;
  handleTrackDeleted(input: { userId: string; trackId: string }): Promise<TakeResult<{ deletedTakeIds: string[] }>>;
}

export function createTakeService(deps: TakeDeps): TakeService {
  /**
   * The track when it is the user's own and not deleted. Decided before any other validation, so a
   * non-owner learns nothing from validation errors either.
   */
  const ownedTrack = async (userId: string, trackId: string) => {
    const track = await deps.store.getTrack(userId, trackId);
    return track && track.userId === userId && !track.deleted ? track : undefined;
  };

  /** The take when it is the user's own on this track and not discarded (a discarded take reads as absent). */
  const ownedTake = async (userId: string, trackId: string, takeId: string) => {
    const take = await deps.store.getTake(userId, trackId, takeId);
    return take && take.userId === userId && take.trackId === trackId && take.status !== "discarded" ? take : undefined;
  };

  const staleRevision = (expected: unknown, actual: number): TakeFailure | undefined =>
    expected !== undefined && expected !== actual
      ? failure(409, "stale-revision", "The track changed since this request was started. Reload and try again.")
      : undefined;

  return {
    async beginUpload({ userId, trackId, contentType, sizeBytes, expectedRevision }) {
      const track = await ownedTrack(userId, trackId);
      if (!track) return notFound();
      const stale = staleRevision(expectedRevision, track.revision);
      if (stale) return stale;
      if (typeof contentType !== "string" || !TAKE_CONTENT_TYPES.includes(contentType)) {
        return failure(415, "unsupported-type", `contentType must be one of: ${TAKE_CONTENT_TYPES.join(", ")}.`);
      }
      if (typeof sizeBytes !== "number" || Number.isNaN(sizeBytes) || sizeBytes <= 0) {
        return failure(400, "invalid-size", "sizeBytes must be a positive number of bytes.");
      }
      if (sizeBytes > MAX_TAKE_BYTES) {
        return failure(413, "too-large", `A take can be at most ${MAX_TAKE_BYTES} bytes.`);
      }
      const takeId = deps.newId();
      const createdAt = deps.now();
      const take: Take = {
        takeId, trackId, userId, status: "uploading", contentType, sizeBytes, createdAt,
        expiresAt: new Date(Date.parse(createdAt) + UPLOAD_WINDOW_MS).toISOString(),
        key: takeKey(userId, trackId, takeId),
      };
      await deps.store.putTake(take);
      // Passed through unchanged, as presignUpload returned it.
      return { ok: true, take, upload: await deps.storage.presignUpload(take.key, contentType) };
    },

    async finalize({ userId, trackId, takeId, expectedRevision }) {
      const track = await ownedTrack(userId, trackId);
      if (!track) return notFound();
      const take = await ownedTake(userId, trackId, takeId);
      if (!take) return notFound();
      // A duplicate finalize of a ready take is idempotent: the same take, no field changes, no re-decode.
      if (take.status === "ready") return { ok: true, take };
      const stale = staleRevision(expectedRevision, track.revision);
      if (stale) return stale;
      const object = await deps.storage.head(take.key);
      if (!object) {
        // The upload has not landed yet; the take stays as it is and the call can be retried.
        return failure(409, "upload-incomplete", "The upload has not finished; try again once it has.");
      }
      if (Number.isNaN(object.sizeBytes) || object.sizeBytes <= 0) {
        return failure(400, "invalid-size", "The uploaded object is empty.");
      }
      if (object.sizeBytes > MAX_TAKE_BYTES) {
        return failure(413, "too-large", `A take can be at most ${MAX_TAKE_BYTES} bytes.`);
      }
      const bytes = await deps.storage.read(take.key);
      if (!bytes) return failure(409, "upload-incomplete", "The upload has not finished; try again once it has.");
      let durationSeconds = 0;
      try {
        durationSeconds = (await deps.decode(bytes, take.contentType)).durationSeconds;
      } catch {
        // Undecodable media falls through to the invalid-media refusal below.
      }
      if (!(durationSeconds > 0)) {
        // Failed is not terminal: a later finalize re-attempts and can succeed once the object is fixed.
        await deps.store.putTake({ ...take, status: "failed" });
        return failure(422, "invalid-media", "The uploaded audio could not be decoded.");
      }
      const ready: Take = { ...take, status: "ready", durationSeconds };
      await deps.store.putTake(ready);
      return { ok: true, take: ready };
    },

    async list({ userId, trackId }) {
      const track = await ownedTrack(userId, trackId);
      if (!track) return notFound();
      const takes = (await deps.store.listTakes(userId, trackId))
        .filter((take) => take.userId === userId && take.trackId === trackId
          && (take.status === "uploading" || take.status === "ready"))
        // Oldest first; the sort is stable, so takes created in the same instant keep their store order.
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      return { ok: true, takes };
    },

    async playback({ userId, trackId, takeId }) {
      const track = await ownedTrack(userId, trackId);
      if (!track) return notFound();
      const take = await ownedTake(userId, trackId, takeId);
      if (!take) return notFound();
      if (take.status !== "ready") return failure(409, "not-ready", "The take is not ready to play yet.");
      // Passed through unchanged, as presignDownload returned it.
      const url = await deps.storage.presignDownload(take.key, `${takeId}${extensionOf(take.contentType)}`, take.contentType);
      return { ok: true, take, url };
    },

    async discard({ userId, trackId, takeId }) {
      const track = await ownedTrack(userId, trackId);
      if (!track) return notFound();
      const take = await deps.store.getTake(userId, trackId, takeId);
      if (!take || take.userId !== userId || take.trackId !== trackId) return notFound();
      // Discarding an already-discarded take is idempotent.
      if (take.status === "discarded") return { ok: true, take };
      if ((await deps.store.referencedTakeIds(userId, trackId)).includes(takeId)) {
        return failure(409, "referenced", "The take is used by an edit and cannot be discarded.");
      }
      await deps.storage.delete(take.key);
      const discarded: Take = { ...take, status: "discarded" };
      await deps.store.putTake(discarded);
      return { ok: true, take: discarded };
    },

    async cleanupAbandoned({ userId, trackId, now }) {
      const at = Date.parse(now ?? deps.now());
      const referenced = new Set(await deps.store.referencedTakeIds(userId, trackId));
      const deletedTakeIds: string[] = [];
      for (const take of await deps.store.listTakes(userId, trackId)) {
        if (take.userId !== userId || take.trackId !== trackId) continue;
        if (take.status !== "uploading" && take.status !== "failed") continue; // never ready or discarded
        if (referenced.has(take.takeId)) continue;
        // Expires at or before `now`; an unreadable date is never cleaned.
        if (!(Date.parse(take.expiresAt) <= at)) continue;
        await deps.storage.delete(take.key);
        await deps.store.deleteTake(userId, trackId, take.takeId);
        deletedTakeIds.push(take.takeId);
      }
      return { ok: true, deletedTakeIds };
    },

    async handleTrackDeleted({ userId, trackId }) {
      // Every take of the track goes, referenced or not; this runs after the track itself is gone.
      const deletedTakeIds: string[] = [];
      for (const take of await deps.store.listTakes(userId, trackId)) {
        if (take.userId !== userId || take.trackId !== trackId) continue;
        await deps.storage.delete(take.key);
        await deps.store.deleteTake(userId, trackId, take.takeId);
        deletedTakeIds.push(take.takeId);
      }
      return { ok: true, deletedTakeIds };
    },
  };
}

/** A file extension for the take's content type, for the download's file name. */
function extensionOf(contentType: string): string {
  switch (contentType) {
    case "audio/wav": return ".wav";
    case "audio/mpeg": return ".mp3";
    case "audio/mp4":
    case "audio/x-m4a": return ".m4a";
    case "audio/webm": return ".webm";
    default: return "";
  }
}
