// The proofreading worker: proofreads a track's untouched Transcribe words and writes the result to
// words.json, the file the editor and captions read. It then asks for edit suggestions (false starts,
// retakes, stumbles) on the proofread words and writes them to suggestions.json for the editor's panel. AWS access goes through ProofreadDeps, as in app.ts.

import { scriptKey, transcriptKey, type ProofreadJob, type Track } from "./app.js";
import { deletedFromCuts } from "./edits.js";
import { proofread, type Model, type ProofreadOptions } from "./proofread.js";
import { suggestEdits, type Suggestion } from "./suggest.js";
import type { Transcript } from "./transcript.js";

export interface ProofreadDeps {
  tracks: {
    get(userId: string, trackId: string): Promise<Track | undefined>;
    /**
     * Records the outcome only if the track's proofreading is still this job and RUNNING (a revert
     * or a newer run may have replaced it). DONE also bumps transcriptRevision. Returns whether it applied.
     */
    finish(track: Track, jobId: string, outcome: { status: "DONE"; corrections: number } | { status: "FAILED"; error: string }): Promise<boolean>;
  };
  storage: {
    getJson(key: string): Promise<unknown>;
    putJson(key: string, value: unknown): Promise<void>;
  };
  model: Model;
}

const wordsOf = (value: unknown) => (value as Partial<Transcript> | undefined)?.words ?? [];

/** The linked post's text, or undefined (no post, or its script is missing or for another post): proofreading then works without it. */
async function readScript(deps: ProofreadDeps, track: Track): Promise<string | undefined> {
  if (!track.post) return undefined;
  try {
    const stored = (await deps.storage.getJson(scriptKey(track))) as { contentId?: unknown; script?: unknown } | undefined;
    if (stored?.contentId === track.post.contentId && typeof stored.script === "string" && stored.script) return stored.script;
    console.log("The linked post's script does not match the track; proofreading without it");
  } catch (error) {
    console.error("Could not read the linked post's script; proofreading without it", error);
  }
  return undefined;
}

/** Why a run failed, short enough to show on the track: the model service's own message says what to fix. */
function reason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, " ").trim().slice(0, 400) || "Unknown error";
}

/** Runs one job. Returns the status it recorded, or undefined if the job was not (or no longer) current. */
export async function runProofread(deps: ProofreadDeps, job: ProofreadJob, options: ProofreadOptions = {}): Promise<"DONE" | "FAILED" | undefined> {
  const track = await deps.tracks.get(job.userId, job.trackId);
  if (!track || track.proofreadJob !== job.jobId || track.proofreadStatus !== "RUNNING") return undefined;

  let result;
  let raw;
  let script: string | undefined;
  try {
    // Always from the untouched words, so running again never compounds earlier corrections.
    raw = wordsOf(await deps.storage.getJson(transcriptKey(track, "words.raw.json")));
    result = await proofread(raw, deps.model, { log: (message, detail) => console.log(message, detail ?? ""), ...options,
      deleted: deletedFromCuts(raw, track.cuts ?? []), script: (script = await readScript(deps, track)) });
  } catch (error) {
    console.error(error);
    return (await deps.tracks.finish(track, job.jobId, { status: "FAILED", error: reason(error) })) ? "FAILED" : undefined;
  }

  // The words go first, so whoever sees DONE can already read them. If the job turns out to have been
  // replaced meanwhile, put back what the track now says words.json should hold.
  const wordsKey = transcriptKey(track, "words.json");
  await deps.storage.putJson(wordsKey, { words: result.words });
  // Suggestions are a bonus on top of the corrections: if they fail, the earlier ones (if any) go, and the run still succeeds.
  let suggestions: Suggestion[] = [];
  try {
    suggestions = await suggestEdits(result.words, deps.model, { log: (message, detail) => console.log(message, detail ?? ""), script,
      ...(options.concurrency ? { concurrency: options.concurrency } : {}) });
  } catch (error) {
    console.error("Edit suggestions failed", error);
  }
  await deps.storage.putJson(transcriptKey(track, "suggestions.json"), { suggestions });
  if (await deps.tracks.finish(track, job.jobId, { status: "DONE", corrections: result.corrections })) return "DONE";
  const now = await deps.tracks.get(job.userId, job.trackId);
  if (now?.proofreadStatus === "NONE" || now?.proofreadStatus === undefined) await deps.storage.putJson(wordsKey, { words: raw });
  return undefined; // RUNNING again: that newer job writes its own result.
}
