// Suggested edits for the words on screen: fetched when proofreading has finished (again for each
// new transcript revision), joined with the off-script runs, minus the ones the user skipped.
// Skips are remembered in this browser per recording.
import { useCallback, useEffect, useMemo, useState } from "react";
import type { ApiClient, Suggestion, Track, Word } from "../api/types";
import { placeSuggestions, type SuggestedEdit } from "./suggestions";

const NONE: readonly Suggestion[] = [];
const key = (trackId: string) => `audio-enhancer.suggestions.skipped.${trackId}`;

function readSkipped(trackId: string): ReadonlySet<string> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key(trackId)) ?? "[]");
    return new Set(Array.isArray(stored) ? stored.filter((x): x is string => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

export function useSuggestions(api: ApiClient, track: Track | undefined, words: readonly Word[] | undefined, offScript: readonly number[]) {
  const trackId = track?.trackId;
  const revision = track?.transcriptRevision;
  const done = track?.transcriptStatus === "READY" && track.proofreadStatus === "DONE";
  const [loaded, setLoaded] = useState<{ revision: number; suggestions: Suggestion[] }>();

  useEffect(() => {
    setLoaded(undefined);
    if (!trackId || !done) return;
    let cancelled = false;
    // A failure only means no model suggestions: the panel still lists off-script runs.
    api.getSuggestions(trackId).then((r) => { if (!cancelled) setLoaded({ revision: r.transcriptRevision, suggestions: r.suggestions }); })
      .catch(() => { if (!cancelled) setLoaded({ revision: revision ?? 0, suggestions: [] }); });
    return () => { cancelled = true; };
  }, [api, trackId, revision, done]);

  const [skipped, setSkipped] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => { setSkipped(trackId ? readSkipped(trackId) : new Set()); }, [trackId]);
  const save = useCallback((next: ReadonlySet<string>) => {
    setSkipped(next);
    if (!trackId) return;
    try { localStorage.setItem(key(trackId), JSON.stringify([...next])); } catch { /* private mode: lasts for this visit */ }
  }, [trackId]);
  const skip = useCallback((id: string) => save(new Set(skipped).add(id)), [save, skipped]);
  const unskipAll = useCallback(() => save(new Set()), [save]);

  const all = useMemo<SuggestedEdit[]>(() => (words ? placeSuggestions(words, loaded?.suggestions ?? NONE, offScript) : []), [words, loaded, offScript]);
  const shown = useMemo(() => all.filter((edit) => !skipped.has(edit.id)), [all, skipped]);
  return {
    /** Suggestions not skipped, in transcript order; cut ones stay listed so they can be put back. */
    edits: shown,
    skippedCount: all.length - shown.length,
    /** Whether the model's suggestions for this transcript have arrived (or failed to). */
    loaded: !!loaded,
    skip, unskipAll,
  };
}
