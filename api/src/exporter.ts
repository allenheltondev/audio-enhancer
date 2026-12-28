// The export worker: renders a track's edited audio (and captions, when it has a transcript), uploads
// them and records the result on the track. AWS access goes through WorkerDeps, as in app.ts.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trackActivity, trackDigest, transcriptKey, type Deps, type ExportJob, type ExportSource, type ExportStatus, type Track, type TrackExport } from "./app.js";
import { buildSrt } from "./captions.js";
import { RenderRefused, renderFile, targetLoudness, type TakeFile } from "./render.js";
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
 * The track's replacements with their selected takes' audio in `dir`: the enhanced version for an enhanced export, the
 * upload for a raw one, so the file never mixes the two. A take without that audio gets no file, which the render refuses.
 */
async function takeFiles(deps: WorkerDeps, track: Track, source: ExportSource, dir: string): Promise<TakeFile[]> {
  const files = new Map<string, string | undefined>();
  for (const { takeId } of track.replacements ?? []) {
    const take = track.takes?.find((t) => t.takeId === takeId);
    const key = source === "enhanced" ? take?.enhancedKey : take?.rawKey;
    if (!take || !key || files.has(take.takeId)) continue;
    const path = join(dir, `take-${files.size}`);
    try {
      await deps.storage.download(key, path);
      files.set(take.takeId, path);
    } catch (error) {
      console.error(`Could not download take ${take.takeId}`, error);
      files.set(take.takeId, undefined);
    }
  }
  return (track.replacements ?? []).map((replacement) => ({ ...replacement, path: files.get(replacement.takeId ?? "") }));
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
    const input = join(dir, "input");
    const output = join(dir, `output.${current.format}`);
    await deps.storage.download(sourceKey, input);
    const replaced = await renderFile(input, output, cuts, current.format, {
      inserts, replacements: await takeFiles(deps, track, current.source, dir), source: current.source,
      roomTone: true, loudness: targetLoudness, log: (message) => console.warn(message),
    });
    await deps.storage.upload(current.audioKey, output, CONTENT_TYPES[current.format]);

    // READY means words.json has been written. (Asking S3 instead would need list access to the bucket.)
    let captionsKey: string | undefined;
    if (track.transcriptStatus === "READY") {
      const words = ((await deps.storage.getJson(transcriptKey(track, "words.json"))) as { words?: Word[] } | undefined)?.words ?? [];
      const srt = buildSrt(words, cuts, inserts, replaced);
      if (srt) {
        captionsKey = current.audioKey.replace(/\.[^.]+$/, ".srt");
        await deps.storage.putText(captionsKey, srt, "application/x-subrip");
      }
    }
    const saved = await deps.tracks.finishExport(track, { ...current, status: "READY", cutsDigest: trackDigest(track), ...(captionsKey ? { captionsKey } : {}) });
    // Only when this export became the track's result. A failure to report it is logged and never turns the export into FAILED.
    if (saved) await trackActivity(deps.activity, track.userId, "recording.exported", `${track.trackId}:${current.exportId}`);
    return "READY";
  } catch (error) {
    console.error(error);
    // A refusal says what to change. Anything else means nothing to the user, and may well work the next time.
    await deps.tracks.finishExport(track, { ...current, status: "FAILED", ...(error instanceof RenderRefused ? { error: error.message } : {}) });
    return "FAILED";
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
