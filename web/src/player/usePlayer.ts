// All playback state lives here: which source is loaded, the current time, play/pause.
// The page renders <audio ref={player.audioRef} /> once and drives it only through this hook.
//
// Extension points for transcript editing:
// - `tick` runs every animation frame while playing (and on seeks); that is where playback can
//   check the current time against a cut list and jump over removed ranges.
// - `seek` is the single way to move the playhead.
import { useCallback, useEffect, useRef, useState } from "react";

export type SourceKey = "original" | "enhanced";
export type PlayerSources = Partial<Record<SourceKey, string>>;

export interface PlayerOptions {
  /**
   * Called when the loaded URL stops working, which for presigned URLs usually means it expired.
   * Fetch fresh URLs and pass them in; the player reloads them at the same position.
   */
  onExpired?: () => void;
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

export function usePlayer(sources: PlayerSources, { onExpired }: PlayerOptions = {}): Player {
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

  const tick = useCallback(() => {
    const audio = audioRef.current;
    // While a new source loads its currentTime reads 0; report where it is about to resume instead.
    if (audio) setTime(resume.current?.time ?? audio.currentTime);
  }, []);

  // Load (or swap) the source.
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || !source || !url) return;
    const current = loaded.current;
    if (current && current.key === source && (current.url === url || !stale.current)) return;
    // Keep a resume point that hasn't been applied yet (a quick second switch, or a failed load).
    if (current) resume.current ??= { time: audio.currentTime, play: !audio.paused };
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
        // Swapping src pauses the element; don't flash "paused" if it is about to resume playing.
        if (!resume.current?.play) setPlaying(false);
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
      for (const [name, handler] of Object.entries(handlers)) audio.removeEventListener(name, handler);
    };
  }, [tick]);

  const play = useCallback(() => { void audioRef.current?.play().catch(() => undefined); }, []);
  const pause = useCallback(() => audioRef.current?.pause(), []);
  const toggle = useCallback(() => {
    const audio = audioRef.current;
    if (audio?.paused) void audio.play().catch(() => undefined);
    else audio?.pause();
  }, []);
  const seek = useCallback((seconds: number) => {
    const audio = audioRef.current;
    if (!audio) return;
    const target = Math.max(0, Math.min(seconds, Number.isFinite(audio.duration) ? audio.duration : seconds));
    if (audio.readyState === 0) resume.current = { time: target, play: resume.current?.play ?? false };
    else audio.currentTime = target;
    setTime(target);
  }, []);

  return { audioRef, source, setSource: setRequested, time, duration, playing, error, play, pause, toggle, seek };
}
