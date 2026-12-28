// The API's shapes and the one interface the UI talks to. Real and mock clients implement it.

/** UPLOADING until the file has arrived; UPLOADED only on a track whose enhancement has not been started. */
export type TrackStatus = "UPLOADING" | "UPLOADED" | "ENHANCING" | "ENHANCED" | "FAILED";
export type TranscriptStatus = "NONE" | "TRANSCRIBING" | "READY" | "FAILED";
export type ProofreadStatus = "NONE" | "RUNNING" | "DONE" | "FAILED";

interface TrackBase {
  trackId: string;
  filename: string;
  status: TrackStatus;
  createdAt: string;
}

/** One row of the recordings list: where the recording stands and how long it is. */
export interface TrackSummary extends TrackBase {
  transcriptStatus?: TranscriptStatus;
  proofreadStatus?: ProofreadStatus;
  /** The linked blog post's title, if any. */
  postTitle?: string;
  /** Seconds, known once the recording is transcribed. */
  duration?: number;
  /** Seconds once the cuts and added pauses are applied. */
  editedDuration?: number;
  edited?: boolean;
  exportStatus?: "RUNNING" | "READY" | "FAILED";
  /** Whether the latest export has the edits as they are now. */
  exportCurrent?: boolean;
  publishStatus?: Publication["status"];
  /** Whether the published file has the edits as they are now. */
  publishCurrent?: boolean;
}

/** Publishing the finished narration to the public bucket, named after the linked post. */
export interface Publication {
  /** PENDING: the MP3 is being rendered; it is published when that finishes. */
  status: "PENDING" | "DONE" | "FAILED";
  name: string;
  url?: string;
  publishedAt?: string;
  /** editsDigest of the edits in the published file. */
  cutsDigest?: string;
  error?: string;
}

export interface Track extends TrackBase {
  contentType: string;
  /** Presigned, expires after ~15 minutes. Present once the upload has finished. */
  rawUrl?: string;
  /** Presigned, expires after ~15 minutes. Present once status is ENHANCED. */
  enhancedUrl?: string;
  /** Why status is FAILED when enhancement could not even be started. */
  enhanceError?: string;
  transcriptStatus: TranscriptStatus;
  transcriptUrl?: string;
  /** Ranges of the original audio removed by editing the transcript. Empty when unedited. */
  cuts: Cut[];
  /** Silences added by editing the transcript. Empty when none. */
  inserts: Insert[];
  /** Passages a take plays in place of. Missing on recordings without any. */
  replacements?: Replacement[];
  /** The takes recorded for them, selected or not. */
  takes?: Take[];
  /** The latest export of the edited audio, if any. */
  export?: TrackExport;
  /** Proofreading of the transcript, which starts by itself once the transcript is READY. */
  proofreadStatus: ProofreadStatus;
  proofreadError?: string;
  /** Words the proofreading changed (and that are not reverted). */
  corrections: number;
  /** Changes whenever the transcript's words are rewritten (proofreading finished, reverts): fetch them again. */
  transcriptRevision: number;
  /** Whether blog posts can be linked (the API is connected to Booked). */
  bookedEnabled?: boolean;
  /** The blog post this recording narrates; proofreading checks the transcript against its text. */
  post?: LinkedPost;
  /** Whether the API has a public bucket to publish finished narrations to. */
  publishEnabled?: boolean;
  /** What the published file would be called (the linked post's slug with underscores for hyphens, as MP3), when a post can name it. */
  publishName?: string;
  publication?: Publication;
}

export interface LinkedPost {
  contentId: string;
  title: string;
  url: string | null;
}

export interface PostScript {
  contentId: string;
  title: string;
  /** The post as plain spoken text, paragraphs separated by blank lines. */
  script: string;
  /** The post as Markdown to render: Hugo shortcodes removed, the title heading dropped. */
  markdown?: string;
}

/** A blog post in Booked: a draft, a scheduled post or a published one. */
export interface BlogPost extends LinkedPost {
  /** YYYY-MM-DD */
  publishDate: string | null;
  status?: "draft" | "scheduled" | "published";
}

export type ExportFormat = "mp3" | "wav";
export type ExportSource = "enhanced" | "raw";

export interface TrackExport {
  status: "RUNNING" | "READY" | "FAILED";
  format: ExportFormat;
  source: ExportSource;
  startedAt: string;
  /** editsDigest() of the edits the export renders; compare with the current one to see if it is out of date. */
  cutsDigest: string;
  /** Why it FAILED, when the edits themselves could not be rendered. */
  error?: string;
  /** Presigned downloads, present once READY. Captions only when the track had a transcript. */
  audioUrl?: string;
  captionsUrl?: string;
}

/** A removed range of the original audio, in seconds. Cut lists are sorted and non-overlapping. */
export interface Cut {
  start: number;
  end: number;
}

/**
 * Silence added at a point of the original audio (seconds), before the word that starts there.
 * Insert lists are sorted by `at`. One strictly inside a cut is ignored.
 */
export interface Insert {
  at: number;
  duration: number;
}

/**
 * A passage of the original audio that part of a take plays in place of (punch and roll). `original` is in seconds of
 * the original audio and `trim` in seconds of the take. They need not be equally long: what follows moves.
 */
export interface Replacement {
  id: string;
  /** The selected take. Missing while there is none. */
  takeId?: string;
  original: { start: number; end: number };
  trim: { start: number; end: number };
  /** Level change of the take in dB. Missing means 0. */
  gainDb?: number;
  /** Fades at the take's ends, in seconds. Missing means 0. */
  fadeInSeconds?: number;
  fadeOutSeconds?: number;
}

/** A recording made to replace a passage. */
export interface Take {
  takeId: string;
  /** Length in seconds, when known. */
  duration?: number;
  /** Whether there is an enhanced version of it, which an enhanced export needs. */
  enhanced: boolean;
}

/** What the transcript editor saves. */
export interface Edits {
  cuts: Cut[];
  inserts: Insert[];
}

/**
 * Words of the transcript that do not line up with the linked post's text: ad-libs, false starts and
 * all but the last take of a passage read more than once.
 */
/** A stretch proofreading suggests cutting (a false start, an earlier take, a stumble), by time. */
export interface Suggestion {
  start: number;
  end: number;
  kind: "false_start" | "retake" | "stumble" | "aside" | "filler";
  reason: string;
}

export interface OffScript {
  /** The transcript revision and post these indices are for. */
  transcriptRevision: number;
  contentId: string;
  /** How many words the transcript had; the indices are only good for a transcript this long. */
  wordCount: number;
  /** Indices into the transcript's words, ascending. */
  words: number[];
}

/** One recognized word. Times are in seconds; punctuation is attached to the text. */
export interface Word {
  text: string;
  start: number;
  end: number;
  confidence?: number;
  speaker?: string;
  /** Present only on words proofreading corrected: what Transcribe heard (a merged word's texts joined by spaces). */
  original?: string;
}

export interface Transcript {
  words: Word[];
}

export interface ApiClient {
  /** The recordings, newest first, and whether blog posts can be linked (the API is connected to Booked). */
  listTracks(): Promise<{ tracks: TrackSummary[]; bookedEnabled: boolean }>;
  getTrack(trackId: string): Promise<Track>;
  /** Creates the track and uploads the file, reporting progress as a 0-1 fraction. With a post id, the track starts linked to that post. */
  uploadTrack(file: File, onProgress: (fraction: number) => void, contentId?: string): Promise<Track>;
  enhance(trackId: string): Promise<Track>;
  /** Publishes the edited recording as a public MP3 named after the linked post, rendering it first when needed. */
  publish(trackId: string): Promise<Track>;
  transcribe(trackId: string): Promise<Track>;
  getTranscript(track: Track): Promise<Transcript>;
  /** Replaces the track's edits (cuts and inserts). */
  saveEdits(trackId: string, edits: Edits): Promise<Track>;
  /** The words that do not follow the linked post. Only for a track with a READY transcript and a linked post. */
  getOffScript(trackId: string): Promise<OffScript>;
  /** Starts rendering the saved edits to a file. The source defaults to the enhanced audio when there is some. */
  startExport(trackId: string, options: { format: ExportFormat; source?: ExportSource }): Promise<Track>;
  /** Proofreads the transcript again, from Transcribe's words. */
  proofread(trackId: string): Promise<Track>;
  /** Undoes all proofreading: the transcript goes back to Transcribe's words. */
  revertProofread(trackId: string): Promise<Track>;
  /** Puts back what Transcribe heard for the given corrected words. Word indices do not change. */
  revertCorrections(trackId: string, indices: number[]): Promise<Track>;
  /** Blog posts in Booked that are not archived, drafts included, newest first. */
  listPosts(): Promise<BlogPost[]>;
  /** What a narrator reads from a post: its text without code, images and markup, paragraphs separated by blank lines. */
  getPostScript(contentId: string): Promise<PostScript>;
  /** Suggested cuts from the last finished proofreading run; none before one finishes. */
  getSuggestions(trackId: string): Promise<{ transcriptRevision: number; suggestions: Suggestion[] }>;
  /** Links the blog post the recording narrates. Does not proofread again by itself. */
  linkPost(trackId: string, contentId: string): Promise<Track>;
  unlinkPost(trackId: string): Promise<Track>;
}

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "ApiError";
  }
}

export const CONTENT_TYPES = ["audio/wav", "audio/x-wav", "audio/mpeg", "audio/mp4", "audio/x-m4a", "audio/flac"];
export const MAX_UPLOAD_BYTES = 1024 ** 3;

const BY_EXTENSION: Record<string, string> = {
  wav: "audio/wav", mp3: "audio/mpeg", m4a: "audio/x-m4a", mp4: "audio/mp4", flac: "audio/flac",
};

/** Browsers report audio types inconsistently (or not at all), so fall back to the extension. */
export function contentTypeOf(file: { name: string; type: string }): string | undefined {
  if (CONTENT_TYPES.includes(file.type)) return file.type;
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  return BY_EXTENSION[ext];
}

/** Why a file can't be uploaded, or undefined if it can. */
export function uploadProblem(file: { name: string; type: string; size: number }): string | undefined {
  if (!contentTypeOf(file)) return `${file.name} is not a supported format. Use WAV, MP3, M4A or FLAC.`;
  if (file.size === 0) return `${file.name} is empty.`;
  if (file.size > MAX_UPLOAD_BYTES) return `${file.name} is larger than 1 GB.`;
  return undefined;
}
