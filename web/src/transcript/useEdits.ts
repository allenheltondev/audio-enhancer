// Transcript edit state: deleted words, shortened and added pauses, undo/redo, and autosaving.
//
// The EditState (deleted words, pause lengths, added pauses, manual cuts from the timeline) is the
// editing view; the cuts and inserts derived from it (editsFromState) are what is saved and what
// playback follows. Loading goes the other way, with stateFromEdits. Transcript and timeline edits
// share this one history, so undo, autosave, playback and the export digest see them all alike.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ApiClient, Cut, Insert, Word } from "../api/types";
import {
  EMPTY_STATE, classifyCuts, cutWords, editsFromState, normalizeState, remapState, restoreWords, sameState, stateFromEdits, type CutInfo, type EditState,
} from "./cuts";

const SAVE_DELAY_MS = 1000;
const NO_CUTS: readonly Cut[] = [];
const NO_INSERTS: readonly Insert[] = [];
const NO_WORDS: ReadonlySet<number> = new Set();
const NO_INFOS: readonly CutInfo[] = [];

export type SaveState = "idle" | "saving" | "saved" | "failed";

export interface History {
  /** The transcript these indices refer to. */
  words: readonly Word[];
  past: EditState[];
  present: EditState;
  future: EditState[];
}

/** The same history on a new version of the transcript: every state is carried over by time. */
export function remapHistory(history: History, words: readonly Word[]): History {
  const map = (state: EditState) => remapState(history.words, words, state);
  return { words, past: history.past.map(map), present: map(history.present), future: history.future.map(map) };
}

/** A change to the editing state: given the current one, the next (normalized and compared by the hook). */
export type Change = (state: EditState) => EditState;

/** Pure history step, for the hook and for tests: applies a change as one undoable step, or returns undefined if nothing changed. */
export function applyChange(history: History, change: Change): History | undefined {
  const next = normalizeState(history.words, change(history.present));
  if (sameState(next, history.present)) return undefined;
  return { ...history, past: [...history.past, history.present], present: next, future: [] };
}

/**
 * `savedCuts` and `savedInserts` are read once, when the first `words` arrive; after that local edits
 * win over what the server reports on polls. When the words are replaced (proofreading finished, a
 * correction was reverted) the edits and the undo history are carried over to the new words rather
 * than reloaded, since they may hold edits not saved yet. Until a transcript is loaded the saved
 * edits are passed through for playback.
 */
export function useEdits(api: ApiClient, trackId: string, words: readonly Word[] | undefined,
  savedCuts: readonly Cut[] | undefined, savedInserts: readonly Insert[] | undefined) {
  const [history, setHistory] = useState<History>();
  if (words && savedCuts && history?.words !== words) {
    // Derived state, set during render so the first paint already shows the loaded edits.
    setHistory(history ? remapHistory(history, words)
      : { words, past: [], present: stateFromEdits(words, { cuts: savedCuts, inserts: savedInserts ?? [] }), future: [] });
  }
  const current = history?.words === words ? history : undefined;
  const state = current?.present ?? EMPTY_STATE;
  const edits = useMemo(() => (current ? editsFromState(current.words, current.present)
    : { cuts: savedCuts ?? NO_CUTS, inserts: savedInserts ?? NO_INSERTS }), [current, savedCuts, savedInserts]);

  // Each change made by the user bumps `changes`, which (re)starts the save timer.
  const [changes, setChanges] = useState(0);
  const commit = useCallback((next: History) => { setHistory(next); setChanges((n) => n + 1); }, []);

  /** Applies a change as one undo step. Returns whether anything changed. */
  const change = useCallback((fn: Change) => {
    if (!current) return false;
    const next = applyChange(current, fn);
    if (!next) return false;
    commit(next);
    return true;
  }, [current, commit]);

  const remove = useCallback((indices: readonly number[]) => change((s) => ({ ...s, deleted: new Set([...s.deleted, ...indices]) })), [change]);
  /** Restores words, whether deleted in the transcript or inside a cut made on the timeline. */
  const restore = useCallback((indices: readonly number[]) => change((s) => restoreWords(current!.words, s, indices)), [change, current]);

  /** Sets how much of the pauses after these words is kept, or with undefined restores them. One undo step. */
  const setPauses = useCallback((after: readonly number[], keep: number | undefined) => change((s) => {
    const pauses = new Map(s.pauses);
    for (const i of after) {
      if (keep === undefined) pauses.delete(i);
      else pauses.set(i, keep);
    }
    return { ...s, pauses };
  }), [change]);

  /** Adds or changes the silence before word `before`, or with undefined removes it. */
  const setInsert = useCallback((before: number, duration: number | undefined) => change((s) => {
    const inserts = new Map(s.inserts);
    if (duration === undefined) inserts.delete(before);
    else inserts.set(before, duration);
    return { ...s, inserts };
  }), [change]);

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
  const latest = useRef(edits);
  latest.current = edits;
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const sequence = useRef(0);
  const saveStateRef = useRef(saveState);
  saveStateRef.current = saveState;

  const saveNow = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = undefined;
    const toSave = { cuts: [...latest.current.cuts], inserts: [...latest.current.inserts] };
    const n = ++sequence.current;
    setSaveState("saving");
    queue.current = queue.current.then(() => api.saveEdits(trackId, toSave)).then(
      () => { if (n === sequence.current) setSaveState("saved"); },
      () => { if (n === sequence.current) setSaveState("failed"); });
  }, [api, trackId]);

  useEffect(() => {
    if (!changes) return;
    setSaveState("saving");
    clearTimeout(timer.current);
    timer.current = setTimeout(saveNow, SAVE_DELAY_MS);
  }, [changes, saveNow]);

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

  // What the transcript shows: every word wholly inside a cut is deleted, whatever made the cut.
  const shown = useMemo(() => (current ? cutWords(current.words, edits.cuts) : { deleted: NO_WORDS, partly: NO_WORDS }), [current, edits.cuts]);
  const view = useMemo<EditState>(() => ({ ...state, deleted: shown.deleted }), [state, shown]);
  const infos = useMemo<readonly CutInfo[]>(() => (current ? classifyCuts(current.words, edits.cuts) : NO_INFOS), [current, edits.cuts]);

  return {
    /** Whether a transcript is loaded, so editing is possible. */
    ready: !!current,
    /** The editing state as stored in the history. */
    state,
    /** The state as the transcript shows it: `deleted` holds every word wholly inside any cut. */
    view,
    deleted: shown.deleted,
    /** Words a cut covers only part of (a timeline cut that splits a word). */
    partly: shown.partly,
    /** The saved cuts, each with what made it (deleted words, a shortened pause or a manual cut). */
    infos,
    cuts: edits.cuts,
    inserts: edits.inserts,
    remove, restore, setPauses, setInsert, change, undo, redo,
    canUndo: !!current?.past.length,
    canRedo: !!current?.future.length,
    saveState, retrySave: saveNow,
  };
}
