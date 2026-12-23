// Punch-and-roll takes: short re-recordings of a passage of a track, uploaded straight to the media
// bucket under that track. All store and storage access goes through TakeDeps so the logic runs
// without AWS. Every method answers {ok:true,...} or {ok:false,status,code,message} and never
// throws for a client error. Ownership is decided before any other validation and answered the
// same as absence, so a non-owner learns nothing about another user's track or take.

/** The largest take accepted, by declared or actual size (100 MB). */
export const MAX_TAKE_BYTES = 100 * 1024 * 1024;

/** The media types a take may be uploaded as. */
export const TAKE_CONTENT_TYPES = ["audio/wav", "audio/mpeg", "audio/mp4", "audio/x-m4a", "audio/webm"];

/** How long an unfinished take is kept before cleanupAbandoned removes it. */
const TAKE_TTL_MS = 60 * 60 * 1000;

/** The download name's extension for each accepted type. */
const EXTENSIONS: Record<string, string> = {
  "audio/wav": ".wav",
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
  "audio/x-m4a": ".m4a",
  "audio/webm": ".webm",
};

/** One uploaded re-recording of a passage of its track. */
export interface Take {
  takeId: string;
  trackId: string;
  userId: string;
  status: "uploading" | "ready" | "failed" | "discarded";
  contentType: string;
  /** The size declared when the upload began. */
  sizeBytes?: number;
  /** The decoded length in seconds, set when the take becomes ready. */
  durationSeconds?: number;
  /** When the upload began (ISO, from now()). */
  createdAt: string;
  /** When an unfinished take becomes old enough for cleanupAbandoned to remove (ISO). */
  expiresAt: string;
  /** The media bucket object key, scoped under the user, track and take. */
  key: string;
}

export interface TakeDeps {
  store: {
    /** The track as the take store sees it; `deleted` marks a track whose takes are being removed. */
    getTrack(userId: string, trackId: string): Promise<{ trackId: string; userId: string; revision: number; deleted?: boolean } | undefined>;
    getTake(userId: string, trackId: string, takeId: string): Promise<Take | undefined>;
    listTakes(userId: string, trackId: string): Promise<Take[]>;
    putTake(take: Take): Promise<void>;
    deleteTake(userId: string, trackId: string, takeId: string): Promise<void>;
    /** The takes the track's edits refer to; those must not be discarded or cleaned up. */
    referencedTakeIds(userId: string, trackId: string): Promise<string[]>;
  };
  storage: {
    presignUpload(key: string, contentType: string): Promise<{ url: string; fields: Record<string, string> }>;
    presignDownload(key: string, filename: string, contentType: string): Promise<string>;
    /** The object's size and type, or undefined when it is not there yet. */
    head(key: string): Promise<{ sizeBytes: number; contentType?: string } | undefined>;
    read(key: string): Promise<Uint8Array | undefined>;
    delete(key: string): Promise<void>;
  };
  /** Decodes uploaded media; throws when the bytes are not playable as the content type. */
  decode(bytes: Uint8Array, contentType: string): Promise<{ durationSeconds: number }>;
  now(): string;
  newId(): string;
}

/** A refusal: the HTTP status to answer, a stable machine code, and a message that names no ids. */
export interface TakeFailure {
  ok: false;
  status: number;
  code: string;
  message: string;
}

/** The track-scoped take operations; every method resolves a result and never throws for a client error. */
export interface TakeService {
  beginUpload(input: { userId: string; trackId: string; contentType: string; sizeBytes: number; expectedRevision?: number }):
    Promise<{ ok: true; take: Take; upload: { url: string; fields: Record<string, string> } } | TakeFailure>;
  finalize(input: { userId: string; trackId: string; takeId: string; expectedRevision?: number }):
    Promise<{ ok: true; take: Take } | TakeFailure>;
  list(input: { userId: string; trackId: string }): Promise<{ ok: true; takes: Take[] } | TakeFailure>;
  playback(input: { userId: string; trackId: string; takeId: string }):
    Promise<{ ok: true; take: Take; url: string } | TakeFailure>;
  discard(input: { userId: string; trackId: string; takeId: string }): Promise<{ ok: true; take: Take } | TakeFailure>;
  cleanupAbandoned(input: { userId: string; trackId: string; now?: string }):
    Promise<{ ok: true; deletedTakeIds: string[] } | TakeFailure>;
  handleTrackDeleted(input: { userId: string; trackId: string }):
    Promise<{ ok: true; deletedTakeIds: string[] } | TakeFailure>;
}

const fail = (status: number, code: string, message: string): TakeFailure => ({ ok: false, status, code, message });

const notFound = (what: "Track" | "Take"): TakeFailure => fail(404, "not-found", `${what} not found.`);

/** Narrows a lookup answer to its refusal half; takes and tracks carry no `ok` field. */
const refused = (value: unknown): value is TakeFailure =>
  typeof value === "object" && value !== null && (value as { ok?: unknown }).ok === false;

interface TrackRef { trackId: string; userId: string; revision: number; deleted?: boolean }

export function createTakeService(deps: TakeDeps): TakeService {
  /** The track, when it exists, is not deleted and belongs to the caller; otherwise the same 404 as a missing one. */
  const ownedTrack = async (userId: string, trackId: string): Promise<TrackRef | TakeFailure> => {
    const track = await deps.store.getTrack(userId, trackId);
    if (!track || track.deleted || track.userId !== userId || track.trackId !== trackId) return notFound("Track");
    return track;
  };

  /** The take, when it belongs to the caller and the track; otherwise the same 404 as a missing one. */
  const ownedTake = async (userId: string, trackId: string, takeId: string): Promise<Take | TakeFailure> => {
    const take = await deps.store.getTake(userId, trackId, takeId);
    if (!take || take.userId !== userId || take.trackId !== trackId || take.takeId !== takeId) return notFound("Take");
    return take;
  };

  const staleRevision = (expected: number | undefined, track: TrackRef): TakeFailure | undefined =>
    expected !== undefined && expected !== track.revision
      ? fail(409, "stale-revision", "The track has changed since this request started; load it again and retry.")
      : undefined;

  /** The size refusal for a declared or actual size, or undefined when the size is acceptable. */
  const sizeFailure = (size: unknown, invalidMessage: string): TakeFailure | undefined => {
    if (typeof size !== "number" || !Number.isFinite(size) || size <= 0) return fail(400, "invalid-size", invalidMessage);
    if (size > MAX_TAKE_BYTES) return fail(413, "too-large", `A take can be at most ${MAX_TAKE_BYTES} bytes (100 MB).`);
    return undefined;
  };

  return {
    async beginUpload({ userId, trackId, contentType, sizeBytes, expectedRevision }) {
      const track = await ownedTrack(userId, trackId);
      if (refused(track)) return track;
      const stale = staleRevision(expectedRevision, track);
      if (stale) return stale;
      if (typeof contentType !== "string" || !TAKE_CONTENT_TYPES.includes(contentType)) {
        return fail(415, "unsupported-type", `contentType must be one of: ${TAKE_CONTENT_TYPES.join(", ")}.`);
      }
      const badSize = sizeFailure(sizeBytes, "sizeBytes must be a positive number of bytes.");
      if (badSize) return badSize;
      const takeId = deps.newId();
      const createdAt = deps.now();
      const take: Take = {
        takeId, trackId, userId, status: "uploading", contentType, sizeBytes, createdAt,
        expiresAt: new Date(Date.parse(createdAt) + TAKE_TTL_MS).toISOString(),
        key: `takes/${userId}/${trackId}/${takeId}`,
      };
      const upload = await deps.storage.presignUpload(take.key, contentType);
      await deps.store.putTake(take);
      return { ok: true, take, upload };
    },

    async finalize({ userId, trackId, takeId, expectedRevision }) {
      const track = await ownedTrack(userId, trackId);
      if (refused(track)) return track;
      const found = await ownedTake(userId, trackId, takeId);
      if (refused(found)) return found;
      const take = found;
      // A discarded take answers the same as a missing one.
      if (take.status === "discarded") return notFound("Take");
      const stale = staleRevision(expectedRevision, track);
      if (stale) return stale;
      // A repeat finalize of a ready take changes nothing and decodes nothing.
      if (take.status === "ready") return { ok: true, take };
      const head = await deps.storage.head(take.key);
      if (!head) return fail(409, "upload-incomplete", "The upload has not finished; retry once the file is in place.");
      const badSize = sizeFailure(head.sizeBytes, "The uploaded object has no positive size.");
      if (badSize) return badSize;
      const bytes = await deps.storage.read(take.key);
      if (!bytes) return fail(409, "upload-incomplete", "The upload has not finished; retry once the file is in place.");
      let durationSeconds: number;
      try {
        durationSeconds = (await deps.decode(bytes, take.contentType)).durationSeconds;
      } catch {
        // Failed is not terminal: a later finalize retries and can succeed once the object is fixed.
        await deps.store.putTake({ ...take, status: "failed" });
        return fail(422, "invalid-media", "The uploaded audio could not be decoded.");
      }
      if (typeof durationSeconds !== "number" || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
        await deps.store.putTake({ ...take, status: "failed" });
        return fail(422, "invalid-media", "The uploaded audio has no playable duration.");
      }
      const ready: Take = { ...take, status: "ready", durationSeconds };
      await deps.store.putTake(ready);
      return { ok: true, take: ready };
    },

    async list({ userId, trackId }) {
      const track = await ownedTrack(userId, trackId);
      if (refused(track)) return track;
      const time = (iso: string) => {
        const ms = Date.parse(iso);
        return Number.isFinite(ms) ? ms : 0;
      };
      const takes = (await deps.store.listTakes(userId, trackId))
        .filter((take) => take.userId === userId && take.trackId === trackId
          && (take.status === "uploading" || take.status === "ready"))
        .sort((a, b) => time(a.createdAt) - time(b.createdAt) || a.takeId.localeCompare(b.takeId));
      return { ok: true, takes };
    },

    async playback({ userId, trackId, takeId }) {
      const track = await ownedTrack(userId, trackId);
      if (refused(track)) return track;
      const found = await ownedTake(userId, trackId, takeId);
      if (refused(found)) return found;
      const take = found;
      if (take.status === "discarded") return notFound("Take");
      if (take.status !== "ready") return fail(409, "not-ready", "The take is not ready for playback yet.");
      const url = await deps.storage.presignDownload(take.key, `${take.takeId}${EXTENSIONS[take.contentType] ?? ""}`, take.contentType);
      return { ok: true, take, url };
    },

    async discard({ userId, trackId, takeId }) {
      const track = await ownedTrack(userId, trackId);
      if (refused(track)) return track;
      const found = await ownedTake(userId, trackId, takeId);
      if (refused(found)) return found;
      const take = found;
      // Repeating a discard answers the same take and deletes nothing again.
      if (take.status === "discarded") return { ok: true, take };
      const referenced = await deps.store.referencedTakeIds(userId, trackId);
      if (referenced.includes(takeId)) {
        return fail(409, "referenced", "This take is referenced by the track's edits and cannot be discarded.");
      }
      const discarded: Take = { ...take, status: "discarded" };
      // Marked first: an object left behind by a failed delete is removed with the track, not played.
      await deps.store.putTake(discarded);
      await deps.storage.delete(take.key);
      return { ok: true, take: discarded };
    },

    async cleanupAbandoned({ userId, trackId, now }) {
      const track = await ownedTrack(userId, trackId);
      if (refused(track)) return track;
      const atMs = Date.parse(now ?? deps.now());
      const referenced = new Set(await deps.store.referencedTakeIds(userId, trackId));
      const deletedTakeIds: string[] = [];
      for (const take of await deps.store.listTakes(userId, trackId)) {
        if (take.userId !== userId || take.trackId !== trackId) continue;
        if (take.status !== "uploading" && take.status !== "failed") continue;
        if (referenced.has(take.takeId)) continue;
        // "At or before now"; an unparseable date is never old enough.
        if (!(Date.parse(take.expiresAt) <= atMs)) continue;
        await deps.storage.delete(take.key);
        await deps.store.deleteTake(userId, trackId, take.takeId);
        deletedTakeIds.push(take.takeId);
      }
      return { ok: true, deletedTakeIds };
    },

    async handleTrackDeleted({ userId, trackId }) {
      // Runs after the track is gone, so it does not look the track up: every take goes, referenced or not.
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
