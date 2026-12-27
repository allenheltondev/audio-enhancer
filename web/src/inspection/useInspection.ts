// The inspection of the track on screen: scans the source selected in the player, with the edits as they
// are, and drops the results when either changes. The scan itself is in runner.ts, and what it looks for
// in checks.ts.
//
// Results belong to a source (Original or Enhanced, down to the file) and to a revision, the digest of
// the edits. Nothing is scanned again by itself: an hour of audio is a download, so that is the user's call.
import { useEffect, useMemo, useRef, useState } from "react";
import type { ApiClient, Cut, Track } from "../api/types";
import type { Player, SourceKey } from "../player/usePlayer";
import { audioProblem, decodePiece, peaksKey } from "../timeline/usePeaks";
import { CHECKS, type Recording } from "./checks";
import { readChunks } from "./chunks";
import { InspectionRunner, type Revision, type Snapshot } from "./runner";

export interface Inspection {
  snapshot: Snapshot;
  /** The source a scan would read, once there is one. */
  source: SourceKey | undefined;
  /** Whether a scan can start: the audio is there and its length is known. */
  ready: boolean;
  /** The checks that failed, and why. */
  failures: { label: string; reason: string }[];
  scan(): void;
  cancel(): void;
  /** Runs the failed checks again. */
  retry(): void;
}

const urlOf = (track: Track, source: SourceKey) => (source === "enhanced" ? track.enhancedUrl : track.rawUrl);

/**
 * What a scan of this source reads. Its link is asked for anew each time: the one on the page expires
 * after about 15 minutes, well within an editing session.
 */
export function recordingOf(api: ApiClient, trackId: string, source: SourceKey, cuts: readonly Cut[]): Recording {
  return {
    cuts,
    async read(ctx, visit) {
      const url = urlOf(await api.getTrack(trackId), source);
      if (!url) throw new Error("The audio is not there anymore.");
      const response = await fetch(url);
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
      await readChunks(ctx, response.body, decodePiece, visit);
    },
  };
}

/** Drops what the runner holds, results or a scan under way, unless it is for this source and revision. */
export function dropOutdated(runner: InspectionRunner, sourceId: string | undefined, revision: Revision): void {
  if (runner.snapshot().sourceId === sourceId) runner.invalidate(revision);
  else runner.invalidate();
}

/** `revision` identifies the edits: editsDigest() of the cuts and added pauses. */
export function useInspection(api: ApiClient, track: Track | undefined, { source, duration }: Pick<Player, "source" | "duration">,
  cuts: readonly Cut[], revision: string): Inspection {
  const trackId = track?.trackId;
  const url = track && source ? urlOf(track, source) : undefined;
  const sourceId = useMemo(() => (trackId && source && url ? peaksKey(trackId, source, url) : undefined), [trackId, source, url]);

  /** What the checks read. They take it when they start, so a scan keeps the source and edits it began with. */
  const recording = useRef<Recording>(undefined);
  recording.current = trackId && source ? recordingOf(api, trackId, source, cuts) : undefined;
  const [runner] = useState(() => new InspectionRunner({
    checks: CHECKS.map((check) => ({ id: check.id, run: (ctx) => check.run(ctx, recording.current!) })),
  }));
  const [snapshot, setSnapshot] = useState(() => runner.snapshot());

  useEffect(() => runner.subscribe(() => setSnapshot(runner.snapshot())), [runner]);
  useEffect(() => dropOutdated(runner, sourceId, revision), [runner, sourceId, revision]);
  useEffect(() => () => runner.cancel(), [runner]); // leaving the page

  return {
    snapshot, source,
    ready: !!sourceId && duration > 0,
    failures: snapshot.failedChecks.map((id) => ({ label: CHECKS.find((check) => check.id === id)!.label, reason: audioProblem(runner.failureOf(id), "scan") })),
    scan() { if (sourceId && duration > 0) void runner.start({ sourceId, revision, durationSeconds: duration }); },
    cancel() { runner.cancel(); },
    retry() { void runner.retry(); },
  };
}
