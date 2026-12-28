// The export worker: renders a track's edited audio (and captions, when it has a transcript), uploads
// them and records the result on the track. AWS access goes through WorkerDeps, as in app.ts.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trackActivity, transcriptKey, type Deps, type ExportJob, type ExportSource, type ExportStatus, type Track, type TrackExport } from "./app.js";
import { buildPlanSrt, buildSrt } from "./captions.js";
import { editsDigest, type Replacement } from "./edits.js";
import { RenderRefused, renderFile, targetLoudness, type ReplacementFile } from "./render.js";
import type { Word } from "./transcript.js";

export interface WorkerDeps {
  tracks: {
    get(userId: string, trackId: string): Promise<Track | undefined>;
    /** Writes the export only if the track's export is still this one; a newer one may have replaced it. Returns whether it did. */
    finishExport(track: Track, result: TrackExport): Promise<boolean>;
  };
  storage: {
    download(key: string, path: string): Promise<void>;
    upload(key: string, path: string, contentType: string): Promise<void>;
    getJson(key: string): Promise<unknown>;
    putText(key: string, text: string, contentType: string): Promise<void>;
  };
  activity: Deps["activity"];
}

const CONTENT_TYPES = { mp3: "audio/mpeg", wav: "audio/wav" } as const;

/**
 * Fetches the take selected for each replacement: its enhanced audio for an export of the enhanced recording, so
 * the file sounds the same throughout, or else the audio as recorded. One that is not there comes back without a
 * file, and the render refuses the export with the reason: the old reading must never go out in its place.
 */
async function fetchTakes(deps: WorkerDeps, track: Track, source: ExportSource, replacements: readonly Replacement[], dir: string): Promise<ReplacementFile[]> {
  const files = new Map<string, string>();
  for (const { takeId } of replacements) {
    const take = track.takes?.find((candidate) => candidate.takeId === takeId);
    const key = source === "enhanced" ? take?.enhancedKey : take?.rawKey;
    if (!take || !key || files.has(take.takeId)) continue;
    const file = join(dir, `take-${files.size + 1}`);
    try {
      await deps.storage.download(key, file);
      files.set(take.takeId, file);
    } catch (error) {
      console.error(`Could not fetch take ${take.takeId}`, error);
    }
  }
  return replacements.map((replacement) => ({ ...replacement, file: files.get(replacement.takeId ?? "") }));
}

/** Runs one export. Returns the status it recorded, or undefined if the job was no longer current. */
export async function runExport(deps: WorkerDeps, job: ExportJob, workDir = tmpdir()): Promise<ExportStatus | undefined> {
  const track = await deps.tracks.get(job.userId, job.trackId);
  const current = track?.export;
  if (!track || current?.exportId !== job.exportId || current.status !== "RUNNING") return undefined;

  const dir = await mkdtemp(join(workDir, "export-"));
  try {
    const sourceKey = current.source === "enhanced" ? track.enhancedKey : track.rawKey;
    if (!sourceKey) throw new Error("The track has no enhanced audio.");
    const cuts = track.cuts ?? [];
    const inserts = track.inserts ?? [];
    const replacements = track.replacements ?? [];
    const input = join(dir, "input");
    const output = join(dir, `output.${current.format}`);
    await deps.storage.download(sourceKey, input);
    const plan = await renderFile(input, output, cuts, current.format, {
      inserts, replacements: await fetchTakes(deps, track, current.source, replacements, dir), source: current.source,
      roomTone: true, loudness: targetLoudness, log: (message) => console.warn(message),
    });
    await deps.storage.upload(current.audioKey, output, CONTENT_TYPES[current.format]);

    // READY means words.json has been written. (Asking S3 instead would need list access to the bucket.)
    let captionsKey: string | undefined;
    if (track.transcriptStatus === "READY") {
      const words = ((await deps.storage.getJson(transcriptKey(track, "words.json"))) as { words?: Word[] } | undefined)?.words ?? [];
      const srt = plan ? buildPlanSrt(words, plan) : buildSrt(words, cuts, inserts);
      if (srt) {
        captionsKey = current.audioKey.replace(/\.[^.]+$/, ".srt");
        await deps.storage.putText(captionsKey, srt, "application/x-subrip");
      }
    }
    const saved = await deps.tracks.finishExport(track, { ...current, status: "READY", cutsDigest: editsDigest(cuts, inserts, replacements), ...(captionsKey ? { captionsKey } : {}) });
    // Only when this export became the track's result. A failure to report it is logged and never turns the export into FAILED.
    if (saved) await trackActivity(deps.activity, track.userId, "recording.exported", `${track.trackId}:${current.exportId}`);
    return "READY";
  } catch (error) {
    console.error(error);
    await deps.tracks.finishExport(track, { ...current, status: "FAILED", ...(error instanceof RenderRefused ? { error: error.message } : {}) });
    return "FAILED";
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
