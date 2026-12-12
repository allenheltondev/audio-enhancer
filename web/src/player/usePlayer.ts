// All playback state lives here: which source is loaded, the current time, play/pause.
// The page renders <audio ref={player.audioRef} /> once and drives it only through this hook.
//
// Transcript edits: `cuts` are ranges of the original audio that never play. `tick` runs every
// animation frame while playing (and on seeks) and jumps over a cut just before it starts; `seek`,
// the single way to move the playhead, and `play` move a position inside a cut to its end.
// Both sources share the original timeline, so the same cuts apply to Original and Enhanced.
//
// Added pauses (`inserts`): when playback reaches one, the element is paused for the pause's length
// and then resumed, while the player keeps reporting that it is playing ("holding"). Pausing, seeking
// or switching source during a hold ends it. An insert strictly inside a cut never plays.
import { useCallback, useEffect, useRef, useState } from "react";
import type { Cut, Insert } from "../api/types";
import { activeInserts, cutAt, nextPlayableTime } from "../transcript/cuts";

export type SourceKey = "original" | "enhanced";
export type PlayerSources = Partial<Record<SourceKey, string>>;

export interface PlayerOptions {
  /**
   * Called when the loaded URL stops working, which for presigned URLs usually means it expired.
   * Fetch fresh URLs and pass them in; the player reloads them at the same position.
   */
  onExpired?: () => void;
  /** Sorted, non-overlapping ranges (seconds) to skip. */
  cuts?: readonly Cut[];
  /** Silences (sorted by `at`) to hold playback for. */
  inserts?: readonly Insert[];
}

export interface Player {
  audioRef: React.RefObject<HTMLAudioElement | null>;
  /** The source actually loaded (falls back to whichever one exists). */
  source: SourceKey | undefined;
  /** Switch source, keeping position and play/pause state. */
  setSource(key: SourceKey): void;
  time: number;
  duration: number;
  playing: boolean;
  error: string | undefined;
  play(): void;
  pause(): void;
  toggle(): void;
  seek(seconds: number): void;
}

/** How long after a reload another failure counts as "still broken" rather than "expired again". */
const RETRY_WINDOW_MS = 10_000;
/**
 * Jump this far ahead of a cut: a frame is ~17 ms, so checking each frame for "inside the cut"
 * would let the first frame of a removed word through. Cuts start at a word, after a pause.
 */
const CUT_LOOKAHEAD = 0.02;
const NO_CUTS: readonly Cut[] = [];
const NO_INSERTS: readonly Insert[] = [];

export function usePlayer(sources: PlayerSources, { onExpired, cuts = NO_CUTS, inserts = NO_INSERTS }: PlayerOptions = {}): Player {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  /** The user's choice. Until they choose, the best available source (enhanced if it exists). */
  const [requested, setRequested] = useState<SourceKey>();
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [error, setError] = useState<string>();

  const preference: SourceKey[] = requested === "original" ? ["original", "enhanced"] : ["enhanced", "original"];
  const source = preference.find((key) => sources[key]);
  const url = source ? sources[source] : undefined;

  /** What is in audio.src now. Fresh presigned URLs for the same file are ignored unless it broke. */
  const loaded = useRef<{ key: SourceKey; url: string }>(undefined);
  const stale = useRef(false);
  const lastRefresh = useRef(0);
  const playingRef = useRef(false);
  playingRef.current = playing;
  /** Position and play state to restore once a newly set src has loaded. */
  const resume = useRef<{ time: number; play: boolean }>(undefined);
  const onExpiredRef = useRef(onExpired);
  onExpiredRef.current = onExpired;
  const cutsRef = useRef(cuts);
  cutsRef.current = cuts;
  const insertsRef = useRef<Insert[]>([]);
  insertsRef.current = useMemoInserts(cuts, inserts);
  /** An added pause being played: the element is paused until the timer fires. */
  const hold = useRef<{ at: number; timer: ReturnType<typeof setTimeout> }>(undefined);
  /** Where playback was at the previous tick, to notice it crossing an added pause. */
  const lastTime = useRef(0);

  const endHold = useCallback(() => {
    if (!hold.current) return false;
    clearTimeout(hold.current.timer);
    hold.current = undefined;
    return true;
  }, []);

  const tick = useCallback(() => {
    const audio = audioRef.current;
    if (!audio) return;
    if (!audio.paused && !resume.current && audio.readyState > 0) {
      const now = audio.currentTime;
      // An added pause between the last tick and just ahead: stop there and hold.
      const insert = insertsRef.current.find((i) => i.at > lastTime.current && i.at <= now + CUT_LOOKAHEAD);
      if (insert) {
        hold.current = {
          at: insert.at,
          timer: setTimeout(() => {
            hold.current = undefined;
            void audio.play().catch(() => setPlaying(false));
          }, insert.duration * 1000),
        };
        lastTime.current = insert.at;
        audio.pause();
        audio.currentTime = insert.at;
        setTime(insert.at);
        return;
      }
      const cut = cutAt(cutsRef.current, now, CUT_LOOKAHEAD);
      if (cut) {
        const to = Math.min(nextPlayableTime(cutsRef.current, cut.end), audio.duration || cut.end);
        // Just short of the cut's end, so an added pause at its far edge holds there next tick.
        lastTime.current = cut.end - 0.0001;
        audio.currentTime = to;
      } else {
        lastTime.current = now;
      }
    }
    // While a new source loads its currentTime reads 0; report where it is about to resume instead.
    setTime(resume.current?.time ?? audio.currentTime);
  }, []);

  // Load (or swap) the source.
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || !source || !url) return;
    const current = loaded.current;
    if (current && current.key === source && (current.url === url || !stale.current)) return;
    // Keep a resume point that hasn't been applied yet (a quick second switch, or a failed load).
    if (current) resume.current ??= { time: audio.currentTime, play: !audio.paused || endHold() };
    stale.current = false;
    loaded.current = { key: source, url };
    setError(undefined);
    // Pin the first choice, so enhancement finishing later doesn't switch audio under the listener.
    setRequested((r) => r ?? source);
    audio.src = url;
  }, [source, url]);

  // Wire up the element's events once.
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    let frame = 0;
    const loop = () => { tick(); frame = requestAnimationFrame(loop); };
    const handlers: Partial<Record<keyof HTMLMediaElementEventMap, () => void>> = {
      play: () => { setPlaying(true); cancelAnimationFrame(frame); frame = requestAnimationFrame(loop); },
      pause: () => {
        // Swapping src pauses the element, and so does holding for an added pause; don't flash "paused".
        if (!resume.current?.play && !hold.current) setPlaying(false);
        cancelAnimationFrame(frame);
        tick();
      },
      ended: () => { setPlaying(false); cancelAnimationFrame(frame); tick(); },
      seeked: tick,
      timeupdate: tick, // keeps time moving when animation frames are throttled (background tabs)
      durationchange: () => setDuration(Number.isFinite(audio.duration) ? audio.duration : 0),
      loadedmetadata: () => {
        const r = resume.current;
        resume.current = undefined;
        if (r) {
          audio.currentTime = Math.min(r.time, audio.duration || r.time);
          if (r.play) void audio.play().catch(() => undefined);
        }
        tick();
      },
      error: () => {
        if (!loaded.current) return;
        if (Date.now() - lastRefresh.current < RETRY_WINDOW_MS) {
          // Fresh URLs failed too, so this is not an expiry. Stop asking.
          setError("This audio could not be played.");
          return;
        }
        // Most likely the presigned URL expired: remember where we were and ask for fresh ones.
        resume.current ??= { time: audio.currentTime, play: playingRef.current };
        stale.current = true;
        lastRefresh.current = Date.now();
        onExpiredRef.current?.();
      },
    };
    for (const [name, handler] of Object.entries(handlers)) audio.addEventListener(name, handler);
    return () => {
      cancelAnimationFrame(frame);
      endHold();
      for (const [name, handler] of Object.entries(handlers)) audio.removeEventListener(name, handler);
    };
  }, [tick, endHold]);

  /** Starts playback, first stepping out of a cut the playhead is sitting in (an edit made while paused). */
  const start = useCallback((audio: HTMLAudioElement) => {
    const from = resume.current?.time ?? audio.currentTime;
    const to = nextPlayableTime(cutsRef.current, from);
    lastTime.current = to;
    if (to !== from) {
      if (resume.current) resume.current.time = to;
      else audio.currentTime = to;
    }
    void audio.play().catch(() => undefined);
  }, []);
  const play = useCallback(() => { if (audioRef.current) start(audioRef.current); }, [start]);
  const pause = useCallback(() => {
    if (endHold()) setPlaying(false);
    audioRef.current?.pause();
  }, [endHold]);
  const toggle = useCallback(() => {
    const audio = audioRef.current;
    if (hold.current) pause();
    else if (audio?.paused) start(audio);
    else audio?.pause();
  }, [start, pause]);
  const seek = useCallback((seconds: number) => {
    const audio = audioRef.current;
    if (!audio) return;
    const max = Number.isFinite(audio.duration) ? audio.duration : Infinity;
    const target = Math.max(0, Math.min(nextPlayableTime(cutsRef.current, seconds), max));
    lastTime.current = target;
    if (endHold()) void audio.play().catch(() => setPlaying(false));
    if (audio.readyState === 0) resume.current = { time: target, play: resume.current?.play ?? false };
    else audio.currentTime = target;
    setTime(target);
  }, [endHold]);

  return { audioRef, source, setSource: setRequested, time, duration, playing, error, play, pause, toggle, seek };
}

/** The inserts that play (not inside a cut), recomputed only when either list changes. */
function useMemoInserts(cuts: readonly Cut[], inserts: readonly Insert[]): Insert[] {
  const memo = useRef<{ cuts: readonly Cut[]; inserts: readonly Insert[]; active: Insert[] }>(undefined);
  if (memo.current?.cuts !== cuts || memo.current.inserts !== inserts) memo.current = { cuts, inserts, active: activeInserts(cuts, inserts) };
  return memo.current.active;
}
