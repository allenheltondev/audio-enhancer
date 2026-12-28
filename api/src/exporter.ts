// The export worker: renders a track's edited audio (and captions, when it has a transcript), uploads
// them and records the result on the track. AWS access goes through WorkerDeps, as in app.ts.
//
// A track with re-recorded passages is rendered from a plan (renderPlan.ts), made here because only here is it
// known what can be played: the recording and the takes are decoded first, and the plan goes by how long they
// turn out to be. A passage that cannot be played fails the export with the reason; it never goes out
// with the old audio, or a hole, in its place. A track without any is rendered as it was before they existed.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digestOf, takeKey, trackActivity, transcriptKey, type Deps, type ExportJob, type ExportStatus, type Track, type TrackExport } from "./app.js";
import { buildPlanSrt, buildSrt } from "./captions.js";
import { decodeTake, measureRecording, renderFile, renderPlan, targetLoudness, type DecodedTake, type Recording } from "./render.js";
import { END_SLACK_SECONDS, endingWithin, planReplacementRender, type RenderPlan, type Replacement } from "./renderPlan.js";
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

/** The export cannot be made until the user changes something. The message says what, and is kept on the export. */
class ExportRefused extends Error {}

/** What S3 answers when an object is not there: to a role that may not list the bucket it only says access is denied. */
const isMissing = (error: unknown) => error instanceof Error && ["NoSuchKey", "NotFound", "AccessDenied"].includes(error.name);

interface PlannedExport { plan: RenderPlan; recording: Recording; takes: Map<string, DecodedTake> }

/** Fetches and decodes the takes a track's re-recorded passages play, and plans the export with them. */
async function planExport(deps: WorkerDeps, track: Track, current: TrackExport, replacements: readonly Replacement[], input: string, dir: string): Promise<PlannedExport> {
  const recording = await measureRecording(input);
  const durationSeconds = recording.frames / recording.sampleRate;
  const takes = new Map<string, DecodedTake>();
  for (const [n, takeId] of [...new Set(replacements.map((replacement) => replacement.takeId))].entries()) {
    if (!takeId) continue;
    const file = join(dir, `take-${n}`);
    // A take that is not there or is not audio is left out, and the plan refuses the passages that need it. Any other
    // trouble getting it is not the take's: the export just fails, and trying again can work.
    try {
      await deps.storage.download(takeKey(track, takeId), file);
    } catch (error) {
      if (!isMissing(error)) throw error;
      console.error(`Take ${takeId} is missing`, error);
      continue;
    }
    try {
      const lastUsed = Math.max(...replacements.filter((replacement) => replacement.takeId === takeId).map(({ trim }) => trim.end));
      takes.set(takeId, await decodeTake(file, `${file}.pcm`, lastUsed + END_SLACK_SECONDS, recording));
    } catch (error) {
      console.error(`Take ${takeId} cannot be decoded`, error);
    }
    await rm(file, { force: true });
  }

  const plan = planReplacementRender({
    durationSeconds, sampleRate: recording.sampleRate, channels: recording.channels, format: current.format, source: current.source,
    cuts: track.cuts, inserts: track.inserts,
    replacements: replacements.map((replacement) => {
      const takeDurationSeconds = (takes.get(replacement.takeId ?? "")?.frames ?? 0) / recording.sampleRate;
      return { ...replacement, takeDurationSeconds, original: endingWithin(replacement.original, durationSeconds), trim: endingWithin(replacement.trim, takeDurationSeconds) };
    }),
  });
  if (!plan.ok) throw new ExportRefused(plan.message);
  return { plan, recording, takes };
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
    const finish = { roomTone: true, loudness: targetLoudness, log: (message: string) => console.warn(message) };
    const planned = replacements.length ? await planExport(deps, track, current, replacements, input, dir) : undefined;
    if (planned) await renderPlan(input, output, planned.plan, planned.recording, planned.takes, finish);
    else await renderFile(input, output, cuts, current.format, { inserts, ...finish });
    await deps.storage.upload(current.audioKey, output, CONTENT_TYPES[current.format]);

    // READY means words.json has been written. (Asking S3 instead would need list access to the bucket.)
    let captionsKey: string | undefined;
    if (track.transcriptStatus === "READY") {
      const words = ((await deps.storage.getJson(transcriptKey(track, "words.json"))) as { words?: Word[] } | undefined)?.words ?? [];
      const srt = planned ? buildPlanSrt(words, planned.plan, replacements) : buildSrt(words, cuts, inserts);
      if (srt) {
        captionsKey = current.audioKey.replace(/\.[^.]+$/, ".srt");
        await deps.storage.putText(captionsKey, srt, "application/x-subrip");
      }
    }
    const saved = await deps.tracks.finishExport(track, { ...current, status: "READY", cutsDigest: digestOf(track), ...(captionsKey ? { captionsKey } : {}) });
    // Only when this export became the track's result. A failure to report it is logged and never turns the export into FAILED.
    if (saved) await trackActivity(deps.activity, track.userId, "recording.exported", `${track.trackId}:${current.exportId}`);
    return "READY";
  } catch (error) {
    console.error(error);
    await deps.tracks.finishExport(track, { ...current, status: "FAILED", ...(error instanceof ExportRefused ? { error: error.message } : {}) });
    return "FAILED";
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
