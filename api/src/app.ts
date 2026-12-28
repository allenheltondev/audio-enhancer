// Track API: upload a recording, start enhancement, poll for the result, save transcript edits, export.
// All AWS access goes through Deps so the logic can be tested without AWS.

import { BookedError, type Booked } from "./booked.js";
import { EPSILON, activeInserts, editsDigest, type Cut, type Insert } from "./edits.js";
import { findOffScript } from "./offscript.js";
import type { ExportFormat } from "./render.js";
import type { Interval, Replacement, TakeWord } from "./renderPlan.js";
import { countCorrections, revertWords } from "./proofread.js";
import { markdownForReading, markdownToScript } from "./script.js";
import { normalizeTranscript, type Transcript } from "./transcript.js";

export type { Cut, ExportFormat, Insert, Replacement };

/** UPLOADING until the file is in S3; UPLOADED only when enhancement has not been started for it. */
export type TrackStatus = "UPLOADING" | "UPLOADED" | "ENHANCING" | "ENHANCED" | "FAILED";

export type TranscriptStatus = "NONE" | "TRANSCRIBING" | "READY" | "FAILED";
export type TranscribeJobStatus = "IN_PROGRESS" | "COMPLETED" | "FAILED";
export type ProofreadStatus = "NONE" | "RUNNING" | "DONE" | "FAILED";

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
  /** Why enhancement is FAILED when it could not even be started (the service is not deployed or not reachable). */
  enhanceError?: string;
  createdAt: string;
  /** Missing on tracks created before transcription existed, which means NONE. */
  transcriptStatus?: TranscriptStatus;
  /** Name of the latest Transcribe job; names must be unique so each attempt gets its own. */
  transcriptJob?: string;
  /** Ranges of the original audio (seconds) the user removed by editing the transcript. Missing means none. */
  cuts?: Cut[];
  /** Silences (seconds, at a point of the original audio) the user added by editing the transcript. Missing means none. */
  inserts?: Insert[];
  /** Passages that were recorded again, each with the part of a take that plays in its place. Missing means none. */
  replacements?: Replacement[];
  /** The latest export of the edited audio. */
  export?: TrackExport;
  publication?: Publication;
  /** Missing means NONE. DONE means words.json holds the proofread words; NONE means it holds Transcribe's. */
  proofreadStatus?: ProofreadStatus;
  /** The current proofreading job; a worker only records its result while its job is still this one. */
  proofreadJob?: string;
  proofreadStartedAt?: string;
  /** Corrections in words.json (words with an `original`). */
  proofreadCorrections?: number;
  /** Why the last proofreading run failed. */
  proofreadError?: string;
  /** Bumped every time words.json is rewritten, so the web app knows to fetch it again. Missing means 0. */
  transcriptRevision?: number;
  /** The Booked blog post this recording narrates. Its spoken text is in script.json, which proofreading reads. */
  post?: LinkedPost;
  /** Length of the recording in seconds, taken as the end of its last transcribed word. */
  duration?: number;
  /**
   * The stamp of the last change Booked hears about (see `narrate`). `seq` serializes those changes: each is written
   * only over the seq it was read at. `at` is when it happened, always later than the one before.
   */
  narrated?: { seq: number; at: string };
  /** Narration updates saved with the change they describe and not yet confirmed sent to Booked. */
  outbox?: NarrationUpdate[];
  /** Set exactly while `outbox` holds something. The table's `unsent` index lists these rows for `resendNarrations`. */
  unsent?: "1";
}

export interface LinkedPost { contentId: string; title: string; url: string | null; slug?: string | null }

/** Publishing the finished narration to the public bucket, under the linked post's name. */
export interface Publication {
  /** PENDING: waiting for the MP3 export it started (or found running) to finish. */
  status: "PENDING" | "DONE" | "FAILED";
  /**
   * One request to publish. Only the request that is still the track's publication may finish or fail it, so one
   * that was overtaken cannot write over the request that came after it. Missing on those saved before it was kept.
   */
  jobId?: string;
  /** The export a PENDING publication waits for. It publishes that export and no other. */
  exportId?: string;
  /**
   * Held by the one request that is copying a PENDING publication's file, so two looks at the track do not both
   * copy and report it. A claim older than CLAIM_STALE_MS belonged to a request that died and can be taken over.
   */
  claim?: { id: string; at: string };
  /** The file name: the post's slug with underscores for hyphens, as MP3. */
  name: string;
  /** The Booked post the file is published for: the one linked when publishing started, whatever is linked when it ends. */
  contentId?: string;
  url?: string;
  publishedAt?: string;
  /** editsDigest of the edits in the published file. */
  cutsDigest?: string;
  error?: string;
}

export type ExportSource = "enhanced" | "raw";
export type ExportStatus = "RUNNING" | "READY" | "FAILED";

export interface TrackExport {
  exportId: string;
  status: ExportStatus;
  format: ExportFormat;
  source: ExportSource;
  startedAt: string;
  audioKey: string;
  /** Set by the worker when the track had a transcript to make captions from. */
  captionsKey?: string;
  /** editsDigest of the edits rendered (set again by the worker to the ones it actually read). */
  cutsDigest: string;
  /** Why it is FAILED, when that is something the user has to fix: a re-recorded passage that cannot be played. */
  error?: string;
}

/** The fingerprint of a track's edits as they are now. An export or published file with another one is out of date. */
export const digestOf = (track: Track) => editsDigest(track.cuts ?? [], track.inserts ?? [], track.replacements);

/** What the API asks the export worker to do. The worker reads everything else from the track. */
export interface ExportJob { userId: string; trackId: string; exportId: string }

/** A copy claimed longer ago than this has lost its request: the API's functions time out long before. */
export const CLAIM_STALE_MS = 2 * 60 * 1000;

/** A RUNNING export older than this has lost its worker (which times out after 15 minutes). */
export const EXPORT_STALE_MS = 20 * 60 * 1000;

/** What the API asks the proofreading worker to do. */
export interface ProofreadJob { userId: string; trackId: string; jobId: string }

/** Proofreading's worker also times out after 15 minutes. */
export const PROOFREAD_STALE_MS = 20 * 60 * 1000;

/** Most corrections reverted in one request. */
export const MAX_REVERTS = 5000;

/** Plenty for hours of audio cut word by word, while keeping the track item well under DynamoDB's 400 KB. */
export const MAX_CUTS = 5000;
/** Added pauses: at most this many, each this long (seconds). The web app uses the same bounds. */
export const MAX_INSERTS = 1000;
export const INSERT_MIN = 0.1;
export const INSERT_MAX = 5;
/** Re-recorded passages: at most this many, with at most this many words in all their takes. They share the track item with the cuts. */
export const MAX_REPLACEMENTS = 200;
export const MAX_TAKE_WORDS = 2000;
/** The most a take can be turned up or down (dB). */
export const MAX_TAKE_GAIN_DB = 24;

export interface Deps {
  tracks: {
    put(track: Track): Promise<void>;
    /**
     * Writes only the given fields, so concurrent requests changing different fields do not overwrite each other.
     * A field given as undefined is removed.
     */
    patch(track: Track, fields: Partial<Track>): Promise<Track>;
    /**
     * Like patch, but only while the stored `narrated.seq` is still `seq` (undefined: while there is none), and it
     * returns the row as committed. Undefined when the seq has moved on and nothing was written.
     */
    patchIf(track: Track, fields: Partial<Track>, seq: number | undefined): Promise<Track | undefined>;
    /** `consistent` reads the row as last written, for deciding again after a guarded write lost. */
    get(userId: string, trackId: string, options?: { consistent?: boolean }): Promise<Track | undefined>;
    list(userId: string): Promise<Track[]>;
    /** Up to `limit` tracks, of any user, that hold narration updates not yet sent. */
    unsent(limit: number): Promise<{ userId: string; trackId: string }[]>;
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
  exporter: {
    /** Invokes the export worker without waiting for it. */
    start(job: ExportJob): Promise<void>;
  };
  proofreader: {
    /** Invokes the proofreading worker without waiting for it. */
    start(job: ProofreadJob): Promise<void>;
  };
  activity: {
    /** Tells the shared badge chest that the user did something. `id` makes a repeat of the same occurrence count once. */
    track(userId: string, action: ActivityAction, id: string): Promise<void>;
  };
  narration: {
    /** Tells Booked where the narration of a post stands. */
    report(update: NarrationUpdate): Promise<void>;
  };
  /** The public bucket finished narrations go to, or undefined when the stack has no PublishBucket (publishing is off). */
  publisher?: {
    /** Copies an object of the media bucket to the public bucket as `name`, readable by anyone, and returns its URL. */
    publish(sourceKey: string, name: string, contentType: string): Promise<string>;
  };
  /** The Booked API, or undefined when the stack has no BookedApiUrl (linking blog posts is off). */
  booked?: Booked;
  newId(): string;
  now(): string;
}

/** The actions this app reports to the rsc-core badge chest (its `Track Activity` events). */
export type ActivityAction = "recording.enhanced" | "recording.transcribed" | "recording.exported";

/** Reports an activity without ever failing the caller: the state change it describes has already been saved. */
export async function trackActivity(activity: Pick<Deps["activity"], "track">, userId: string, action: ActivityAction, occurrence: string): Promise<void> {
  try {
    await activity.track(userId, action, activityId(action, occurrence));
  } catch (error) {
    console.error("Could not track activity", action, error);
  }
}

/**
 * Where the narration of a Booked post stands, as Booked is told (a `Narration Updated` event).
 * - recorded: a recording, with its audio uploaded, is linked to the post.
 * - enhanced: that recording has been enhanced.
 * - published: it is linked and its finished MP3 is public for this post.
 * - unlinked: the recording does not narrate the post (any more).
 */
export type NarrationStatus = "recorded" | "enhanced" | "published" | "unlinked";

export interface NarrationUpdate {
  /** The Cognito `sub`, which is also the user's tenant in Booked. */
  userId: string;
  contentId: string;
  trackId: string;
  status: NarrationStatus;
  /**
   * When this recording's state for the post changed (ISO): the time saved with the change, never the time of
   * sending. Later for every later change of the same recording, so Booked can drop a late or repeated update.
   */
  occurredAt: string;
  /** The public MP3 this recording published for the post, with any status: the file outlives the link. */
  audioUrl?: string;
  /** With audioUrl: when that file was published. Booked orders public files by this, not by occurredAt. */
  publishedAt?: string;
}

/** The most updates kept for sending again. Far above what one recording produces between two looks at it. */
const MAX_OUTBOX = 50;

/** The post a publication is for. One saved before publications named their post is matched by its file name. */
function publishedFor(track: Track): string | undefined {
  const publication = track.publication;
  if (publication?.status !== "DONE" || !publication.url) return undefined;
  if (publication.contentId) return publication.contentId;
  return track.post && publication.name === publishName(track.post) ? track.post.contentId : undefined;
}

/** What Booked should hold about this recording for one post: whether it is linked, and the file it published for it. */
function narrationUpdate(track: Track, contentId: string, at: string): NarrationUpdate {
  const linked = track.post?.contentId === contentId;
  const published = publishedFor(track) === contentId;
  return {
    userId: track.userId, contentId, trackId: track.trackId, occurredAt: at,
    status: !linked ? "unlinked" : published ? "published" : track.status === "ENHANCED" ? "enhanced" : "recorded",
    ...(published ? { audioUrl: track.publication!.url, publishedAt: track.publication!.publishedAt } : {}),
  };
}

/** A time for a change that is later than the last one's, even when the clock has not moved or has gone back. */
const stampAfter = (now: string, last: string | undefined) => (last && last >= now ? new Date(Date.parse(last) + 1).toISOString() : now);

/**
 * Sends the updates saved on the track to Booked, oldest first, and forgets them once all are sent. Never fails the
 * caller: what could not be sent stays on the track and goes out the next time the track is read or changed, or
 * when `resendNarrations` next runs, whichever is first. Booked ignores a repeat, so sending one twice is harmless.
 */
async function flushNarration(deps: Pick<Deps, "narration" | "tracks">, track: Track): Promise<Track> {
  if (!track.outbox?.length) return track;
  try {
    for (const update of track.outbox) await deps.narration.report(update);
    // Only while nothing was added meanwhile; otherwise the newer change's send clears them all.
    await deps.tracks.patchIf(track, { outbox: undefined, unsent: undefined }, track.narrated?.seq);
    return { ...track, outbox: undefined, unsent: undefined };
  } catch (error) {
    console.error("Could not report the narration; it will be sent again", error);
    return track;
  }
}

/**
 * Makes a change Booked hears about: one to the linked post, to whether the audio is there or enhanced, or to the
 * published file. `change` gets the track as stored and returns the fields to write (or nothing to leave it).
 *
 * The write only lands on the state `change` saw (see Track.narrated), so two such changes never interleave: the
 * loser reads the track again and decides again. The updates for Booked describe the row as committed, carry the
 * time saved with it, and are saved in the same write, so a failed send is repeated instead of lost. Posts told:
 * the one linked before, the one linked after, and any in `also` (the post a file was published for).
 *
 * `quiet` is for a step Booked has nothing to learn from (a publication starting, being claimed or failing): it
 * takes its turn among these changes the same way, and tells no post.
 */
async function narrate(
  deps: Deps, track: Track, change: (current: Track) => Partial<Track> | undefined, also: string[] = [], { quiet = false } = {},
): Promise<Track> {
  let current = track;
  for (let attempt = 0; attempt < 5; attempt++) {
    const fields = change(current);
    if (!fields) return current;
    const next = { ...current, ...fields };
    const at = quiet && current.narrated ? current.narrated.at : stampAfter(deps.now(), current.narrated?.at);
    const posts = [...new Set([current.post?.contentId, next.post?.contentId, ...also].filter((id): id is string => !!id))];
    // A recording with no audio yet is not a narration: Booked hears of it once the upload has landed.
    const updates = quiet || next.status === "UPLOADING" ? [] : posts.map((contentId) => narrationUpdate(next, contentId, at));
    const outbox = [...(current.outbox ?? []), ...updates].slice(-MAX_OUTBOX);
    const committed = await deps.tracks.patchIf(current, {
      ...fields, narrated: { seq: (current.narrated?.seq ?? 0) + 1, at }, ...(outbox.length ? { outbox, unsent: "1" as const } : {}),
    }, current.narrated?.seq);
    if (committed) return flushNarration(deps, committed);
    // Read as last written: a read that may lag would show the seq that just lost, and lose again.
    const stored = await deps.tracks.get(track.userId, track.trackId, { consistent: true });
    if (!stored) throw new Error("The track was deleted while it was being changed.");
    current = stored;
  }
  throw new Error("The track kept changing; the change was not saved.");
}

/** The most tracks one run of `resendNarrations` looks at. The rest wait for the next run. */
export const RESEND_BATCH = 50;

/**
 * Sends what earlier attempts could not: the saved updates of every track that still holds some. Runs on a
 * schedule, so an update that failed to send reaches Booked even if nobody opens the recording again.
 * Returns how many tracks were left with nothing unsent.
 */
export async function resendNarrations(deps: Pick<Deps, "narration" | "tracks">): Promise<number> {
  let sent = 0;
  for (const { userId, trackId } of await deps.tracks.unsent(RESEND_BATCH)) {
    try {
      const track = await deps.tracks.get(userId, trackId, { consistent: true });
      if (track?.outbox?.length && !(await flushNarration(deps, track)).outbox) sent++;
    } catch (error) {
      console.error("Could not resend the narration of a track", error); // the others still get their turn
    }
  }
  return sent;
}

/** The idempotency key of one occurrence: the same transition of the same job always gives the same id. */
export const activityId = (action: ActivityAction, occurrence: string) => `audio-enhancer:${action}:${occurrence}`;

export interface HttpEvent {
  routeKey: string;
  body?: string;
  isBase64Encoded?: boolean;
  pathParameters?: Record<string, string | undefined>;
  /** Lowercased names, as API Gateway's HTTP APIs pass them. */
  headers?: Record<string, string | undefined>;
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

/**
 * The insert list from a request body, or why it is invalid: sorted by `at`, one per point, each
 * INSERT_MIN to INSERT_MAX seconds long. Missing means none (bodies from before inserts existed).
 */
export function parseInserts(value: unknown): Insert[] | string {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return "inserts must be an array.";
  if (value.length > MAX_INSERTS) return `inserts can have at most ${MAX_INSERTS} items.`;
  const inserts: Insert[] = [];
  for (const [i, item] of value.entries()) {
    const { at, duration } = (typeof item === "object" && item !== null ? item : {}) as Record<string, unknown>;
    if (typeof at !== "number" || typeof duration !== "number" || !Number.isFinite(at) || !Number.isFinite(duration)) {
      return `inserts[${i}] needs numeric at and duration (seconds).`;
    }
    if (at < 0) return `inserts[${i}] must have at >= 0.`;
    if (duration < INSERT_MIN || duration > INSERT_MAX) return `inserts[${i}] must have a duration from ${INSERT_MIN} to ${INSERT_MAX} seconds.`;
    const previous = inserts[inserts.length - 1];
    if (previous && at <= previous.at) return `inserts[${i}] must come after the insert before it (sorted, one per point).`;
    inserts.push({ at, duration });
  }
  return inserts;
}

const fieldsOf = (value: unknown) => (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
/** Ids become part of an S3 key, so they are kept to characters that cannot shape the path. */
const isId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(value);
const isSeconds = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

function parseInterval(value: unknown): Interval | undefined {
  const { start, end } = fieldsOf(value);
  return isSeconds(start) && isSeconds(end) && end > start ? { start, end } : undefined;
}

function parseTakeWords(value: unknown): TakeWord[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const words: TakeWord[] = [];
  for (const item of value) {
    const { text, start, end } = fieldsOf(item);
    if (typeof text !== "string" || !text || text.length > 100 || !isSeconds(start) || !isSeconds(end) || end < start) return undefined;
    words.push({ text, start, end });
  }
  return words;
}

/**
 * The re-recorded passages from a request body, or why they are invalid: sorted by where they are in the recording,
 * not overlapping, each with a stretch of a take. Whether one overlaps a cut is not checked here: the editor saves
 * while the user works, and an export says what is in its way.
 */
export function parseReplacements(value: unknown): Replacement[] | string {
  if (!Array.isArray(value)) return "replacements must be an array.";
  if (value.length > MAX_REPLACEMENTS) return `replacements can have at most ${MAX_REPLACEMENTS} items.`;
  const replacements: Replacement[] = [];
  for (const [i, item] of value.entries()) {
    const fields = fieldsOf(item);
    const { id, takeId, takeDurationSeconds, gainDb, fadeInSeconds, fadeOutSeconds } = fields;
    if (!isId(id) || !isId(takeId)) return `replacements[${i}] needs an id and a takeId (letters, digits, - and _).`;
    if (replacements.some((other) => other.id === id)) return `replacements[${i}] has the same id as another one.`;

    const original = parseInterval(fields.original);
    const trim = parseInterval(fields.trim);
    if (!original || !trim) return `replacements[${i}] needs original and trim, each with 0 <= start < end (seconds).`;
    const previous = replacements[replacements.length - 1];
    if (previous && original.start < previous.original.end) {
      return `replacements[${i}] must start at or after the end of the one before it (sorted, non-overlapping).`;
    }
    if (!isSeconds(takeDurationSeconds) || trim.end > takeDurationSeconds + EPSILON) {
      return `replacements[${i}] needs takeDurationSeconds, the length of the take, and a trim inside it.`;
    }

    const replacement: Replacement = { id, takeId, takeDurationSeconds, original, trim };
    if (gainDb !== undefined) {
      if (typeof gainDb !== "number" || !(Math.abs(gainDb) <= MAX_TAKE_GAIN_DB)) return `replacements[${i}] must have a gainDb from -${MAX_TAKE_GAIN_DB} to ${MAX_TAKE_GAIN_DB}.`;
      replacement.gainDb = gainDb;
    }
    for (const [name, seconds] of [["fadeInSeconds", fadeInSeconds], ["fadeOutSeconds", fadeOutSeconds]] as const) {
      if (seconds === undefined) continue;
      if (!isSeconds(seconds)) return `replacements[${i}] must have a ${name} of 0 or more.`;
      replacement[name] = seconds;
    }
    if (fields.takeWords !== undefined) {
      const words = parseTakeWords(fields.takeWords);
      if (!words) return `replacements[${i}].takeWords must be a list of words, each with a text, a start and an end (seconds of the take).`;
      replacement.takeWords = words;
    }
    replacements.push(replacement);
  }
  if (replacements.reduce((sum, { takeWords }) => sum + (takeWords?.length ?? 0), 0) > MAX_TAKE_WORDS) return `replacements can have at most ${MAX_TAKE_WORDS} takeWords in all.`;
  return replacements;
}

/** Keep the user's file name readable in the S3 key without letting it shape the path. */
function safeName(filename: string): string {
  return filename.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "").slice(-100) || "audio";
}
const baseName = (filename: string) => filename.replace(/\.[^.]*$/, "");
function enhancedName(filename: string): string {
  return `${baseName(filename)}-enhanced.flac`;
}

/** An ENHANCING track is finished once SageMaker has written its output or failure object. */
async function refresh(deps: Deps, track: Track): Promise<Track> {
  if (track.status !== "ENHANCING" || !track.enhancedKey || !track.failureKey) return track;
  const status: TrackStatus | undefined = (await deps.storage.exists(track.enhancedKey)) ? "ENHANCED"
    : (await deps.storage.exists(track.failureKey)) ? "FAILED" : undefined;
  if (!status) return track;
  // Decided again on the stored track if it changed meanwhile: a post unlinked during the S3 check is not told.
  const updated = await narrate(deps, track, (current) => (current.status === "ENHANCING" && current.enhancedKey === track.enhancedKey ? { status } : undefined));
  if (status === "ENHANCED" && updated.status === "ENHANCED") {
    await trackActivity(deps.activity, track.userId, "recording.enhanced", `${track.trackId}:${track.enhancedKey}`);
  }
  return updated;
}

const ENHANCER_UNAVAILABLE = "The enhancement service is not available, so this recording could not be enhanced.";

/**
 * Starts enhancement. If the service cannot be reached the track is FAILED with the reason, unless it already has
 * an enhanced version, which a failed second attempt must not take away.
 */
async function startEnhancement(deps: Deps, track: Track): Promise<{ track: Track; started: boolean }> {
  let started;
  try {
    started = await deps.enhancer.start(track.rawKey, track.contentType, track.trackId);
  } catch (cause) {
    console.error("Could not start enhancement", cause);
    if (track.status === "ENHANCED") return { track, started: false };
    return { track: await deps.tracks.patch(track, { status: "FAILED", enhanceError: ENHANCER_UNAVAILABLE }), started: false };
  }
  return { track: await deps.tracks.patch(track, { status: "ENHANCING", ...started, enhanceError: undefined }), started: true };
}

/** Starts transcription. If Transcribe refuses the job, a track with no transcript is FAILED; an existing transcript is kept. */
async function startTranscription(deps: Deps, track: Track): Promise<{ track: Track; started: boolean }> {
  const transcriptJob = `${track.trackId}-${deps.newId()}`;
  try {
    await deps.transcriber.start(transcriptJob, track.rawKey, transcriptKey(track, "provider.json"), MAX_SPEAKERS);
  } catch (cause) {
    console.error("Could not start transcription", cause);
    if (track.transcriptStatus === "READY") return { track, started: false };
    return { track: await deps.tracks.patch(track, { transcriptStatus: "FAILED" }), started: false };
  }
  return { track: await deps.tracks.patch(track, { transcriptStatus: "TRANSCRIBING", transcriptJob }), started: true };
}

/**
 * Once an upload has landed, everything starts by itself: transcription (which proofreading follows) and
 * enhancement. The web app reports the upload, and reading the track does the same for one whose tab closed first.
 */
async function begin(deps: Deps, track: Track): Promise<Track> {
  if (track.status !== "UPLOADING" || !(await deps.storage.exists(track.rawKey))) return track;
  // The first moment a linked recording counts as a narration: its audio exists.
  const uploaded = await narrate(deps, track, (current) => (current.status === "UPLOADING" ? { status: "UPLOADED" } : undefined));
  if (uploaded.status !== "UPLOADED") return uploaded;
  const untranscribed = (uploaded.transcriptStatus ?? "NONE") === "NONE";
  return (await startEnhancement(deps, untranscribed ? (await startTranscription(deps, uploaded)).track : uploaded)).track;
}

export const transcriptKey = (track: Track, name: string) => `transcripts/${track.userId}/${track.trackId}/${name}`;
/** The audio of a take recorded for this track, in whatever format the browser recorded it. */
export const takeKey = (track: Track, takeId: string) => `takes/${track.userId}/${track.trackId}/${takeId}`;
/** The linked post's spoken text, `{ contentId, script }`, kept with the transcript so the proofreading worker can read it. */
export const scriptKey = (track: Track) => transcriptKey(track, "script.json");

const nextRevision = (track: Track) => ({ transcriptRevision: (track.transcriptRevision ?? 0) + 1 });

/**
 * A TRANSCRIBING track is finished once Transcribe completes or fails. On completion its output is
 * normalized once, kept untouched in words.raw.json and copied to words.json, and proofreading starts.
 */
async function refreshTranscript(deps: Deps, track: Track): Promise<Track> {
  if (track.transcriptStatus !== "TRANSCRIBING" || !track.transcriptJob) return track;
  const job = await deps.transcriber.status(track.transcriptJob);
  if (job === "IN_PROGRESS") return track;
  if (job === "FAILED") return deps.tracks.patch(track, { transcriptStatus: "FAILED" });
  const words = normalizeTranscript(await deps.storage.getJson(transcriptKey(track, "provider.json")));
  await deps.storage.putJson(transcriptKey(track, "words.raw.json"), words);
  await deps.storage.putJson(transcriptKey(track, "words.json"), words);
  const ready = await deps.tracks.patch(track, { transcriptStatus: "READY", duration: words.words.at(-1)?.end, ...nextRevision(track), proofreadCorrections: 0, ...proofreadRunning(deps) });
  await trackActivity(deps.activity, track.userId, "recording.transcribed", `${track.trackId}:${track.transcriptJob}`);
  return (await invokeProofreader(deps, ready)).track;
}

const proofreadRunning = (deps: Deps) => ({ proofreadStatus: "RUNNING" as const, proofreadJob: deps.newId(), proofreadStartedAt: deps.now() , proofreadError: undefined });

/** Starts the worker for a track already marked RUNNING. If it cannot be invoked, proofreading is FAILED, never stuck. */
async function invokeProofreader(deps: Deps, track: Track): Promise<{ track: Track; error?: unknown }> {
  try {
    await deps.proofreader.start({ userId: track.userId, trackId: track.trackId, jobId: track.proofreadJob! });
    return { track };
  } catch (error) {
    console.error(error);
    return { track: await deps.tracks.patch(track, { proofreadStatus: "FAILED", proofreadError: "The proofreading worker could not be started." }), error };
  }
}

/** Starts a new proofreading job for a READY transcript; a job already running is superseded (its result is ignored). */
async function startProofread(deps: Deps, track: Track): Promise<{ track: Track; error?: unknown }> {
  // Tracks transcribed before proofreading existed have only words.json, which is still untouched.
  const raw = transcriptKey(track, "words.raw.json");
  if (!(await deps.storage.exists(raw))) await deps.storage.putJson(raw, await deps.storage.getJson(transcriptKey(track, "words.json")));
  return invokeProofreader(deps, await deps.tracks.patch(track, proofreadRunning(deps)));
}

/** The worker marks its job DONE or FAILED; one RUNNING for too long has crashed or timed out. */
async function refreshProofread(deps: Deps, track: Track): Promise<Track> {
  if (track.proofreadStatus !== "RUNNING" || Date.parse(deps.now()) - Date.parse(track.proofreadStartedAt ?? "") <= PROOFREAD_STALE_MS) return track;
  return deps.tracks.patch(track, { proofreadStatus: "FAILED", proofreadError: "The proofreading worker stopped without finishing." });
}

/** The stored script of the linked post, or undefined when there is none (a missing object reads as none). */
async function readScript(deps: Deps, track: Track): Promise<{ contentId: string; script: string } | undefined> {
  try {
    const value = (await deps.storage.getJson(scriptKey(track))) as { contentId?: unknown; script?: unknown } | undefined;
    return typeof value?.contentId === "string" && typeof value.script === "string" ? { contentId: value.contentId, script: value.script } : undefined;
  } catch (cause) {
    console.error("Could not read the script", cause);
    return undefined;
  }
}

const wordsOf = (value: unknown) => (value as Partial<Transcript> | undefined)?.words ?? [];

/** Word indices from a request body, or why they are invalid. */
function parseIndices(value: unknown, length: number): number[] | string {
  if (!Array.isArray(value) || value.length === 0) return "indices must be a non-empty array.";
  if (value.length > MAX_REVERTS) return `indices can have at most ${MAX_REVERTS} items.`;
  for (const [n, i] of value.entries()) {
    if (typeof i !== "number" || !Number.isInteger(i) || i < 0 || i >= length) return `indices[${n}] must be the index of a word (0 to ${length - 1}).`;
  }
  return value as number[];
}

/** The worker marks its export READY or FAILED; one RUNNING for too long has crashed or timed out. */
async function refreshExport(deps: Deps, track: Track): Promise<Track> {
  const current = track.export;
  if (current?.status !== "RUNNING" || Date.parse(deps.now()) - Date.parse(current.startedAt) <= EXPORT_STALE_MS) return track;
  return deps.tracks.patch(track, { export: { ...current, status: "FAILED" } });
}

/** Renders the saved edits in the background. Throws if the worker cannot be started, after marking the export FAILED. */
async function startExport(deps: Deps, track: Track, format: ExportFormat, source: ExportSource): Promise<Track> {
  const exportId = deps.newId();
  const started: TrackExport = {
    exportId, status: "RUNNING", format, source, startedAt: deps.now(),
    audioKey: `exports/${track.userId}/${track.trackId}/${exportId}.${format}`, cutsDigest: digestOf(track),
  };
  const updated = await deps.tracks.patch(track, { export: started });
  try {
    await deps.exporter.start({ userId: track.userId, trackId: track.trackId, exportId });
  } catch (startError) {
    await deps.tracks.patch(updated, { export: { ...started, status: "FAILED" } });
    throw startError;
  }
  return updated;
}

/**
 * The published file's name for a post: its Booked slug with underscores for the hyphens (the convention
 * for audio and image file names), or for posts linked before slugs were kept, the last part of its URL. */
export function publishName(post: LinkedPost): string | undefined {
  let slug = post.slug ?? undefined;
  if (!slug && post.url) {
    try { slug = new URL(post.url).pathname.split("/").filter(Boolean).pop()?.toLowerCase(); } catch { /* not a URL */ }
  }
  return slug && /^[a-z0-9][a-z0-9-]{0,199}$/.test(slug) ? `${slug.replaceAll("-", "_")}.mp3` : undefined;
}

/** Whether the track's publication is still this request, waiting. */
const stillPending = (current: Track, job: Publication): current is Track & { publication: Publication } =>
  current.publication?.status === "PENDING" && current.publication.jobId === job.jobId;

/** Whether a request is copying the publication's file right now. */
const claimed = (deps: Deps, publication: Publication) =>
  !!publication.claim && Date.parse(deps.now()) - Date.parse(publication.claim.at) <= CLAIM_STALE_MS;

/** The MP3 a pending publication can publish: its own export, finished. */
const exportFor = (track: Track, pending: Publication) =>
  track.export?.status === "READY" && track.export.format === "mp3" && (!pending.exportId || track.export.exportId === pending.exportId)
    ? track.export : undefined;

/**
 * Records a request to publish the given export, unless one is already waiting. Returns the track as stored;
 * the caller's request is the publication only when it carries the returned job id.
 */
async function requestPublication(deps: Deps, track: Track, name: string, post: LinkedPost, exportId: string): Promise<Track> {
  const jobId = deps.newId();
  return narrate(deps, track, (current) => current.publication?.status === "PENDING" ? undefined
    : { publication: { status: "PENDING", jobId, name, contentId: post.contentId, exportId } }, [], { quiet: true });
}

/** Fails a waiting publication, unless it has been replaced, finished, or is being copied. */
function failPublication(deps: Deps, track: Track, job: Publication, error: string): Promise<Track> {
  return narrate(deps, track, (current) => {
    if (!stillPending(current, job) || claimed(deps, current.publication)) return undefined;
    const { claim: _claim, ...rest } = current.publication;
    return { publication: { ...rest, status: "FAILED", error } };
  }, [], { quiet: true });
}

/**
 * Copies a waiting publication's finished export to the public bucket and records the outcome.
 *
 * Several looks at the track can find the same publication ready. One of them claims it, and only that one copies
 * the file, and only while it still holds the claim does it record the result. The others leave the track as it is.
 * So a request that was overtaken never writes over the publication that came after it.
 */
async function finishPublication(deps: Deps, track: Track): Promise<Track> {
  const job = track.publication;
  if (job?.status !== "PENDING") return track;
  const claimId = deps.newId();
  const held = await narrate(deps, track, (current) => {
    if (!stillPending(current, job) || !exportFor(current, current.publication) || claimed(deps, current.publication)) return undefined;
    return { publication: { ...current.publication, claim: { id: claimId, at: deps.now() } } };
  }, [], { quiet: true });
  const pending = held.publication;
  if (pending?.claim?.id !== claimId) return held;
  const holds = (current: Track) => current.publication?.status === "PENDING" && current.publication.claim?.id === claimId;
  const done = exportFor(held, pending)!;
  const contentId = pendingContent(held, pending);
  const { claim: _claim, exportId: _exportId, ...kept } = pending;
  let url: string;
  try {
    url = await deps.publisher!.publish(done.audioKey, pending.name, EXPORT_TYPES.mp3);
  } catch (cause) {
    console.error(cause);
    const message = (cause instanceof Error ? cause.message : String(cause)).replace(/\s+/g, " ").trim().slice(0, 300);
    return narrate(deps, held, (current) => holds(current)
      ? { publication: { ...kept, status: "FAILED", error: `The file could not be copied to the public bucket: ${message}` } } : undefined, [], { quiet: true });
  }
  const publication: Publication = { ...kept, status: "DONE", url, publishedAt: deps.now(), cutsDigest: done.cutsDigest, ...(contentId ? { contentId } : {}) };
  // The file is public for the post it was started for. That post is told, whatever the recording is linked to now.
  return narrate(deps, held, (current) => (holds(current) ? { publication } : undefined), contentId ? [contentId] : []);
}

/** The post a pending publication is for. One started before publications named their post goes by its file name. */
const pendingContent = (track: Track, pending: Publication) =>
  pending.contentId ?? (track.post && publishName(track.post) === pending.name ? track.post.contentId : undefined);

/** A publication waiting for its export: publishes when the export is ready, fails with it. */
async function refreshPublication(deps: Deps, track: Track): Promise<Track> {
  const pending = track.publication;
  if (pending?.status !== "PENDING") return track;
  if (!deps.publisher) return failPublication(deps, track, pending, "Publishing is not set up.");
  if (pending.exportId && track.export?.exportId !== pending.exportId) {
    return failPublication(deps, track, pending, "The export it was waiting for was replaced. Publish again.");
  }
  if (exportFor(track, pending)) return finishPublication(deps, track);
  if (track.export?.status === "RUNNING") return track;
  return failPublication(deps, track, pending, track.export?.error ?? "The export failed. Trying again often works.");
}

const EXPORT_TYPES: Record<ExportFormat, string> = { mp3: "audio/mpeg", wav: "audio/wav" };

async function exportView(deps: Deps, track: Track) {
  const { status, format, source, startedAt, cutsDigest: digest, audioKey, captionsKey, error: reason } = track.export!;
  const ready = status === "READY";
  return {
    status, format, source, startedAt, cutsDigest: digest, error: reason,
    audioUrl: ready ? await deps.storage.presignDownload(audioKey, `${baseName(track.filename)}-edited.${format}`, EXPORT_TYPES[format]) : undefined,
    captionsUrl: ready && captionsKey
      ? await deps.storage.presignDownload(captionsKey, `${baseName(track.filename)}.srt`, "application/x-subrip") : undefined,
  };
}

/** Whether anything is still running for the track, so its stored state may be behind. */
const inFlight = (track: Track) => track.status === "UPLOADING" || track.status === "ENHANCING" || track.transcriptStatus === "TRANSCRIBING"
  || track.proofreadStatus === "RUNNING" || track.export?.status === "RUNNING" || track.publication?.status === "PENDING";

/**
 * One row of the recordings list: where the recording stands and how long it is. Tracks with work in
 * flight are brought up to date first, so the list does not show a job as running after it has finished.
 * A failure to do so is not worth failing the whole list for.
 */
async function summarize(deps: Deps, stored: Track) {
  let track = stored;
  try {
    if (inFlight(track)) {
      track = await refreshProofread(deps, await refreshPublication(deps, await refreshExport(deps, await refreshTranscript(deps, await refresh(deps, await begin(deps, track))))));
    }
    if (track.transcriptStatus === "READY" && track.duration === undefined) {
      // Transcribed before durations were kept: read it once from the words.
      const duration = wordsOf(await deps.storage.getJson(transcriptKey(track, "words.json"))).at(-1)?.end;
      if (duration !== undefined) track = await deps.tracks.patch(track, { duration });
    }
  } catch (cause) {
    console.error("Could not bring a track up to date for the list", cause);
  }
  const { cuts = [], inserts = [], replacements = [] } = track;
  const gone = [...cuts, ...replacements.map(({ original }) => original)].sort((a, b) => a.start - b.start);
  const removed = gone.reduce((sum, { start, end }) => sum + end - start, 0);
  const added = activeInserts(gone, inserts).reduce((sum, insert) => sum + insert.duration, 0)
    + replacements.reduce((sum, { trim }) => sum + trim.end - trim.start, 0);
  return {
    trackId: track.trackId, filename: track.filename, status: track.status, createdAt: track.createdAt,
    transcriptStatus: track.transcriptStatus ?? "NONE",
    proofreadStatus: track.proofreadStatus ?? "NONE",
    postTitle: track.post?.title,
    duration: track.duration,
    editedDuration: track.duration === undefined ? undefined : Math.max(0, track.duration - removed + added),
    edited: cuts.length + inserts.length + replacements.length > 0,
    exportStatus: track.export?.status,
    /** Whether the latest export has the edits as they are now. */
    exportCurrent: track.export?.status === "READY" && track.export.cutsDigest === digestOf(track),
    publishStatus: track.publication?.status,
    /** Whether the published file has the edits as they are now. */
    publishCurrent: track.publication?.status === "DONE" && track.publication.cutsDigest === digestOf(track),
  };
}

async function view(deps: Deps, track: Track) {
  const { userId: _userId, rawKey, enhancedKey, failureKey: _failureKey, transcriptJob: _transcriptJob, export: _export,
    proofreadJob: _proofreadJob, proofreadCorrections, narrated: _narrated, outbox: _outbox, unsent: _unsent, ...shown } = track;
  return {
    ...shown,
    export: track.export ? await exportView(deps, track) : undefined,
    transcriptStatus: track.transcriptStatus ?? "NONE",
    cuts: track.cuts ?? [],
    inserts: track.inserts ?? [],
    replacements: track.replacements ?? [],
    proofreadStatus: track.proofreadStatus ?? "NONE",
    corrections: proofreadCorrections ?? 0,
    transcriptRevision: track.transcriptRevision ?? 0,
    bookedEnabled: !!deps.booked,
    publishEnabled: !!deps.publisher,
    /** What the published file would be called, when a post that can name it is linked. */
    publishName: track.post ? publishName(track.post) : undefined,
    transcriptUrl: track.transcriptStatus === "READY"
      ? await deps.storage.presignInline(transcriptKey(track, "words.json"), "application/json") : undefined,
    rawUrl: track.status === "UPLOADING" ? undefined : await deps.storage.presignDownload(rawKey, track.filename, track.contentType),
    enhancedUrl: track.status === "ENHANCED" && enhancedKey
      ? await deps.storage.presignDownload(enhancedKey, enhancedName(track.filename), "audio/flac") : undefined,
  };
}

/** What the web app can tell the user when Booked fails. Booked's 401 must not become ours: the web app signs out on that. */
function bookedError(cause: unknown): HttpResult {
  if (!(cause instanceof BookedError)) throw cause;
  console.error(cause);
  if (cause.kind === "unauthorized") {
    return json(403, { code: "BOOKED_UNAUTHORIZED", message: "Booked doesn't accept this app's sign-in yet. Booked needs this app's client id in its trusted clients." });
  }
  if (cause.kind === "not_found") return error(404, "That post was not found in Booked.");
  return json(502, { code: "BOOKED_UNAVAILABLE", message: "Booked could not be reached. Try again in a moment." });
}

const BOOKED_OFF = "Linking blog posts is not set up (no Booked API URL).";

/** Reads a post from Booked and saves its spoken text for the track, or answers why it cannot be linked. */
async function narratedPost(deps: Deps, event: HttpEvent, track: Track, contentId: string): Promise<LinkedPost | HttpResult> {
  let post;
  try {
    post = await deps.booked!.getPost(event.headers?.authorization ?? "", contentId);
  } catch (cause) {
    return bookedError(cause);
  }
  const script = markdownToScript(post.markdown);
  if (!script) return error(422, "That post has no text to compare the recording with.");
  // The script first, so a track that names a post always has its text.
  await deps.storage.putJson(scriptKey(track), { contentId: post.contentId, script });
  return { contentId: post.contentId, title: post.title, url: post.url, slug: post.slug };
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
      // Started from a blog post: the post is linked before any audio arrives, so the first proofreading uses it.
      const contentId = body?.contentId;
      if (contentId !== undefined && (typeof contentId !== "string" || !contentId || contentId.length > 200)) return error(400, "contentId must be a post id.");
      if (contentId !== undefined && !deps.booked) return error(404, BOOKED_OFF);
      const id = deps.newId();
      const track: Track = {
        userId, trackId: id, filename, contentType, status: "UPLOADING",
        rawKey: `raw/${userId}/${id}/${safeName(filename)}`, createdAt: deps.now(),
      };
      if (contentId !== undefined) {
        const narrated = await narratedPost(deps, event, track, contentId);
        if ("statusCode" in narrated) return narrated;
        track.post = narrated;
      }
      // Booked is told once the audio has landed (see begin), not for an upload that may never arrive.
      await deps.tracks.put(track);
      return json(201, { track: await view(deps, track), upload: await deps.storage.presignUpload(track.rawKey, contentType) });
    }
    case "GET /tracks": {
      const tracks = await deps.tracks.list(userId);
      return json(200, { tracks: await Promise.all(tracks.map((track) => summarize(deps, track))), bookedEnabled: !!deps.booked });
    }
    case "GET /tracks/{trackId}": {
      const track = await deps.tracks.get(userId, trackId);
      if (!track) return error(404, "Track not found.");
      // Anything Booked could not be told earlier goes out first.
      const refreshed = await refreshProofread(deps, await refreshPublication(deps, await refreshExport(deps, await refreshTranscript(deps, await refresh(deps, await begin(deps, await flushNarration(deps, track)))))));
      return json(200, { track: await view(deps, refreshed) });
    }
    case "POST /tracks/{trackId}/uploaded": {
      const track = await deps.tracks.get(userId, trackId);
      if (!track) return error(404, "Track not found.");
      if (track.status === "UPLOADING" && !(await deps.storage.exists(track.rawKey))) return error(409, "The upload has not finished.");
      return json(200, { track: await view(deps, await begin(deps, track)) });
    }
    case "POST /tracks/{trackId}/enhance": {
      const found = await deps.tracks.get(userId, trackId);
      if (!found) return error(404, "Track not found.");
      const track = await refresh(deps, found);
      if (track.status === "ENHANCING") return json(202, { track: await view(deps, track) });
      if (!(await deps.storage.exists(track.rawKey))) return error(409, "The upload has not finished.");
      const { track: updated, started } = await startEnhancement(deps, track);
      if (!started) return error(503, ENHANCER_UNAVAILABLE);
      return json(202, { track: await view(deps, updated) });
    }
    case "POST /tracks/{trackId}/transcribe": {
      const found = await deps.tracks.get(userId, trackId);
      if (!found) return error(404, "Track not found.");
      const track = await refreshTranscript(deps, found);
      if (track.transcriptStatus === "TRANSCRIBING") return json(202, { track: await view(deps, track) });
      if (!(await deps.storage.exists(track.rawKey))) return error(409, "The upload has not finished.");
      const { track: updated, started } = await startTranscription(deps, track);
      if (!started) return error(503, "The transcription service is not available, so this recording could not be transcribed.");
      return json(202, { track: await view(deps, updated) });
    }
    case "PUT /tracks/{trackId}/edits": {
      const track = await deps.tracks.get(userId, trackId);
      if (!track) return error(404, "Track not found.");
      const body = parseBody(event);
      if (!body) return error(400, "The body must be a JSON object with a cuts array.");
      const cuts = parseCuts(body.cuts);
      if (typeof cuts === "string") return error(400, cuts);
      const inserts = parseInserts(body.inserts);
      if (typeof inserts === "string") return error(400, inserts);
      // Missing leaves them as they are: an editor that only knows cuts and pauses must not drop what was re-recorded.
      const replacements = body.replacements === undefined ? undefined : parseReplacements(body.replacements);
      if (typeof replacements === "string") return error(400, replacements);
      const updated = await deps.tracks.patch(track, { cuts, inserts, ...(replacements ? { replacements } : {}) });
      return json(200, { track: await view(deps, updated) });
    }
    case "POST /tracks/{trackId}/export": {
      const found = await deps.tracks.get(userId, trackId);
      if (!found) return error(404, "Track not found.");
      const body = parseBody(event);
      const format = body?.format;
      if (format !== "mp3" && format !== "wav") return error(400, "format must be mp3 or wav.");
      const requested = body?.source;
      if (requested !== undefined && requested !== "enhanced" && requested !== "raw") return error(400, "source must be enhanced or raw.");
      const track = await refreshExport(deps, await refresh(deps, found));
      if (track.export?.status === "RUNNING") return json(202, { track: await view(deps, track) });
      if (!(await deps.storage.exists(track.rawKey))) return error(409, "The upload has not finished.");
      const enhanced = track.status === "ENHANCED" && !!track.enhancedKey;
      const source: ExportSource = requested ?? (enhanced ? "enhanced" : "raw");
      if (source === "enhanced" && !enhanced) return error(409, "The track has not been enhanced.");
      return json(202, { track: await view(deps, await startExport(deps, track, format, source)) });
    }
    case "POST /tracks/{trackId}/publish": {
      if (!deps.publisher) return error(404, "Publishing is not set up for this app.");
      const found = await deps.tracks.get(userId, trackId);
      if (!found) return error(404, "Track not found.");
      const track = await refreshPublication(deps, await refreshExport(deps, await refresh(deps, found)));
      if (track.publication?.status === "PENDING") return json(202, { track: await view(deps, track) });
      if (!track.post) return error(409, "Link the blog post this recording narrates first: the published file is named after it.");
      const name = publishName(track.post);
      if (!name) return error(409, "The linked post has no slug to name the file after. Link the post again.");
      if (!(await deps.storage.exists(track.rawKey))) return error(409, "The upload has not finished.");
      if (track.status === "ENHANCING") return error(409, "Enhancement is still running. Publish when it has finished.");
      const enhanced = track.status === "ENHANCED" && !!track.enhancedKey;
      const source: ExportSource = enhanced ? "enhanced" : "raw";
      const latest = track.export;
      const digest = digestOf(track);
      // An MP3 of the edits as they are now, from the best audio there is, can be published as it is.
      const usable = latest?.format === "mp3" && latest.source === source && latest.cutsDigest === digest;
      if (latest?.status === "RUNNING" && !usable) return error(409, "An export is running. Publish when it has finished.");
      const rendering = usable && latest.status !== "FAILED" ? track : await startExport(deps, track, "mp3", source);
      // Ready already: it is published now. Otherwise the next look at the track publishes it once the export is.
      const requested = await refreshPublication(deps, await requestPublication(deps, rendering, name, track.post, rendering.export!.exportId));
      return json(requested.publication?.status === "PENDING" ? 202 : 200, { track: await view(deps, requested) });
    }
    case "POST /tracks/{trackId}/proofread": {
      const found = await deps.tracks.get(userId, trackId);
      if (!found) return error(404, "Track not found.");
      const track = await refreshProofread(deps, await refreshTranscript(deps, found));
      if (track.transcriptStatus !== "READY") return error(409, "The track has no transcript yet.");
      if (track.proofreadStatus === "RUNNING") return json(202, { track: await view(deps, track) });
      const started = await startProofread(deps, track);
      if (started.error) return error(503, "Proofreading could not be started. Try again.");
      return json(202, { track: await view(deps, started.track) });
    }
    case "DELETE /tracks/{trackId}/proofread": {
      const found = await deps.tracks.get(userId, trackId);
      if (!found) return error(404, "Track not found.");
      const track = await refreshTranscript(deps, found);
      if (track.transcriptStatus !== "READY") return error(409, "The track has no transcript yet.");
      // Status first: a worker still running for this track then finds its job gone and records nothing.
      const updated = await deps.tracks.patch(track, { proofreadStatus: "NONE", proofreadCorrections: 0, ...nextRevision(track) });
      const raw = transcriptKey(track, "words.raw.json");
      if (await deps.storage.exists(raw)) await deps.storage.putJson(transcriptKey(track, "words.json"), await deps.storage.getJson(raw));
      return json(200, { track: await view(deps, updated) });
    }
    case "POST /tracks/{trackId}/proofread/revert": {
      const found = await deps.tracks.get(userId, trackId);
      if (!found) return error(404, "Track not found.");
      const body = parseBody(event);
      if (!body) return error(400, "The body must be a JSON object with an indices array.");
      const track = await refreshProofread(deps, found);
      if (track.transcriptStatus !== "READY" || track.proofreadStatus !== "DONE") return error(409, "There are no proofreading corrections to revert.");
      const key = transcriptKey(track, "words.json");
      const words = wordsOf(await deps.storage.getJson(key));
      const indices = parseIndices(body.indices, words.length);
      if (typeof indices === "string") return error(400, indices);
      const result = revertWords(words, indices);
      if (!result.reverted) return json(200, { track: await view(deps, track) }); // already reverted
      await deps.storage.putJson(key, { words: result.words });
      const updated = await deps.tracks.patch(track, { proofreadCorrections: countCorrections(result.words), ...nextRevision(track) });
      return json(200, { track: await view(deps, updated) });
    }
    case "GET /tracks/{trackId}/offscript": {
      const track = await deps.tracks.get(userId, trackId);
      if (!track) return error(404, "Track not found.");
      if (track.transcriptStatus !== "READY") return error(409, "The track has no transcript yet.");
      if (!track.post) return error(409, "No blog post is linked to this recording.");
      const stored = await readScript(deps, track);
      if (stored?.contentId !== track.post.contentId) return error(409, "The linked post's text is not stored. Link the post again.");
      const words = wordsOf(await deps.storage.getJson(transcriptKey(track, "words.json")));
      return json(200, { offScript: {
        transcriptRevision: track.transcriptRevision ?? 0, contentId: stored.contentId, wordCount: words.length,
        words: findOffScript(words, stored.script),
      } });
    }
    case "GET /tracks/{trackId}/suggestions": {
      const track = await deps.tracks.get(userId, trackId);
      if (!track) return error(404, "Track not found.");
      // Written by the proofreading worker; none until a run has finished, and none after a full revert asks for them again.
      let suggestions: unknown = [];
      if (track.transcriptStatus === "READY" && track.proofreadStatus === "DONE") {
        try {
          const stored = (await deps.storage.getJson(transcriptKey(track, "suggestions.json"))) as { suggestions?: unknown } | undefined;
          if (Array.isArray(stored?.suggestions)) suggestions = stored.suggestions;
        } catch {
          // No file: a run from before suggestions existed.
        }
      }
      return json(200, { transcriptRevision: track.transcriptRevision ?? 0, suggestions });
    }
    case "GET /posts": {
      if (!deps.booked) return error(404, BOOKED_OFF);
      try {
        return json(200, { posts: await deps.booked.listPosts(event.headers?.authorization ?? "") });
      } catch (cause) {
        return bookedError(cause);
      }
    }
    case "GET /posts/{contentId}/script": {
      // What a narrator reads from a post, before any recording exists: the in-app recorder shows it.
      if (!deps.booked) return error(404, BOOKED_OFF);
      const contentId = event.pathParameters?.contentId ?? "";
      if (!contentId || contentId.length > 200) return error(400, "contentId is required.");
      try {
        const post = await deps.booked.getPost(event.headers?.authorization ?? "", contentId);
        return json(200, {
          contentId: post.contentId, title: post.title, script: markdownToScript(post.markdown),
          markdown: markdownForReading(post.markdown, post.title),
        });
      } catch (cause) {
        return bookedError(cause);
      }
    }
    case "PUT /tracks/{trackId}/post": {
      if (!deps.booked) return error(404, BOOKED_OFF);
      const track = await deps.tracks.get(userId, trackId);
      if (!track) return error(404, "Track not found.");
      const contentId = parseBody(event)?.contentId;
      if (typeof contentId !== "string" || !contentId || contentId.length > 200) return error(400, "contentId is required.");
      const narrated = await narratedPost(deps, event, track, contentId);
      if ("statusCode" in narrated) return narrated;
      // A recording narrates one post: the one it was linked to before is told it has lost it.
      const updated = await narrate(deps, track, () => ({ post: narrated }));
      // Proofread again with the post as the guide. A run in progress may have started without it, so it is
      // replaced. With no transcript yet, the run that follows transcription reads the script by itself.
      const linked = await refreshTranscript(deps, updated);
      const result = linked.transcriptStatus === "READY" ? (await startProofread(deps, linked)).track : linked;
      return json(200, { track: await view(deps, result) });
    }
    case "DELETE /tracks/{trackId}/post": {
      const track = await deps.tracks.get(userId, trackId);
      if (!track) return error(404, "Track not found.");
      const updated = await narrate(deps, track, (current) => (current.post ? { post: undefined } : undefined));
      return json(200, { track: await view(deps, updated) });
    }
    default:
      return error(404, "Not found.");
  }
}
