// Takes: short re-recordings of one passage of a track, for punch and roll. The file is uploaded straight to storage
// and then finalized, which is where it is checked: only a file that has arrived, is small enough and decodes as
// audio becomes ready. All AWS access goes through TakeDeps so the logic can be tested without AWS, as in app.ts.
//
//   uploading -> ready              finalizing again returns the ready take as it is
//   uploading -> failed -> ready    the file was not usable; finalizing again checks what is there by then
//   any of them -> discarded        unless the track's edits use the take. The audio goes, the record stays
//
// A take that never became ready is abandoned once its `expiresAt` has passed, and the next cleanup deletes it.
//
// Whether the caller may know about the track and the take at all is decided first. A missing one, a deleted one and
// someone else's get the same answer, before anything else about the request is looked at.

/** A take is one passage, not a whole recording: this is about 18 minutes of the recorder's 48 kHz mono WAV. */
export const MAX_TAKE_BYTES = 100 * 1024 * 1024;

/** The accepted types, and the extension each is stored with. */
const EXTENSIONS: Record<string, string> = {
  "audio/wav": "wav", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/x-m4a": "m4a", "audio/webm": "webm",
};
export const TAKE_CONTENT_TYPES = Object.keys(EXTENSIONS);

/** How long a take has to become ready. Far longer than an upload link lives, so no file lands after its take was cleaned up. */
const UPLOAD_WINDOW_MS = 24 * 60 * 60 * 1000;

export type TakeStatus = "uploading" | "ready" | "failed" | "discarded";

export interface Take {
  takeId: string;
  trackId: string;
  userId: string;
  status: TakeStatus;
  contentType: string;
  /** What the client declared; the stored file's real size once the take is ready. */
  sizeBytes?: number;
  /** Length of the decoded audio in seconds, once the take is ready. */
  durationSeconds?: number;
  createdAt: string;
  /** A take that is not ready by then is abandoned. Without meaning for one that is. */
  expiresAt: string;
  key: string;
}

/** Where a browser sends the file: a form POST with these fields, as for a recording. */
export interface TakeUpload { url: string; fields: Record<string, string> }

export interface TakeDeps {
  store: {
    /** `revision` is the version of the track, which clients send back as `expectedRevision`. */
    getTrack(userId: string, trackId: string): Promise<{ trackId: string; userId: string; revision: number; deleted?: boolean } | undefined>;
    getTake(userId: string, trackId: string, takeId: string): Promise<Take | undefined>;
    /** Every take of the track, whatever its status, in any order. */
    listTakes(userId: string, trackId: string): Promise<Take[]>;
    putTake(take: Take): Promise<void>;
    deleteTake(userId: string, trackId: string, takeId: string): Promise<void>;
    /** The takes the track's saved edits use. Their audio is needed for as long as the track exists. */
    referencedTakeIds(userId: string, trackId: string): Promise<string[]>;
  };
  storage: {
    presignUpload(key: string, contentType: string): Promise<TakeUpload>;
    presignDownload(key: string, filename: string, contentType: string): Promise<string>;
    head(key: string): Promise<{ sizeBytes: number; contentType?: string } | undefined>;
    read(key: string): Promise<Uint8Array | undefined>;
    /** Deleting an object that is not there succeeds, as it does in S3. */
    delete(key: string): Promise<void>;
  };
  /**
   * Decodes the file and says how long it plays. Throws when it is not audio of that type. The length has to come from
   * the audio, not the header: a browser's WebM recordings usually do not state one.
   */
  decode(bytes: Uint8Array, contentType: string): Promise<{ durationSeconds: number }>;
  now(): string;
  newId(): string;
}

/** Why a request was refused. `status` is the HTTP status to answer with; `message` is safe to show whoever asked. */
export interface TakeRefusal { ok: false; status: number; code: string; message: string }
export type TakeResult<T> = ({ ok: true } & T) | TakeRefusal;

interface TrackRef { userId: string; trackId: string }
interface TakeRef extends TrackRef { takeId: string }

/**
 * What can be done with takes. A request that cannot be met resolves to a TakeRefusal; only a failure of the store or
 * the storage throws. `contentType`, `sizeBytes` and `expectedRevision` may come from a request body unchecked: they
 * are checked here, once it is known that the caller may hear about them.
 */
export interface TakeService {
  /** Starts a take and says where to upload its file. */
  beginUpload(input: TrackRef & { contentType: string; sizeBytes: number; expectedRevision?: number }): Promise<TakeResult<{ take: Take; upload: TakeUpload }>>;
  /** Checks the uploaded file and makes the take ready. Safe to repeat. */
  finalize(input: TakeRef & { expectedRevision?: number }): Promise<TakeResult<{ take: Take }>>;
  /** The takes that are ready or still uploading, oldest first. */
  list(input: TrackRef): Promise<TakeResult<{ takes: Take[] }>>;
  /** A link to the audio of a ready take. */
  playback(input: TakeRef): Promise<TakeResult<{ take: Take; url: string }>>;
  /** Deletes the audio of a take the track's edits do not use. Safe to repeat. */
  discard(input: TakeRef): Promise<TakeResult<{ take: Take }>>;
  /** Deletes the takes that were abandoned by `now`. For a scheduled job, not for clients. */
  cleanupAbandoned(input: TrackRef & { now?: string }): Promise<TakeResult<{ deletedTakeIds: string[] }>>;
  /** Deletes every take of a track that has been or is being deleted, used by its edits or not. Run it again if it throws. */
  handleTrackDeleted(input: TrackRef): Promise<TakeResult<{ deletedTakeIds: string[] }>>;
}

const refuse = (status: number, code: string, message: string): TakeRefusal => ({ ok: false, status, code, message });

/** The one answer for a track or take that is missing, deleted or someone else's, so that none can be told from another. */
const notFound = () => refuse(404, "not-found", "Track or take not found.");
const uploadIncomplete = () => refuse(409, "upload-incomplete", "The upload has not finished.");

/** Why a change meant for the track at `expected` cannot be made, if it cannot. */
function checkRevision(track: { revision: number }, expected: number | undefined): TakeRefusal | undefined {
  if (expected === undefined || expected === track.revision) return undefined;
  if (!Number.isInteger(expected)) return refuse(400, "invalid-revision", "expectedRevision must be a whole number.");
  return refuse(409, "stale-revision", "The track has changed since you loaded it. Reload it and try again.");
}

/** Why a file of this size is not accepted, if it is not. Asked of the size the client declares and again of the real one. */
function checkSize(sizeBytes: number): TakeRefusal | undefined {
  if (!Number.isInteger(sizeBytes) || sizeBytes <= 0) return refuse(400, "invalid-size", "The size of a take must be a whole number of bytes above 0.");
  if (sizeBytes > MAX_TAKE_BYTES) return refuse(413, "too-large", `A take can be at most ${MAX_TAKE_BYTES / 1024 ** 2} MB.`);
  return undefined;
}

export function createTakeService(deps: TakeDeps): TakeService {
  /** The caller's track, or undefined when there is none they may know about. */
  async function ownTrack({ userId, trackId }: TrackRef) {
    const track = await deps.store.getTrack(userId, trackId);
    return track && track.userId === userId && !track.deleted ? track : undefined;
  }

  const isOwn = (take: Take, { userId, trackId }: TrackRef) => take.userId === userId && take.trackId === trackId;

  /** The caller's take and its track, in the same way. A discarded take is found too. */
  async function ownTake(ref: TakeRef) {
    const track = await ownTrack(ref);
    const take = track && (await deps.store.getTake(ref.userId, ref.trackId, ref.takeId));
    return track && take && isOwn(take, ref) ? { track, take } : undefined;
  }

  const ownTakes = async (ref: TrackRef) => (await deps.store.listTakes(ref.userId, ref.trackId)).filter((take) => isOwn(take, ref));

  /** What the uploaded file really is, or why it cannot be a take. */
  async function inspect(take: Take): Promise<TakeResult<{ sizeBytes: number; durationSeconds: number }>> {
    const object = await deps.storage.head(take.key);
    if (!object) return uploadIncomplete();
    const { sizeBytes } = object;
    const wrongSize = checkSize(sizeBytes); // before the file is read into memory
    if (wrongSize) return wrongSize;
    const bytes = await deps.storage.read(take.key);
    if (!bytes) return uploadIncomplete();
    try {
      const { durationSeconds } = await deps.decode(bytes, take.contentType);
      if (Number.isFinite(durationSeconds) && durationSeconds > 0) return { ok: true, sizeBytes, durationSeconds };
    } catch (cause) {
      console.warn("A take could not be decoded", cause); // most likely the file, but a broken decoder looks the same
    }
    return refuse(422, "invalid-media", "The uploaded file could not be read as audio. Record or upload the take again.");
  }

  /** Deletes a take for good. Its record goes last: it is all that says where the audio is, for another attempt. */
  async function remove(take: Take): Promise<void> {
    await deps.storage.delete(take.key);
    await deps.store.deleteTake(take.userId, take.trackId, take.takeId);
  }

  return {
    async beginUpload({ userId, trackId, contentType, sizeBytes, expectedRevision }) {
      const track = await ownTrack({ userId, trackId });
      if (!track) return notFound();
      const stale = checkRevision(track, expectedRevision);
      if (stale) return stale;
      if (!TAKE_CONTENT_TYPES.includes(contentType)) return refuse(415, "unsupported-type", `contentType must be one of: ${TAKE_CONTENT_TYPES.join(", ")}.`);
      const wrongSize = checkSize(sizeBytes);
      if (wrongSize) return wrongSize;

      const takeId = deps.newId();
      const createdAt = deps.now();
      const take: Take = {
        takeId, trackId, userId, status: "uploading", contentType, sizeBytes, createdAt,
        expiresAt: new Date(Date.parse(createdAt) + UPLOAD_WINDOW_MS).toISOString(),
        key: `takes/${userId}/${trackId}/${takeId}.${EXTENSIONS[contentType]}`,
      };
      const upload = await deps.storage.presignUpload(take.key, contentType); // first, so that failing leaves no take behind
      await deps.store.putTake(take);
      return { ok: true, take, upload };
    },

    async finalize({ expectedRevision, ...ref }) {
      /** The take as it is now, or why it cannot be finalized. For a ready one nothing changes, so no revision is stale. */
      const current = async (): Promise<TakeResult<{ take: Take }>> => {
        const found = await ownTake(ref);
        if (!found || found.take.status === "discarded") return notFound();
        const stale = found.take.status === "ready" ? undefined : checkRevision(found.track, expectedRevision);
        return stale ?? { ok: true, take: found.take };
      };
      const before = await current();
      if (!before.ok || before.take.status === "ready") return before;

      const file = await inspect(before.take);
      if (!file.ok && file.code === "upload-incomplete") return file; // the take is left as it is, to be asked again

      // Decoding takes a while. A take that was discarded, deleted or made ready meanwhile must stay that way.
      const after = await current();
      if (!after.ok || after.take.status === "ready") return after;
      const take: Take = file.ok
        ? { ...after.take, status: "ready", sizeBytes: file.sizeBytes, durationSeconds: file.durationSeconds }
        : { ...after.take, status: "failed" };
      await deps.store.putTake(take);
      return file.ok ? { ok: true, take } : file;
    },

    async list(ref) {
      if (!(await ownTrack(ref))) return notFound();
      const takes = (await ownTakes(ref)).filter((take) => take.status === "uploading" || take.status === "ready");
      return { ok: true, takes: takes.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)) };
    },

    async playback(ref) {
      const take = (await ownTake(ref))?.take;
      if (!take || take.status === "discarded") return notFound();
      if (take.status !== "ready") return refuse(409, "not-ready", "The take is not ready to play.");
      const filename = `take-${take.key.split("/").pop()}`;
      return { ok: true, take, url: await deps.storage.presignDownload(take.key, filename, take.contentType) };
    },

    async discard(ref) {
      const take = (await ownTake(ref))?.take;
      if (!take) return notFound();
      if (take.status === "discarded") {
        // Its audio may still be there: the delete failed the first time, or an upload that was under way landed later.
        if (await deps.storage.head(take.key)) await deps.storage.delete(take.key);
        return { ok: true, take };
      }
      if ((await deps.store.referencedTakeIds(ref.userId, ref.trackId)).includes(take.takeId)) {
        return refuse(409, "referenced", "The track's edits use this take. Remove it from them first.");
      }
      // The record first, so that a take losing its audio is no longer offered to play or to edit with.
      const discarded: Take = { ...take, status: "discarded" };
      await deps.store.putTake(discarded);
      await deps.storage.delete(take.key);
      return { ok: true, take: discarded };
    },

    async cleanupAbandoned({ now, ...ref }) {
      if (!(await ownTrack(ref))) return notFound();
      const cutoff = Date.parse(now ?? deps.now());
      const abandoned = (take: Take) => (take.status === "uploading" || take.status === "failed") && Date.parse(take.expiresAt) <= cutoff;
      const takes = (await ownTakes(ref)).filter(abandoned);
      const referenced = await deps.store.referencedTakeIds(ref.userId, ref.trackId);
      const deletedTakeIds: string[] = [];
      for (const { takeId } of takes.filter((take) => !referenced.includes(take.takeId))) {
        try {
          // Read again right before deleting: a take that was finalized after all, however late, is kept.
          const take = await deps.store.getTake(ref.userId, ref.trackId, takeId);
          if (!take || !abandoned(take)) continue;
          await remove(take);
          deletedTakeIds.push(takeId);
        } catch (cause) {
          console.error("Could not delete an abandoned take; the next cleanup tries again", cause); // the others still get their turn
        }
      }
      return { ok: true, deletedTakeIds };
    },

    async handleTrackDeleted(ref) {
      // The track may be gone already, so it is not asked for: only takes with this user and track on them are touched.
      const deletedTakeIds: string[] = [];
      for (const take of await ownTakes(ref)) {
        await remove(take);
        deletedTakeIds.push(take.takeId);
      }
      return { ok: true, deletedTakeIds };
    },
  };
}
