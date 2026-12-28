// The captions of a recording's edited audio, kept up with its accepted takes: transcribes each take and
// syncs the recording's words with them. The rules are in captionSync.ts and takeTranscripts.ts.
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import type { ApiClient, Cut, Word } from "../api/types";
import { syncReplacementCaptions, type CaptionSyncOptions } from "./captionSync";
import { captionReplacements, createTakeTranscripts, type AcceptedTake } from "./takeTranscripts";

/**
 * `sync` is undefined until the recording's own words are loaded. Reverting a take is leaving it out of `takes`.
 * `cuts` and `inserts` are the recording's edits, as useEdits has them.
 */
export function useReplacementCaptions(api: ApiClient, words: readonly Word[] | undefined, takes: readonly AcceptedTake[],
  { cuts, inserts, currentRevision }: CaptionSyncOptions & { cuts?: readonly Cut[] } = {}) {
  const store = useMemo(() => createTakeTranscripts(api), [api]);
  useEffect(() => { store.follow(takes.map((take) => take.trackId)); }, [store, takes]);
  useEffect(() => () => { store.follow([]); }, [store]);
  const transcripts = useSyncExternalStore(store.subscribe, store.snapshot);

  const sync = useMemo(() => words && syncReplacementCaptions(words, captionReplacements(takes, transcripts, cuts), { currentRevision, inserts }),
    [words, takes, transcripts, cuts, inserts, currentRevision]);
  /** Transcribes a replacement's take again after it failed. */
  const retry = useCallback((replacementId: string) => {
    const take = takes.find(({ id }) => id === replacementId);
    if (take) store.retry(take.trackId);
  }, [store, takes]);
  return { sync, retry };
}
