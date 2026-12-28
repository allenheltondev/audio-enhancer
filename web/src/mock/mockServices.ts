// An in-browser stand-in for the API, for `npm run dev:mock`. State lives in memory
// and resets on reload, except saved transcript edits, which are kept in sessionStorage. Enhancement,
// transcription, proofreading and export finish after a short simulated delay; a file whose name
// contains "fail" fails them, to show the error states. Proofreading corrects a few mistakes seeded
// into the sample transcript (see mockProofread.ts), and two more when the track is linked to the
// blog post the sample narrates.
//
// Off-script detection runs the API's own code (api/src/offscript.ts and script.ts, which are pure
// TypeScript) on the mock posts' Markdown, so mock mode shows what the real route would flag. The
// sample has a false start and an ad-lib that are not in its post, and long pauses.
import type { ApiClient, BlogPost, Cut, Edits, Insert, Track, Word } from "../api/types";
import { ApiError, contentTypeOf } from "../api/types";
import { activeInserts, deletedFromCuts, editsDigest, toEditedTime } from "../transcript/cuts";
import { findOffScript } from "../../../api/src/offscript";
import { markdownForReading, markdownToScript } from "../../../api/src/script";
import enhancedUrl from "./sample-enhanced.mp3";
import originalUrl from "./sample-original.mp3";
import { mockProofread, withTranscribeMistakes } from "./mockProofread";
import sampleTranscript from "./sample-transcript.json";

const ENHANCE_MS = 9000;
const TRANSCRIBE_MS = 6000;
const EXPORT_MS = 5000;
const PROOFREAD_MS = 9000;
const TRANSCRIPT_URL = "mock://sample-transcript";
const editsKey = (trackId: string) => `mock.edits.${trackId}`;
/** Where edits were kept before inserts existed: a bare cut list. Still read. */
const oldCutsKey = (trackId: string) => `mock.cuts.${trackId}`;
/** Set this sessionStorage key to make saving edits fail, to see the error state. */
const FAIL_SAVES_KEY = "mock.failSaves";
/** Set this sessionStorage key to make proofreading fail. */
const FAIL_PROOFREAD_KEY = "mock.failProofread";
/** Set this sessionStorage key to make Booked refuse the sign-in, as it does until it trusts this app's client. */
const BOOKED_REFUSES_KEY = "mock.bookedRefuses";
/** Blog posts in the mock's Booked. The first is the one the sample recording narrates. */
const POSTS: BlogPost[] = [
  { contentId: "post-home-studio", title: "How to make a home recording sound like a studio", publishDate: "2026-11-18",
    url: "https://blog.example.com/home-recording-studio-sound" },
  { contentId: "post-draft", title: "Narrating my own blog posts, start to finish", publishDate: null, url: null, status: "draft" },
  { contentId: "post-cost-traps", title: "Serverless cost traps I keep falling into", publishDate: "2026-10-02", url: "https://blog.example.com/serverless-cost-traps" },
  { contentId: "post-weekend", title: "What I learned shipping a side project in a weekend", publishDate: "2026-08-14", url: "https://blog.example.com/weekend-project" },
  { contentId: "post-events", title: "Event-driven architecture without the buzzwords", publishDate: "2026-06-30", url: null },
];
/** Proofreading uses the post's text only for the post the sample narrates; the others do not match it. */
export const SAMPLE_POST = POSTS[0]!.contentId;
/** The posts' Markdown, for off-script detection. The sample's post has neither its false start nor its ad-lib. */
export const POST_MARKDOWN: Record<string, string> = {
  [SAMPLE_POST]: `# How to make a home recording sound like a studio

Welcome back to the show. Today we are talking about how to make a home recording sound like it came from a studio.

The **trick** is not expensive gear.

So what is it, then?

Mostly, it is a quiet room, a steady distance from the [microphone](https://example.com/mics), and a little help from software.

\`\`\`bash
ffmpeg -i take.wav -af loudnorm out.wav
\`\`\`

That sounds easy enough. Let's try it.`,
  "post-cost-traps": "# Serverless cost traps\n\nLogs you never read, retries that multiply and NAT gateways cost more than the functions themselves.",
  "post-weekend": "# Shipping in a weekend\n\nPick one feature, cut everything else and deploy on the first evening.",
  "post-events": "# Event-driven architecture\n\nEvents describe what happened; commands ask for something to happen.",
};
/** What the mock's Transcribe "heard" for every recording. */
const RAW_WORDS: readonly Word[] = withTranscribeMistakes(sampleTranscript.words);
const corrections = (words: readonly Word[]) => words.filter((w) => w.original !== undefined).length;

interface MockTrack extends Track {
  /** When a simulated job finishes (epoch ms). */
  enhanceDoneAt?: number;
  transcribeDoneAt?: number;
  exportDoneAt?: number;
  proofreadDoneAt?: number;
  /** The transcript's current words (words.json), once there is a transcript. */
  words?: Word[];
  /** Audio to use for both sources: an uploaded file's blob URL, or the bundled sample. */
  uploadedUrl?: string;
}

/** What the API stores with an export and compares it by. */
const digestOf = (track: Track) => editsDigest(track.cuts, track.inserts, track.replacements);
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function seed(): MockTrack[] {
  const base = { contentType: "audio/wav", rawUrl: originalUrl, cuts: [], inserts: [], proofreadStatus: "NONE" as const, corrections: 0, transcriptRevision: 0 };
  const proofread = mockProofread(RAW_WORDS);
  const proofreadWithPost = mockProofread(RAW_WORDS, { withScript: true });
  return [
    { ...base, trackId: "t-episode-12", filename: "Episode 12 - Studio at home.wav", status: "ENHANCED", createdAt: minutesAgo(48),
      enhancedUrl, transcriptStatus: "READY", transcriptUrl: TRANSCRIPT_URL,
      words: proofread, proofreadStatus: "DONE", corrections: corrections(proofread), transcriptRevision: 2 },
    // Linked to the post it narrates and proofread with it: its false start and ad-lib show as off-script.
    { ...base, trackId: "t-narrated", filename: "Home studio post - narration.wav", status: "ENHANCED", createdAt: minutesAgo(20),
      enhancedUrl, transcriptStatus: "READY", transcriptUrl: TRANSCRIPT_URL, words: proofreadWithPost, proofreadStatus: "DONE",
      corrections: corrections(proofreadWithPost), transcriptRevision: 2,
      post: { contentId: POSTS[0]!.contentId, title: POSTS[0]!.title, url: POSTS[0]!.url } },
    { ...base, trackId: "t-interview", filename: "Interview raw take.wav", status: "UPLOADED", createdAt: minutesAgo(60 * 26),
      transcriptStatus: "NONE" },
    { ...base, trackId: "t-voiceover", filename: "Voiceover draft 3.m4a", contentType: "audio/x-m4a", status: "ENHANCING",
      createdAt: minutesAgo(3), transcriptStatus: "TRANSCRIBING", enhanceDoneAt: Date.now() + ENHANCE_MS, transcribeDoneAt: Date.now() + TRANSCRIBE_MS },
    { ...base, trackId: "t-fail", filename: "Phone memo (fail).mp3", contentType: "audio/mpeg", status: "FAILED", createdAt: minutesAgo(60 * 24 * 6),
      transcriptStatus: "FAILED" },
  ];
}

export function createMockApi(): ApiClient {
  const tracks = seed();
  for (const track of tracks) Object.assign(track, savedEdits(track.trackId));
  let nextId = 1;

  function find(trackId: string): MockTrack {
    const track = tracks.find((t) => t.trackId === trackId);
    if (!track) throw new ApiError(404, "Track not found.");
    return settle(track);
  }

  /** Finish any simulated job whose time has come, like the real API does when polled. */
  function settle(track: MockTrack): MockTrack {
    const fails = /fail/i.test(track.filename);
    const audio = track.uploadedUrl;
    if (track.status === "ENHANCING" && track.enhanceDoneAt! <= Date.now()) {
      track.status = fails ? "FAILED" : "ENHANCED";
      if (!fails) track.enhancedUrl = audio ?? enhancedUrl;
    }
    if (track.transcriptStatus === "TRANSCRIBING" && track.transcribeDoneAt! <= Date.now()) {
      track.transcriptStatus = fails ? "FAILED" : "READY";
      if (!fails) {
        // Like the API: the words become available and proofreading starts by itself.
        Object.assign(track, { transcriptUrl: TRANSCRIPT_URL, words: structuredClone(RAW_WORDS) as Word[], corrections: 0,
          transcriptRevision: track.transcriptRevision + 1, proofreadStatus: "RUNNING", proofreadDoneAt: Date.now() + PROOFREAD_MS });
      }
    }
    if (track.proofreadStatus === "RUNNING" && track.proofreadDoneAt! <= Date.now()) {
      if (sessionStorage.getItem(FAIL_PROOFREAD_KEY)) track.proofreadStatus = "FAILED";
      else {
        const words = mockProofread(RAW_WORDS, { withScript: track.post?.contentId === SAMPLE_POST });
        Object.assign(track, { words, proofreadStatus: "DONE", corrections: corrections(words), transcriptRevision: track.transcriptRevision + 1 });
      }
    }
    if (track.export?.status === "RUNNING" && track.exportDoneAt! <= Date.now()) {
      track.export = fails ? { ...track.export, status: "FAILED" } : {
        ...track.export, status: "READY",
        audioUrl: track.export.source === "enhanced" ? track.enhancedUrl : track.rawUrl,
        captionsUrl: track.transcriptStatus === "READY" ? sampleCaptionsUrl(track.words ?? [], track.cuts, track.inserts) : undefined,
      };
    }
    if (track.publication?.status === "PENDING" && track.export?.status !== "RUNNING") {
      track.publication = track.export?.status === "READY" ? published(track) : { ...track.publication, status: "FAILED", error: "The export failed. Trying again often works." };
    }
    return track;
  }

  const nameOf = (track: MockTrack) => (track.post?.url ? `${new URL(track.post.url).pathname.split("/").filter(Boolean).pop()?.replaceAll("-", "_")}.mp3` : undefined);
  const published = (track: MockTrack) => ({ status: "DONE" as const, name: nameOf(track)!, url: `https://my-public-bucket.s3.amazonaws.com/${nameOf(track)}`,
    publishedAt: new Date().toISOString(), cutsDigest: track.export!.cutsDigest });

  const view = (track: MockTrack): Track => {
    const { enhanceDoneAt: _e, transcribeDoneAt: _t, exportDoneAt: _x, proofreadDoneAt: _p, uploadedUrl: _u, words: _w, ...shown } = track;
    return { ...shown, cuts: [...shown.cuts], inserts: [...shown.inserts], export: shown.export && { ...shown.export }, post: shown.post && { ...shown.post }, bookedEnabled: true,
      publishEnabled: true, publishName: nameOf(track), publication: shown.publication && { ...shown.publication } };
  };

  const refuses = () => {
    if (sessionStorage.getItem(BOOKED_REFUSES_KEY)) {
      throw new ApiError(403, "Booked doesn't accept this app's sign-in yet. Booked needs this app's client id in its trusted clients.");
    }
  };

  return {
    async listTracks() {
      await wait(250);
      const list = [...tracks].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map((track) => {
          const duration = track.words?.at(-1)?.end;
          const removed = track.cuts.reduce((sum, cut) => sum + cut.end - cut.start, 0);
          const added = activeInserts(track.cuts, track.inserts).reduce((sum, insert) => sum + insert.duration, 0);
          return {
            trackId: track.trackId, filename: track.filename, status: track.status, createdAt: track.createdAt,
            transcriptStatus: track.transcriptStatus, proofreadStatus: track.proofreadStatus, postTitle: track.post?.title,
            duration, editedDuration: duration === undefined ? undefined : Math.max(0, duration - removed + added),
            edited: track.cuts.length + track.inserts.length + (track.replacements?.length ?? 0) > 0, exportStatus: track.export?.status,
            exportCurrent: track.export?.status === "READY" && track.export.cutsDigest === digestOf(track),
            publishStatus: track.publication?.status,
            publishCurrent: track.publication?.status === "DONE" && track.publication.cutsDigest === digestOf(track),
          };
        });
      return { tracks: list, bookedEnabled: true };
    },
    async getTrack(trackId) {
      await wait(150);
      return view(find(trackId));
    },
    async uploadTrack(file, onProgress, contentId) {
      await wait(200);
      const post = POSTS.find((p) => p.contentId === contentId);
      if (contentId) refuses();
      if (contentId && !post) throw new ApiError(404, "That post was not found in Booked.");
      const track: MockTrack = {
        trackId: `t-upload-${nextId++}`, filename: file.name, contentType: contentTypeOf(file) ?? file.type,
        status: "UPLOADING", createdAt: new Date().toISOString(), transcriptStatus: "NONE", cuts: [], inserts: [],
        proofreadStatus: "NONE", corrections: 0, transcriptRevision: 0,
      };
      if (post) track.post = { contentId: post.contentId, title: post.title, url: post.url };
      tracks.push(track);
      // Pretend to upload at a rate that makes progress visible for small files too.
      const steps = 20;
      for (let i = 1; i <= steps; i++) {
        await wait(Math.min(120, 30 + file.size / 2e6));
        onProgress(i / steps);
      }
      track.uploadedUrl = URL.createObjectURL(file);
      track.rawUrl = track.uploadedUrl;
      // As in the API: once the file has arrived, enhancement and transcription start by themselves.
      Object.assign(track, { status: "ENHANCING", enhanceDoneAt: Date.now() + ENHANCE_MS,
        transcriptStatus: "TRANSCRIBING", transcribeDoneAt: Date.now() + TRANSCRIBE_MS });
      return view(track);
    },
    async enhance(trackId) {
      await wait(300);
      const track = find(trackId);
      if (!track.rawUrl) throw new ApiError(409, "The upload has not finished.");
      if (track.status !== "ENHANCING") Object.assign(track, { status: "ENHANCING", enhancedUrl: undefined, enhanceDoneAt: Date.now() + ENHANCE_MS });
      return view(track);
    },
    async transcribe(trackId) {
      await wait(300);
      const track = find(trackId);
      if (!track.rawUrl) throw new ApiError(409, "The upload has not finished.");
      if (track.transcriptStatus !== "TRANSCRIBING") {
        Object.assign(track, { transcriptStatus: "TRANSCRIBING", transcriptUrl: undefined, transcribeDoneAt: Date.now() + TRANSCRIBE_MS });
      }
      return view(track);
    },
    async getTranscript(track) {
      await wait(200);
      const words = tracks.find((t) => t.trackId === track.trackId)?.words;
      if (track.transcriptUrl !== TRANSCRIPT_URL || !words) throw new ApiError(404, "The transcript is not ready.");
      // Uploaded files get the sample's transcript too: there is no recognizer in mock mode.
      return { words: structuredClone(words) };
    },
    async saveEdits(trackId, { cuts, inserts }) {
      await wait(300);
      if (sessionStorage.getItem(FAIL_SAVES_KEY)) throw new ApiError(500, "Internal error.");
      const track = find(trackId);
      track.cuts = cuts.map(({ start, end }) => ({ start, end }));
      track.inserts = inserts.map(({ at, duration }) => ({ at, duration }));
      sessionStorage.setItem(editsKey(trackId), JSON.stringify({ cuts: track.cuts, inserts: track.inserts }));
      return view(track);
    },
    async getSuggestions(trackId) {
      await wait(300);
      const track = find(trackId);
      const raw = RAW_WORDS as Word[];
      // What the model would find in the sample: a false start ("The trick is not,") and an aside ("Hold on, ... real quick.").
      const suggestions = track.proofreadStatus === "DONE" && track.words ? [
        { start: raw[23]!.start, end: raw[26]!.end, kind: "false_start" as const, reason: "Restarts the sentence" },
        { start: raw[33]!.start, end: raw[41]!.end, kind: "aside" as const, reason: "Talking about the recording, not to the listener" },
      ] : [];
      return { transcriptRevision: track.transcriptRevision, suggestions };
    },
    async getOffScript(trackId) {
      await wait(250);
      const track = find(trackId);
      if (track.transcriptStatus !== "READY" || !track.words) throw new ApiError(409, "The track has no transcript yet.");
      if (!track.post) throw new ApiError(409, "No blog post is linked to this recording.");
      const script = markdownToScript(POST_MARKDOWN[track.post.contentId] ?? "");
      return { transcriptRevision: track.transcriptRevision, contentId: track.post.contentId, wordCount: track.words.length,
        words: findOffScript(track.words, script) };
    },
    async publish(trackId) {
      await wait(300);
      const track = find(trackId);
      if (track.publication?.status === "PENDING") return view(track);
      if (!track.post) throw new ApiError(409, "Link the blog post this recording narrates first: the published file is named after it.");
      const name = nameOf(track);
      if (!name) throw new ApiError(409, "The linked post has no slug to name the file after. Link the post again.");
      const source = track.status === "ENHANCED" ? "enhanced" as const : "raw" as const;
      const digest = digestOf(track);
      if (track.export?.status === "READY" && track.export.format === "mp3" && track.export.source === source && track.export.cutsDigest === digest) {
        track.publication = published(track);
        return view(track);
      }
      track.export = { status: "RUNNING", format: "mp3", source, startedAt: new Date().toISOString(), cutsDigest: digest };
      track.exportDoneAt = Date.now() + EXPORT_MS;
      track.publication = { status: "PENDING", name };
      return view(track);
    },
    async startExport(trackId, { format, source }) {
      await wait(300);
      const track = find(trackId);
      if (track.export?.status === "RUNNING") return view(track);
      if (!track.rawUrl) throw new ApiError(409, "The upload has not finished.");
      const enhanced = track.status === "ENHANCED";
      const chosen = source ?? (enhanced ? "enhanced" : "raw");
      if (chosen === "enhanced" && !enhanced) throw new ApiError(409, "The track has not been enhanced.");
      track.export = { status: "RUNNING", format, source: chosen, startedAt: new Date().toISOString(), cutsDigest: digestOf(track) };
      track.exportDoneAt = Date.now() + EXPORT_MS;
      return view(track);
    },
    async proofread(trackId) {
      await wait(300);
      const track = find(trackId);
      if (track.transcriptStatus !== "READY") throw new ApiError(409, "The track has no transcript yet.");
      if (track.proofreadStatus !== "RUNNING") Object.assign(track, { proofreadStatus: "RUNNING", proofreadDoneAt: Date.now() + PROOFREAD_MS });
      return view(track);
    },
    async revertProofread(trackId) {
      await wait(300);
      const track = find(trackId);
      if (track.transcriptStatus !== "READY") throw new ApiError(409, "The track has no transcript yet.");
      Object.assign(track, { words: structuredClone(RAW_WORDS) as Word[], proofreadStatus: "NONE", corrections: 0,
        transcriptRevision: track.transcriptRevision + 1 });
      return view(track);
    },
    async revertCorrections(trackId, indices) {
      await wait(300);
      const track = find(trackId);
      if (track.proofreadStatus !== "DONE" || !track.words) throw new ApiError(409, "There are no proofreading corrections to revert.");
      const words = track.words;
      if (!indices.length || indices.some((i) => !Number.isInteger(i) || i < 0 || i >= words.length)) throw new ApiError(400, "Invalid word index.");
      let changed = false;
      track.words = words.map((word, i) => {
        if (!indices.includes(i) || word.original === undefined) return word;
        changed = true;
        const { original, ...rest } = word;
        return { ...rest, text: original };
      });
      if (changed) Object.assign(track, { corrections: corrections(track.words), transcriptRevision: track.transcriptRevision + 1 });
      return view(track);
    },
    async getPostScript(contentId) {
      await wait(250);
      refuses();
      const post = POSTS.find((p) => p.contentId === contentId);
      if (!post) throw new ApiError(404, "That post was not found in Booked.");
      const markdown = POST_MARKDOWN[contentId] ?? `# ${post.title}\n\nThis sample post has no text in mock mode.`;
      return { contentId, title: post.title, script: markdownToScript(markdown), markdown: markdownForReading(markdown, post.title) };
    },
    async listPosts() {
      await wait(400);
      refuses();
      return POSTS.map((post) => ({ ...post }));
    },
    async linkPost(trackId, contentId) {
      await wait(400);
      refuses();
      const track = find(trackId);
      const post = POSTS.find((p) => p.contentId === contentId);
      if (!post) throw new ApiError(404, "That post was not found in Booked.");
      track.post = { contentId: post.contentId, title: post.title, url: post.url };
      if (track.words) Object.assign(track, { proofreadStatus: "RUNNING", proofreadDoneAt: Date.now() + PROOFREAD_MS });
      return view(track);
    },
    async unlinkPost(trackId) {
      await wait(200);
      const track = find(trackId);
      track.post = undefined;
      return view(track);
    },
  };
}

/** Saved edits from sessionStorage, in today's shape or the older bare cut list. */
function savedEdits(trackId: string): Edits {
  const saved = JSON.parse(sessionStorage.getItem(editsKey(trackId)) ?? sessionStorage.getItem(oldCutsKey(trackId)) ?? "[]") as Cut[] | Partial<Edits>;
  return Array.isArray(saved) ? { cuts: saved, inserts: [] } : { cuts: saved.cuts ?? [], inserts: saved.inserts ?? [] };
}

/** A small .srt of the transcript's kept words, eight to a cue (the real worker groups them more carefully). */
function sampleCaptionsUrl(words: readonly Word[], cuts: readonly Cut[], inserts: readonly Insert[]): string {
  const deleted = deletedFromCuts(words, cuts);
  const kept = words.filter((_, i) => !deleted.has(i));
  const added = activeInserts(cuts, inserts);
  const time = (seconds: number) => new Date(Math.round(toEditedTime(cuts, seconds, added) * 1000)).toISOString().slice(11, 23).replace(".", ",");
  const cues: string[] = [];
  for (let i = 0; i < kept.length; i += 8) {
    const group = kept.slice(i, i + 8);
    cues.push(`${cues.length + 1}\n${time(group[0]!.start)} --> ${time(group[group.length - 1]!.end)}\n${group.map((w) => w.text).join(" ")}\n`);
  }
  return URL.createObjectURL(new Blob([cues.join("\n")], { type: "application/x-subrip" }));
}
