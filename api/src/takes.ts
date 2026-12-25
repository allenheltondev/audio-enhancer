// Takes: short recordings made to replace a passage of a track (punch and roll). The browser posts a take straight
// to storage with the form `beginUpload` gives it, then `finalize` decodes what arrived. Only a take that passed can
// be played or used by an edit. All AWS access and the decoder go through TakeDeps, as in app.ts.

/** About 18 minutes of what the in-app recorder makes (16-bit mono WAV at 48 kHz): far more than a passage needs. */
export const MAX_TAKE_BYTES = 100 * 1024 * 1024;

/** The types a take can have, each with the extension its file is given. */
const EXTENSIONS: Record<string, string> = {
  "audio/wav": "wav", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/x-m4a": "m4a", "audio/webm": "webm",
};
export const TAKE_CONTENT_TYPES = Object.keys(EXTENSIONS);

/** A take not ready this long after it was begun is abandoned. Upload forms must expire well before (see TakeDeps). */
const ABANDONED_AFTER_MS = 60 * 60 * 1000;

export interface Take {
  takeId: string;
  trackId: string;
  userId: string;
  /**
   * - uploading: waiting for its audio, or for `finalize` to look at it.
   * - ready: its audio has been decoded, so it can be played and used by an edit.
   * - failed: what was uploaded cannot be used. Not the end: uploading and finalizing again can still make it ready.
   * - discarded: thrown away by the user. Its audio is gone; the record stays as long as the track does.
   */
  status: "uploading" | "ready" | "failed" | "discarded";
  contentType: string;
  /** What the client declared, until the take is ready: then what was measured. */
  sizeBytes?: number;
  /** Known once the take is ready. */
  durationSeconds?: number;
  createdAt: string;
  /** When the take counts as abandoned if it is still not ready. */
  expiresAt: string;
  /** Where its audio is in storage. */
  key: string;
}

interface TakeTrack { trackId: string; userId: string; revision: number; deleted?: boolean }

export interface TakeDeps {
  store: {
    getTrack(userId: string, trackId: string): Promise<TakeTrack | undefined>;
    /** The take as last written: a read that may lag could show a discarded take as still there. */
    getTake(userId: string, trackId: string, takeId: string): Promise<Take | undefined>;
    /** Every take of the track, in any status. */
    listTakes(userId: string, trackId: string): Promise<Take[]>;
    putTake(take: Take): Promise<void>;
    deleteTake(userId: string, trackId: string, takeId: string): Promise<void>;
    /** The takes the track's edits use. */
    referencedTakeIds(userId: string, trackId: string): Promise<string[]>;
  };
  storage: {
    /** A form for a browser POST. It should accept at most MAX_TAKE_BYTES and expire well within the hour a take has. */
    presignUpload(key: string, contentType: string): Promise<{ url: string; fields: Record<string, string> }>;
    presignDownload(key: string, filename: string, contentType: string): Promise<string>;
    /** What is stored at the key, or undefined while nothing is. */
    head(key: string): Promise<{ sizeBytes: number; contentType?: string } | undefined>;
    read(key: string): Promise<Uint8Array | undefined>;
    /** Deleting what is not there is not an error. */
    delete(key: string): Promise<void>;
  };
  /** Throws when the bytes are not audio it can decode. */
  decode(bytes: Uint8Array, contentType: string): Promise<{ durationSeconds: number }>;
  now(): string;
  newId(): string;
}

/** Why a request was refused. `status` is the HTTP status the API answers with, along with `message`. */
export interface TakeRefusal { ok: false; status: number; code: string; message: string }
export type TakeResult<T> = ({ ok: true } & T) | TakeRefusal;

interface TrackRef { userId: string; trackId: string }
interface TakeRef extends TrackRef { takeId: string }

/**
 * What a user can do with the takes of a track. Client errors are answered with a refusal, never thrown. A track or
 * take that is someone else's, deleted or missing gets the same refusal, before anything else about the request is
 * looked at. With an `expectedRevision`, a request is refused once the track has moved on from it.
 */
export interface TakeService {
  /** Records a take and gives the form to upload its audio with. */
  beginUpload(request: TrackRef & { contentType: string; sizeBytes: number; expectedRevision?: number }):
    Promise<TakeResult<{ take: Take; upload: { url: string; fields: Record<string, string> } }>>;
  /** Checks the uploaded audio and makes the take ready. Asking again for a ready take returns it as it is. */
  finalize(request: TakeRef & { expectedRevision?: number }): Promise<TakeResult<{ take: Take }>>;
  /** The takes that are uploading or ready, oldest first. */
  list(track: TrackRef): Promise<TakeResult<{ takes: Take[] }>>;
  /** A ready take, with a link to its audio. */
  playback(take: TakeRef): Promise<TakeResult<{ take: Take; url: string }>>;
  /** Throws a take and its audio away, unless an edit uses it. */
  discard(take: TakeRef): Promise<TakeResult<{ take: Take }>>;
  /** Removes the takes that were begun and never became ready in time (as of `now`, an ISO time). */
  cleanupAbandoned(track: TrackRef & { now?: string }): Promise<TakeResult<{ deletedTakeIds: string[] }>>;
  /** Removes everything a deleted track leaves behind. Can be asked again when it could not finish. */
  handleTrackDeleted(track: TrackRef): Promise<TakeResult<{ deletedTakeIds: string[] }>>;
}

const refuse = (status: number, code: string, message: string): TakeRefusal => ({ ok: false, status, code, message });
/** The one answer for a track or take the caller does not have, whatever the reason. */
const notFound = () => refuse(404, "not-found", "Track or take not found.");
const uploadIncomplete = () => refuse(409, "upload-incomplete", "The upload has not finished.");

function refuseRevision(track: TakeTrack, expected: number | undefined): TakeRefusal | undefined {
  return expected === undefined || expected === track.revision ? undefined
    : refuse(409, "stale-revision", "The track has changed since it was loaded. Load it again, then retry.");
}

/** Refuses a size a take cannot have, whether the client declared it or it was measured in storage. */
function refuseSize(sizeBytes: number): TakeRefusal | undefined {
  if (sizeBytes > MAX_TAKE_BYTES) return refuse(413, "too-large", `A take can be at most ${MAX_TAKE_BYTES / 1024 ** 2} MB.`);
  if (!Number.isInteger(sizeBytes) || sizeBytes <= 0) return refuse(400, "invalid-size", "The size of a take must be a whole number of bytes, at least 1.");
  return undefined;
}

/** Compared as times, not text: the same moment can be written as ISO in more than one way. */
const isAbandoned = (take: Take, now: number) =>
  (take.status === "uploading" || take.status === "failed") && Date.parse(take.expiresAt) <= now;

export function createTakeService(deps: TakeDeps): TakeService {
  // The store is asked by owner, and what it returns is checked as well: a slip there must not cross users.

  /** The caller's track, unless it has been deleted. */
  async function findTrack({ userId, trackId }: TrackRef): Promise<TakeTrack | undefined> {
    const track = await deps.store.getTrack(userId, trackId);
    return track?.userId === userId && !track.deleted ? track : undefined;
  }

  /** One take of the caller's track, in any status. */
  async function findTake(ref: TakeRef): Promise<{ track: TakeTrack; take: Take } | undefined> {
    const track = await findTrack(ref);
    if (!track) return undefined;
    const take = await deps.store.getTake(ref.userId, ref.trackId, ref.takeId);
    return take?.userId === ref.userId && take.trackId === ref.trackId ? { track, take } : undefined;
  }

  /** All takes of a user's track, in any status, whether or not the track is still there. */
  async function findTakes({ userId, trackId }: TrackRef): Promise<Take[]> {
    return (await deps.store.listTakes(userId, trackId)).filter((take) => take.userId === userId && take.trackId === trackId);
  }

  /** The take a request to finalize is for, as things stand: still to be finished or ready already. Or why it is refused. */
  async function takeToFinalize(request: TakeRef & { expectedRevision?: number }): Promise<TakeResult<{ take: Take }>> {
    const found = await findTake(request);
    if (!found || found.take.status === "discarded") return notFound();
    // Ready already: the answer to an earlier request may have been lost, so it is given again, wherever the track is now.
    if (found.take.status === "ready") return { ok: true, take: found.take };
    return refuseRevision(found.track, request.expectedRevision) ?? { ok: true, take: found.take };
  }

  /** Measures and decodes what was uploaded for a take. */
  async function inspect(take: Take): Promise<TakeResult<{ sizeBytes: number; durationSeconds: number }>> {
    const object = await deps.storage.head(take.key);
    if (!object) return uploadIncomplete();
    // The declared size was only a promise. Checked before the file is read into memory.
    const refused = refuseSize(object.sizeBytes);
    if (refused) return refused;
    const bytes = await deps.storage.read(take.key);
    if (!bytes) return uploadIncomplete();
    try {
      const { durationSeconds } = await deps.decode(bytes, take.contentType);
      if (Number.isFinite(durationSeconds) && durationSeconds > 0) return { ok: true, sizeBytes: object.sizeBytes, durationSeconds };
    } catch (cause) {
      console.error("Could not decode a take", cause);
    }
    return refuse(422, "invalid-media", "The uploaded file is not audio that can be played.");
  }

  /** Removes a take for good. The record goes last: it is what leads back to the audio if this stops halfway. */
  async function remove(take: Take): Promise<void> {
    await deps.storage.delete(take.key);
    await deps.store.deleteTake(take.userId, take.trackId, take.takeId);
  }

  return {
    async beginUpload({ userId, trackId, contentType, sizeBytes, expectedRevision }) {
      const track = await findTrack({ userId, trackId });
      if (!track) return notFound();
      const stale = refuseRevision(track, expectedRevision);
      if (stale) return stale;
      if (!TAKE_CONTENT_TYPES.includes(contentType)) return refuse(415, "unsupported-type", `contentType must be one of: ${TAKE_CONTENT_TYPES.join(", ")}.`);
      const wrongSize = refuseSize(sizeBytes);
      if (wrongSize) return wrongSize;

      const takeId = deps.newId();
      const createdAt = deps.now();
      const take: Take = {
        takeId, trackId, userId, status: "uploading", contentType, sizeBytes, createdAt,
        expiresAt: new Date(Date.parse(createdAt) + ABANDONED_AFTER_MS).toISOString(),
        key: `takes/${userId}/${trackId}/${takeId}.${EXTENSIONS[contentType]}`,
      };
      // The form first, so that failing to make one leaves no take behind.
      const upload = await deps.storage.presignUpload(take.key, contentType);
      await deps.store.putTake(take);
      return { ok: true, take, upload };
    },

    async finalize(request) {
      const before = await takeToFinalize(request);
      if (!before.ok || before.take.status === "ready") return before;
      const media = await inspect(before.take);
      if (!media.ok && media.code === "upload-incomplete") return media; // still on its way: the take stays as it is

      // Reading and decoding take a while. The request is decided again on what is stored now, so that a take
      // discarded or removed meanwhile does not come back, and one finished by another request is not changed.
      const after = await takeToFinalize(request);
      if (!after.ok || after.take.status === "ready") return after;
      if (!media.ok) {
        await deps.store.putTake({ ...after.take, status: "failed" });
        return media;
      }
      const take: Take = { ...after.take, status: "ready", sizeBytes: media.sizeBytes, durationSeconds: media.durationSeconds };
      await deps.store.putTake(take);
      return { ok: true, take };
    },

    async list(ref) {
      if (!(await findTrack(ref))) return notFound();
      const takes = (await findTakes(ref)).filter((take) => take.status === "uploading" || take.status === "ready");
      return { ok: true, takes: takes.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)) };
    },

    async playback(ref) {
      const take = (await findTake(ref))?.take;
      if (!take || take.status === "discarded") return notFound();
      if (take.status !== "ready") return refuse(409, "not-ready", "The take is not ready to be played.");
      const filename = `take-${take.takeId}.${EXTENSIONS[take.contentType] ?? "audio"}`;
      return { ok: true, take, url: await deps.storage.presignDownload(take.key, filename, take.contentType) };
    },

    async discard(ref) {
      const take = (await findTake(ref))?.take;
      if (!take) return notFound();
      if (take.status === "discarded") {
        // An earlier attempt may have failed before the audio was deleted. Asking again finishes it.
        if (await deps.storage.head(take.key)) await deps.storage.delete(take.key);
        return { ok: true, take };
      }
      if ((await deps.store.referencedTakeIds(ref.userId, ref.trackId)).includes(take.takeId)) {
        return refuse(409, "referenced", "The take is used by an edit of the track. Remove it from the edit first.");
      }
      // The record first, so that no take is offered whose audio may be gone.
      const discarded: Take = { ...take, status: "discarded" };
      await deps.store.putTake(discarded);
      await deps.storage.delete(take.key);
      return { ok: true, take: discarded };
    },

    async cleanupAbandoned({ now = deps.now(), ...ref }) {
      if (!(await findTrack(ref))) return notFound();
      const at = Date.parse(now);
      const abandoned = (await findTakes(ref)).filter((take) => isAbandoned(take, at));
      const referenced = await deps.store.referencedTakeIds(ref.userId, ref.trackId);
      const deletedTakeIds: string[] = [];
      for (const { takeId } of abandoned) {
        if (referenced.includes(takeId)) continue;
        // Looked at again right before it goes: an upload finalized late, since the list was read, is kept.
        const take = (await findTake({ ...ref, takeId }))?.take;
        if (!take || !isAbandoned(take, at)) continue;
        await remove(take);
        deletedTakeIds.push(takeId);
      }
      return { ok: true, deletedTakeIds };
    },

    async handleTrackDeleted(ref) {
      // The track is not looked up, since it may be gone already. With it go its edits, so no take is still in use.
      const takes = await findTakes(ref);
      await Promise.all(takes.map(remove));
      return { ok: true, deletedTakeIds: takes.map((take) => take.takeId) };
    },
  };
}
