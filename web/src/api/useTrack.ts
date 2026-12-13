// Loads one track, polls it while a job is running and runs the Enhance / Transcribe / Export /
// proofreading actions.
import { useCallback, useEffect, useRef, useState } from "react";
import type { ApiClient, ExportFormat, ExportSource, Track, Transcript } from "./types";

const POLL_MS = 4000;
export type Action = "enhance" | "transcribe" | "export" | "publish" | "proofread" | "revertProofread";
export interface ExportOptions { format: ExportFormat; source?: ExportSource }

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
export const isBusy = (track: Track | undefined) =>
  track?.status === "ENHANCING" || track?.transcriptStatus === "TRANSCRIBING" || track?.export?.status === "RUNNING"
  || track?.proofreadStatus === "RUNNING" || track?.publication?.status === "PENDING";

export function useTrack(api: ApiClient, trackId: string) {
  const [track, setTrack] = useState<Track>();
  const [loadError, setLoadError] = useState<string>();
  const [pending, setPending] = useState<Partial<Record<Action, boolean>>>({});
  const [actionError, setActionError] = useState<Partial<Record<Action, string>>>({});

  const reload = useCallback(async () => {
    try {
      setTrack(await api.getTrack(trackId));
      setLoadError(undefined);
    } catch (error) {
      setLoadError(message(error));
    }
  }, [api, trackId]);

  useEffect(() => { void reload(); }, [reload]);

  // Poll while something is in progress. Background tabs skip a beat rather than poll.
  const busy = isBusy(track);
  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(() => { if (!document.hidden) void reload(); }, POLL_MS);
    return () => clearInterval(timer);
  }, [busy, reload]);

  /** Export needs its options; the other actions take none. */
  const run = useCallback(async (action: Action, options?: ExportOptions) => {
    setPending((p) => ({ ...p, [action]: true }));
    setActionError((e) => ({ ...e, [action]: undefined }));
    try {
      setTrack(await (action === "enhance" ? api.enhance(trackId)
        : action === "transcribe" ? api.transcribe(trackId)
        : action === "proofread" ? api.proofread(trackId)
        : action === "revertProofread" ? api.revertProofread(trackId)
        : action === "publish" ? api.publish(trackId)
        : api.startExport(trackId, options ?? { format: "mp3" })));
    } catch (error) {
      setActionError((e) => ({ ...e, [action]: message(error) }));
    } finally {
      setPending((p) => ({ ...p, [action]: false }));
    }
  }, [api, trackId]);

  /** Reverts single corrections. Rejects on failure so the caller can show it where the user clicked. */
  const revertCorrections = useCallback(async (indices: number[]) => {
    setTrack(await api.revertCorrections(trackId, indices));
  }, [api, trackId]);

  /** Links (or with no id, unlinks) the blog post. Rejects on failure so the caller can show it by the control. */
  const setPost = useCallback(async (contentId: string | undefined) => {
    setTrack(await (contentId ? api.linkPost(trackId, contentId) : api.unlinkPost(trackId)));
  }, [api, trackId]);

  return { track, loadError, reload, run, pending, actionError, revertCorrections, setPost };
}

/**
 * Fetches the transcript once it is READY, and again whenever its words are rewritten (the track's
 * transcriptRevision changes). Keyed on those, not on the (rotating) presigned URL. While a newer
 * version loads, the one on screen stays.
 */
export function useTranscript(api: ApiClient, track: Track | undefined, refreshTrack: () => Promise<void>) {
  const [transcript, setTranscript] = useState<Transcript>();
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const ready = track?.transcriptStatus === "READY" && !!track.transcriptUrl;
  const revision = track?.transcriptRevision ?? 0;
  const trackRef = useRef(track);
  trackRef.current = track;

  useEffect(() => {
    if (!ready) { setTranscript(undefined); return; }
    let cancelled = false;
    setError(undefined);
    api.getTranscript(trackRef.current!)
      .then((t) => { if (!cancelled) setTranscript(t); })
      .catch((e: unknown) => { if (!cancelled) setError(message(e)); });
    return () => { cancelled = true; };
  }, [api, ready, revision, attempt]);

  // The URL may have expired: get a fresh one, then try again.
  const retry = useCallback(() => { void refreshTrack().then(() => setAttempt((a) => a + 1)); }, [refreshTrack]);
  return { transcript, error, retry };
}

