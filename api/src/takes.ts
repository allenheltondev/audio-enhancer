// Takes: passages of a track recorded again (punch and roll). A take's audio is uploaded straight to storage, then the
// take is finalized, which checks that what arrived is audio. The track's edits name the takes they use by id.
// All access to the outside goes through TakeDeps, as in app.ts.

/** The most bytes a take can have, both as declared and as uploaded. */
export const MAX_TAKE_BYTES = 100 * 1024 * 1024;

/** The audio a take can be, with the file extension its download gets. */
const EXTENSIONS: Record<string, string> = {
  "audio/wav": "wav", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/x-m4a": "m4a", "audio/webm": "webm",
};
export const TAKE_CONTENT_TYPES = Object.keys(EXTENSIONS);

/** How long a take has to become ready before `cleanupAbandoned` may delete it. */
const ABANDONED_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * - uploading: begun, and waiting for its audio to arrive and be finalized.
 * - ready: its audio has been checked. Only these can be played.
 * - failed: what was uploaded cannot be used. Finalizing checks again, so the take recovers once its file is good.
 * - discarded: its audio is deleted. The record stays, so that discarding it again is not an error.
 */
export type TakeStatus = "uploading" | "ready" | "failed" | "discarded";

export interface Take {
  takeId: string;
  trackId: string;
  userId: string;
  status: TakeStatus;
  contentType: string;
  /** As declared until the take is ready, then the size of what was uploaded. */
  sizeBytes?: number;
  /** Set once the take is ready. */
  durationSeconds?: number;
  createdAt: string;
  /** From when on a take that is not ready counts as abandoned. */
  expiresAt: string;
  /** Where its audio is stored. */
  key: string;
}

/** Where a browser posts a take's audio: a form with these fields, then the file. */
export interface TakeUpload { url: string; fields: Record<string, string> }

export interface TakeDeps {
  store: {
    /** `revision` changes when the track does, so a request made for another one (`expectedRevision`) can be refused. */
    getTrack(userId: string, trackId: string): Promise<{ trackId: string; userId: string; revision: number; deleted?: boolean } | undefined>;
    getTake(userId: string, trackId: string, takeId: string): Promise<Take | undefined>;
    listTakes(userId: string, trackId: string): Promise<Take[]>;
    /**
     * Replaces the record, whatever it has become since it was read: of two changes at the same moment, the last stays.
     * So a discard that lands just as a take becomes ready can leave it ready without audio, until it is discarded
     * again. Only a conditional write in the store can prevent that.
     */
    putTake(take: Take): Promise<void>;
    deleteTake(userId: string, trackId: string, takeId: string): Promise<void>;
    /** The takes the track's edits use, whose audio must stay. */
    referencedTakeIds(userId: string, trackId: string): Promise<string[]>;
  };
  storage: {
    presignUpload(key: string, contentType: string): Promise<TakeUpload>;
    presignDownload(key: string, filename: string, contentType: string): Promise<string>;
    /** What is stored there, without reading it. Undefined when nothing is. */
    head(key: string): Promise<{ sizeBytes: number; contentType?: string } | undefined>;
    read(key: string): Promise<Uint8Array | undefined>;
    /** Not an error when nothing is stored there. */
    delete(key: string): Promise<void>;
  };
  /** Decodes audio to measure it. Throws when the bytes are not audio it can decode. */
  decode(bytes: Uint8Array, contentType: string): Promise<{ durationSeconds: number }>;
  now(): string;
  newId(): string;
}

/** Why a request was refused: the HTTP status for it, a code for the service's callers and a message for the user. */
export interface TakeRefusal { ok: false; status: number; code: string; message: string }
export type TakeResult<T> = ({ ok: true } & T) | TakeRefusal;

interface TrackRef { userId: string; trackId: string }
interface TakeRef extends TrackRef { takeId: string }

/** What a client sent is `unknown`: it is checked here, after the owner, so nobody else learns what is wrong with it. */
interface BeginRequest extends TrackRef { contentType: unknown; sizeBytes: unknown; expectedRevision?: unknown }
interface FinalizeRequest extends TakeRef { expectedRevision?: unknown }

const refuse = (status: number, code: string, message: string): TakeRefusal => ({ ok: false, status, code, message });

// The same answer whether the track or take does not exist, was deleted or is someone else's: it does not say which.
const NO_TRACK = refuse(404, "not-found", "Track not found.");
const NO_TAKE = refuse(404, "not-found", "Take not found.");
const STALE = refuse(409, "stale-revision", "The track has changed since it was loaded. Load it again, then retry.");

const isStale = (track: { revision: number }, expected: unknown) => expected !== undefined && expected !== track.revision;

/** Asked of everything the store returns, so that who owns what does not depend on how a store looks things up. */
const isOf = (take: Take, { userId, trackId }: TrackRef) => take.userId === userId && take.trackId === trackId;

/** A number of bytes a take can have, or why it cannot. */
function parseSize(value: unknown): number | TakeRefusal {
  if (typeof value === "number" && value > MAX_TAKE_BYTES) return refuse(413, "too-large", `A take can have at most ${MAX_TAKE_BYTES / 1024 ** 2} MB.`);
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) return refuse(400, "invalid-size", "A take's size must be a whole number of bytes above 0.");
  return value;
}

/**
 * The takes of a user's tracks. A request that cannot be met is answered with a refusal, never by throwing; what does
 * throw is a failure of the store or the storage.
 */
export function createTakeService(deps: TakeDeps) {
  /** The user's track, or undefined when they have no such track (any more). */
  async function findTrack({ userId, trackId }: TrackRef) {
    const track = await deps.store.getTrack(userId, trackId);
    return track?.userId === userId && !track.deleted ? track : undefined;
  }

  /** The user's take with its track, or undefined when either is not there for them. */
  async function findTake(ref: TakeRef) {
    const track = await findTrack(ref);
    if (!track) return undefined;
    const take = await deps.store.getTake(ref.userId, ref.trackId, ref.takeId);
    return take && isOf(take, ref) ? { track, take } : undefined;
  }

  const takesOf = async (ref: TrackRef) => (await deps.store.listTakes(ref.userId, ref.trackId)).filter((take) => isOf(take, ref));

  /** Where a take to finalize stands: the answer when there is one already, otherwise the take whose upload is to be checked. */
  async function standing({ expectedRevision, ...ref }: FinalizeRequest): Promise<{ answer: TakeResult<{ take: Take }> } | { answer?: undefined; take: Take }> {
    const found = await findTake(ref);
    if (!found || found.take.status === "discarded") return { answer: NO_TAKE };
    // Before the revision: repeating a request that went through succeeds, however the track has changed since.
    if (found.take.status === "ready") return { answer: { ok: true, take: found.take } };
    return isStale(found.track, expectedRevision) ? { answer: STALE } : { take: found.take };
  }

  /** Checks what was uploaded for a take: its size, then that it is audio with a length. Undefined when nothing is there. */
  async function inspect(take: Take): Promise<TakeResult<{ sizeBytes: number; durationSeconds: number }> | undefined> {
    const object = await deps.storage.head(take.key);
    if (!object) return undefined;
    const sizeBytes = parseSize(object.sizeBytes); // before reading it into memory
    if (typeof sizeBytes !== "number") return sizeBytes;
    const bytes = await deps.storage.read(take.key);
    if (!bytes) return undefined;
    try {
      const { durationSeconds } = await deps.decode(bytes, take.contentType);
      if (Number.isFinite(durationSeconds) && durationSeconds > 0) return { ok: true, sizeBytes, durationSeconds };
    } catch (cause) {
      console.error("Could not decode a take", cause);
    }
    return refuse(422, "invalid-media", "The uploaded file could not be read as audio.");
  }

  /**
   * Deletes takes and their audio, the audio first: a take whose audio could not be deleted keeps its record, so the
   * next run finds it. Every take gets its turn before a failure is thrown.
   */
  async function remove(takes: Take[]): Promise<string[]> {
    const results = await Promise.allSettled(takes.map(async (take) => {
      await deps.storage.delete(take.key);
      await deps.store.deleteTake(take.userId, take.trackId, take.takeId);
    }));
    const failures = results.filter((result) => result.status === "rejected").map((result) => result.reason);
    if (failures.length) throw new AggregateError(failures, `${failures.length} of ${takes.length} takes could not be deleted.`);
    return takes.map((take) => take.takeId);
  }

  return {
    /** Records a new take and returns the form to upload its audio with. Sent twice it begins two, and one is abandoned. */
    async beginUpload(request: BeginRequest): Promise<TakeResult<{ take: Take; upload: TakeUpload }>> {
      const { userId, trackId, contentType, sizeBytes, expectedRevision } = request;
      const track = await findTrack(request);
      if (!track) return NO_TRACK;
      if (isStale(track, expectedRevision)) return STALE;
      if (typeof contentType !== "string" || !TAKE_CONTENT_TYPES.includes(contentType)) {
        return refuse(415, "unsupported-type", `contentType must be one of: ${TAKE_CONTENT_TYPES.join(", ")}.`);
      }
      const size = parseSize(sizeBytes);
      if (typeof size !== "number") return size;
      const takeId = deps.newId();
      const createdAt = deps.now();
      const take: Take = {
        takeId, trackId, userId, status: "uploading", contentType, sizeBytes: size, createdAt,
        expiresAt: new Date(Date.parse(createdAt) + ABANDONED_AFTER_MS).toISOString(), key: `takes/${userId}/${trackId}/${takeId}`,
      };
      const upload = await deps.storage.presignUpload(take.key, contentType);
      await deps.store.putTake(take);
      return { ok: true, take, upload };
    },

    /** Makes a take ready once its upload has landed and is good audio. Safe to repeat: a ready take is returned as it is. */
    async finalize(request: FinalizeRequest): Promise<TakeResult<{ take: Take }>> {
      const before = await standing(request);
      if (before.answer) return before.answer;
      const media = await inspect(before.take);
      if (!media) return refuse(409, "upload-incomplete", "The upload has not finished.");
      // Decoding takes a while. A take that was discarded, deleted or finalized meanwhile stays the way that left it.
      const after = await standing(request);
      if (after.answer) return after.answer;
      if (!media.ok) {
        await deps.store.putTake({ ...after.take, status: "failed" });
        return media;
      }
      const take: Take = { ...after.take, status: "ready", sizeBytes: media.sizeBytes, durationSeconds: media.durationSeconds };
      await deps.store.putTake(take);
      return { ok: true, take };
    },

    /** The takes that are ready or on their way, oldest first. */
    async list(ref: TrackRef): Promise<TakeResult<{ takes: Take[] }>> {
      if (!(await findTrack(ref))) return NO_TRACK;
      const takes = (await takesOf(ref)).filter((take) => take.status === "uploading" || take.status === "ready");
      return { ok: true, takes: takes.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)) };
    },

    /** A link to a ready take's audio. */
    async playback(ref: TakeRef): Promise<TakeResult<{ take: Take; url: string }>> {
      const take = (await findTake(ref))?.take;
      if (!take || take.status === "discarded") return NO_TAKE;
      if (take.status !== "ready") return refuse(409, "not-ready", "The take is not ready to play.");
      const url = await deps.storage.presignDownload(take.key, `take-${take.takeId}.${EXTENSIONS[take.contentType]}`, take.contentType);
      return { ok: true, take, url };
    },

    /** Deletes the audio of a take the edits do not use, and marks the take discarded. Safe to repeat. */
    async discard(ref: TakeRef): Promise<TakeResult<{ take: Take }>> {
      const found = await findTake(ref);
      if (!found) return NO_TAKE;
      const take: Take = { ...found.take, status: "discarded" };
      if (found.take.status !== "discarded") {
        if ((await deps.store.referencedTakeIds(ref.userId, ref.trackId)).includes(ref.takeId)) {
          return refuse(409, "referenced", "The track's edits use this take. Take it out of them first.");
        }
        await deps.store.putTake(take); // first, so that nothing plays or finalizes a take whose audio is going
      }
      // On a repeat too: the attempt before it may have failed right here.
      await deps.storage.delete(take.key);
      return { ok: true, take };
    },

    /** Deletes the takes that did not become ready in time, except those the edits use. */
    async cleanupAbandoned({ now = deps.now(), ...ref }: TrackRef & { now?: string }): Promise<TakeResult<{ deletedTakeIds: string[] }>> {
      if (!(await findTrack(ref))) return NO_TRACK;
      const referenced = await deps.store.referencedTakeIds(ref.userId, ref.trackId);
      // The takes are read last, so that one finalized a moment ago is seen to be ready.
      const abandoned = (await takesOf(ref)).filter((take) => (take.status === "uploading" || take.status === "failed")
        && Date.parse(take.expiresAt) <= Date.parse(now) && !referenced.includes(take.takeId));
      return { ok: true, deletedTakeIds: await remove(abandoned) };
    },

    /** Deletes all takes of a deleted track, used by its edits or not. Call it once the track cannot be found, so that none is added meanwhile. */
    async handleTrackDeleted(ref: TrackRef): Promise<TakeResult<{ deletedTakeIds: string[] }>> {
      return { ok: true, deletedTakeIds: await remove(await takesOf(ref)) };
    },
  };
}

export type TakeService = ReturnType<typeof createTakeService>;
