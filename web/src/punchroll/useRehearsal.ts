// The page's side of rehearsing a punch-in: one controller, playing on its own audio element with the
// source and edits the page's player has.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Cut, Insert, Word } from "../api/types";
import type { Player } from "../player/usePlayer";
import { PunchRehearsal, selectionFromWords, type RehearsalSnapshot, type Selection } from "./rehearsal";
import { createSegmentPlayer } from "./segment";

interface Options {
  words: readonly Word[] | undefined;
  player: Player;
  /** The loaded source's URL. */
  url: string | undefined;
  duration: number;
  cuts: readonly Cut[];
  inserts: readonly Insert[];
  /** Changes with the edits; a rehearsal planned on other edits is closed. */
  editsKey: string;
  onExpired(): void;
}

/** The rehearsal that is open, if any: its snapshot and, for transcript words, which ones. */
export interface OpenRehearsal extends RehearsalSnapshot {
  words?: { first: number; last: number };
}

export function useRehearsal(options: Options) {
  const latest = useRef(options);
  latest.current = options;
  const [open, setOpen] = useState<OpenRehearsal>();
  const range = useRef<{ first: number; last: number }>(undefined);
  const current = useRef<{ controller: PunchRehearsal; interrupt(): void }>(undefined);

  useEffect(() => {
    let audio: HTMLAudioElement | undefined;
    const segment = createSegmentPlayer({
      audio: () => (audio ??= new Audio()),
      url: () => latest.current.url,
      cuts: () => latest.current.cuts,
      inserts: () => latest.current.inserts,
      onLoadError: () => latest.current.onExpired(),
    });
    const controller = new PunchRehearsal(segment);
    controller.subscribe(() => setOpen({ ...controller.snapshot(), words: range.current }));
    current.current = { controller, interrupt: segment.interrupt };
    return () => {
      controller.dispose();
      current.current = undefined;
    };
  }, []);

  const close = useCallback(() => {
    current.current?.controller.cancel();
    range.current = undefined;
    setOpen(undefined);
  }, []);

  const begin = useCallback((selection: Selection, words?: { first: number; last: number }) => {
    const controller = current.current?.controller;
    if (!controller) return;
    const { player, duration, cuts, inserts } = latest.current;
    player.pause();
    controller.cancel(); // a new passage replaces the one playing
    range.current = words;
    // Transcribe can time the last word a little past the end of the audio.
    const end = selection.end > duration && selection.end - duration < 0.5 ? duration : selection.end;
    void controller.start({ selection: { ...selection, end }, duration, cuts, inserts });
  }, []);

  const rerecordWords = useCallback((first: number, last: number) => {
    const result = selectionFromWords(latest.current.words, first, last);
    if (result.ok) begin(result.selection, { first, last });
  }, [begin]);

  /** A stretch of the waveform, which needs no transcript; its words name it when there are some. */
  const rerecordRange = useCallback((start: number, end: number) => {
    const text = latest.current.words?.filter((w) => w.end > start && w.start < end).map((w) => w.text).join(" ");
    begin({ start, end, ...(text ? { text } : {}) });
  }, [begin]);

  const retry = useCallback(() => {
    latest.current.player.pause();
    void current.current?.controller.retry();
  }, []);
  const cancel = useCallback(() => current.current?.controller.cancel(), []);

  // Playing the recording itself over the lead-in interrupts it.
  useEffect(() => { if (options.player.playing) current.current?.interrupt(); }, [options.player.playing]);
  useEffect(() => { close(); }, [options.editsKey, close]);

  const first = open?.words?.first;
  const last = open?.words?.last;
  const focus = useMemo(() => (first === undefined || last === undefined ? undefined : { first, last }), [first, last]);

  return { open, focus, rerecordWords, rerecordRange, retry, cancel, close };
}
