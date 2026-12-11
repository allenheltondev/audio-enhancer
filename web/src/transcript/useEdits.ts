// Transcript edit state: which words are deleted, undo/redo, and autosaving the cut list.
//
// The deleted-word set is the editing view; the cut list derived from it (cutsFromDeleted) is what
// is saved and what playback skips. Loading goes the other way, with deletedFromCuts.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ApiClient, Cut, Word } from "../api/types";
import { cutsFromDeleted, deletedFromCuts, remapDeleted } from "./cuts";

const SAVE_DELAY_MS = 1000;
const NO_CUTS: readonly Cut[] = [];

export type SaveState = "idle" | "saving" | "saved" | "failed";

export interface History {
  /** The transcript these indices refer to. */
  words: readonly Word[];
  past: ReadonlySet<number>[];
  present: ReadonlySet<number>;
  future: ReadonlySet<number>[];
}

/** The same history on a new version of the transcript: every state is carried over by time. */
export function remapHistory(history: History, words: readonly Word[]): History {
  const map = (deleted: ReadonlySet<number>) => remapDeleted(history.words, words, deleted);
  return { words, past: history.past.map(map), present: map(history.present), future: history.future.map(map) };
}

/**
 * `savedCuts` is read once, when the first `words` arrive; after that local edits win over what the
 * server reports on polls. When the words are replaced (proofreading finished, a correction was
 * reverted) the edits and the undo history are carried over to the new words rather than reloaded,
 * since they may hold edits not saved yet. Until a transcript is loaded the saved cuts are passed
 * through for playback.
 */
export function useEdits(api: ApiClient, trackId: string, words: readonly Word[] | undefined, savedCuts: readonly Cut[] | undefined) {
  const [history, setHistory] = useState<History>();
  if (words && savedCuts && history?.words !== words) {
    // Derived state, set during render so the first paint already shows the loaded edits.
    setHistory(history ? remapHistory(history, words) : { words, past: [], present: deletedFromCuts(words, savedCuts), future: [] });
  }
  const current = history?.words === words ? history : undefined;
  const deleted = current?.present ?? EMPTY;
  const cuts = useMemo(() => (current ? cutsFromDeleted(current.words, current.present) : savedCuts ?? NO_CUTS),
    [current, savedCuts]);

  // Each change made by the user bumps `edits`, which (re)starts the save timer.
  const [edits, setEdits] = useState(0);
  const commit = useCallback((next: History) => { setHistory(next); setEdits((n) => n + 1); }, []);

  const change = useCallback((indices: readonly number[], remove: boolean) => {
    if (!current) return false;
    const next = new Set(current.present);
    for (const i of indices) {
      if (remove) next.add(i);
      else next.delete(i);
    }
    if (next.size === current.present.size && [...next].every((i) => current.present.has(i))) return false;
    commit({ ...current, past: [...current.past, current.present], present: next, future: [] });
    return true;
  }, [current, commit]);

  const remove = useCallback((indices: readonly number[]) => change(indices, true), [change]);
  const restore = useCallback((indices: readonly number[]) => change(indices, false), [change]);
  const undo = useCallback(() => {
    if (!current?.past.length) return;
    commit({ ...current, past: current.past.slice(0, -1), present: current.past[current.past.length - 1]!, future: [current.present, ...current.future] });
  }, [current, commit]);
  const redo = useCallback(() => {
    if (!current?.future.length) return;
    commit({ ...current, past: [...current.past, current.present], present: current.future[0]!, future: current.future.slice(1) });
  }, [current, commit]);

  // Autosave, debounced. Saves run one at a time, in order, so the last edit is the one that sticks.
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const latest = useRef(cuts);
  latest.current = cuts;
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const sequence = useRef(0);
  const saveStateRef = useRef(saveState);
  saveStateRef.current = saveState;

  const saveNow = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = undefined;
    const toSave = [...latest.current];
    const n = ++sequence.current;
    setSaveState("saving");
    queue.current = queue.current.then(() => api.saveCuts(trackId, toSave)).then(
      () => { if (n === sequence.current) setSaveState("saved"); },
      () => { if (n === sequence.current) setSaveState("failed"); });
  }, [api, trackId]);

  useEffect(() => {
    if (!edits) return;
    setSaveState("saving");
    clearTimeout(timer.current);
    timer.current = setTimeout(saveNow, SAVE_DELAY_MS);
  }, [edits, saveNow]);

  // Leaving the page: send a pending save now, and warn if a save hasn't landed (closing the tab).
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (timer.current) saveNow();
      if (saveStateRef.current === "saving" || saveStateRef.current === "failed") e.preventDefault();
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      if (timer.current) saveNow();
    };
  }, [saveNow]);

  return {
    /** Whether a transcript is loaded, so editing is possible. */
    ready: !!current,
    deleted, cuts, remove, restore, undo, redo,
    canUndo: !!current?.past.length,
    canRedo: !!current?.future.length,
    saveState, retrySave: saveNow,
  };
}

const EMPTY: ReadonlySet<number> = new Set();
