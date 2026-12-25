// The inspection on a track's page: scans the audio selected in the player, with the words and edits as
// they are, and keeps the result only for as long as it fits what is on the page.
//
// New words or edits put a result out of date and stop a scan. Selecting the other audio does not: a
// result says which audio it is of, so it steps aside while the other one is selected and is back when
// Original and Enhanced have been compared. Only the latest scan is kept.
import { useEffect, useMemo, useRef, useState } from "react";
import type { ApiClient, Cut, Insert, Track, Word } from "../api/types";
import type { SourceKey } from "../player/usePlayer";
import { peaksKey } from "../timeline/usePeaks";
import { editsDigest } from "../transcript/cuts";
import type { CheckInput, EditorCheck } from "./checks";
import { InspectionRunner, type Snapshot } from "./runner";

export type InspectionStatus = "none" | "outdated" | Exclude<Snapshot["state"], "idle">;

export interface Inspection {
  checks: readonly EditorCheck[];
  /** Where the inspection of the selected audio stands, with the edits as they are now. */
  status: InspectionStatus;
  /** The latest scan. With the status "none" it is of the other audio, or there was none. */
  snapshot: Snapshot;
  /** Whether there is audio to scan and its length is known. */
  ready: boolean;
  scan(): void;
  cancel(): void;
  retry(): void;
}

interface Options {
  api: ApiClient;
  track: Track | undefined;
  /** Fixed for as long as the page is open. */
  checks: readonly EditorCheck[];
  /** The audio selected in the player, and its length in seconds (0 until known). */
  source: SourceKey | undefined;
  duration: number;
  words: readonly Word[] | undefined;
  cuts: readonly Cut[];
  inserts: readonly Insert[];
}

/** What a snapshot says about this audio at this revision. */
export function inspectionStatus(snapshot: Snapshot, sourceId: string | undefined, revision: string): InspectionStatus {
  if (snapshot.sourceId === null || snapshot.sourceId !== sourceId) return "none";
  // A change takes the runner back to idle. The page itself can be a moment ahead of that.
  if (snapshot.state === "idle" || snapshot.revision !== revision) return "outdated";
  return snapshot.state;
}

const urlOf = (track: Track | undefined, source: SourceKey | undefined) => (source === "enhanced" ? track?.enhancedUrl : track?.rawUrl);

/** A new link to the audio: every read of the track signs one. */
export async function freshAudioUrl(api: ApiClient, trackId: string, source: SourceKey): Promise<string> {
  const url = urlOf(await api.getTrack(trackId), source);
  if (!url) throw new Error("This audio is not there any more.");
  return url;
}

export function useInspection({ api, track, checks, source, duration, words, cuts, inserts }: Options): Inspection {
  // The file behind the link, not the link: that one changes every time the track is read.
  const url = urlOf(track, source);
  const sourceId = track && source && url ? peaksKey(track.trackId, source, url) : undefined;
  const digest = useMemo(() => editsDigest(cuts, inserts), [cuts, inserts]);
  const revision = `${track?.transcriptRevision ?? 0}.${digest}`;

  const input = useRef<CheckInput>(undefined);
  input.current = { audioUrl: () => freshAudioUrl(api, track!.trackId, source!), words, cuts, inserts };
  const [runner] = useState(() => new InspectionRunner({
    checks: checks.map((check) => ({ id: check.id, run: (ctx) => check.run(ctx, input.current!) })),
  }));
  const [snapshot, setSnapshot] = useState(() => runner.snapshot());
  useEffect(() => runner.subscribe(setSnapshot), [runner]);
  // The words count besides the revision: the track reports a new one a moment before its words have loaded.
  useEffect(() => { runner.invalidate(revision); }, [runner, revision, words]);
  useEffect(() => () => runner.cancel(), [runner]); // leaving the page

  const ready = !!sourceId && duration > 0;
  return {
    checks, snapshot, ready,
    status: inspectionStatus(snapshot, sourceId, revision),
    scan: () => { if (sourceId && ready) void runner.start({ sourceId, revision, durationSeconds: duration }); },
    cancel: () => runner.cancel(),
    retry: () => void runner.retry(),
  };
}
