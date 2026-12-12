// Off-script words: fetched from the API for a track with a linked post, again whenever the words
// (transcriptRevision) or the post change. Dismissing the flags lasts for the browser tab's session
// and only for that transcript revision and post, so new words or another post bring them back.
import { useCallback, useEffect, useMemo, useState } from "react";
import type { ApiClient, OffScript, Track, Word } from "../api/types";

const NONE: readonly number[] = [];
const dismissedKey = (trackId: string, result: OffScript) => `offscript.dismissed.${trackId}.${result.contentId}.${result.transcriptRevision}`;

export function useOffScript(api: ApiClient, track: Track | undefined, words: readonly Word[] | undefined) {
  const trackId = track?.trackId;
  const contentId = track?.post?.contentId;
  const revision = track?.transcriptRevision;
  const ready = track?.transcriptStatus === "READY" && !!words;
  const [result, setResult] = useState<OffScript>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    setResult(undefined);
    setError(undefined);
    if (!trackId || !contentId || !ready) return;
    let cancelled = false;
    api.getOffScript(trackId)
      .then((r) => { if (!cancelled) setResult(r); })
      .catch((e: unknown) => { if (!cancelled) setError(e instanceof Error ? e.message : String(e)); });
    return () => { cancelled = true; };
  }, [api, trackId, contentId, revision, ready]);

  // Only a result for the words on screen counts (a newer revision may still be loading).
  const current = result && words && result.contentId === contentId && result.transcriptRevision === revision
    && result.wordCount === words.length ? result : undefined;

  const [dismissedKeys, setDismissedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const key = current && trackId ? dismissedKey(trackId, current) : undefined;
  const dismissed = !!key && (dismissedKeys.has(key) || sessionStorage.getItem(key) === "1");
  const dismiss = useCallback(() => {
    if (!key) return;
    sessionStorage.setItem(key, "1");
    setDismissedKeys((keys) => new Set(keys).add(key));
  }, [key]);

  const flagged = useMemo(() => (current && !dismissed ? current.words : NONE), [current, dismissed]);
  return {
    /** Whether the check applies at all (a linked post and a transcript). */
    available: !!contentId && ready,
    /** The checked result is in for the words on screen. */
    checked: !!current,
    flagged,
    dismissed,
    dismiss,
    error,
  };
}
