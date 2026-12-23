// React binding for the punch-and-roll rehearsal (#21): owns a PunchRehearsal, adapts the
// page's audio element to its play/stop dependencies, and mirrors the snapshot into state so the
// panel re-renders as the countdown ticks.
//
// The lead-in plays on the same <audio> element as the player: seek to the lead-in's start, play,
// and pause when the playhead reaches the target. The player's own cut/insert handling stays in
// charge of skipping cuts and holding at added pauses, which is exactly the edited lead-in the
// plan describes.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Cut, Insert } from "../api/types";
import type { Player } from "../player/usePlayer";
import { PunchRehearsal, type RehearsalSnapshot, type Selection } from "./rehearsal";

export interface Rehearsal {
  snapshot: RehearsalSnapshot;
  /** Start a rehearsal for the selected passage. */
  rehearse(selection: Selection): Promise<boolean>;
  cancel(): void;
  retry(): Promise<boolean>;
  /** Whether a rehearsal is running or waiting (the panel is shown). */
  active: boolean;
}

/** Tolerance (seconds) for "the playhead reached the target": timeupdate is coarse. */
const END_TOLERANCE = 0.05;

export function usePunchRehearsal(
  player: Player,
  edits: { cuts: readonly Cut[]; inserts: readonly Insert[] },
  duration: number,
): Rehearsal {
  const [snapshot, setSnapshot] = useState<RehearsalSnapshot>({ state: "idle", countdownSeconds: 0 });
  const controller = useRef<PunchRehearsal>(undefined);

  // The dependencies see the latest player and edits through refs, so the controller is built once.
  const playerRef = useRef(player);
  playerRef.current = player;
  const editsRef = useRef(edits);
  editsRef.current = edits;
  const durationRef = useRef(duration);
  durationRef.current = duration;

  const mirror = useCallback(() => {
    const c = controller.current;
    if (c) setSnapshot(c.snapshot());
  }, []);

  if (!controller.current) {
    controller.current = new PunchRehearsal({
      play: (segment, onEnded, onError) => {
        const audio = playerRef.current.audioRef.current;
        if (!audio) {
          onError(new Error("The audio is not loaded."));
          return;
        }
        let done = false;
        const finish = (fn: () => void) => {
          if (done) return;
          done = true;
          audio.removeEventListener("timeupdate", check);
          audio.removeEventListener("ended", handleEnded);
          audio.removeEventListener("error", handleError);
          fn();
        };
        const check = () => {
          if (audio.currentTime >= segment.to - END_TOLERANCE) {
            finish(() => {
              audio.pause();
              onEnded();
              mirror();
            });
          }
        };
        const handleEnded = () => finish(() => { onEnded(); mirror(); });
        const handleError = () => finish(() => { onError(new Error("The audio could not be played.")); mirror(); });
        audio.addEventListener("timeupdate", check);
        audio.addEventListener("ended", handleEnded);
        audio.addEventListener("error", handleError);
        playerRef.current.seek(segment.from);
        const played = audio.play();
        if (played) played.catch((e) => finish(() => { onError(e); mirror(); }));
      },
      stop: () => {
        playerRef.current.audioRef.current?.pause();
      },
      setTimer: (fn, ms) => setTimeout(() => { fn(); mirror(); }, ms),
      clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    });
  }

  useEffect(() => () => controller.current?.dispose(), []);

  const rehearse = useCallback(async (selection: Selection) => {
    const c = controller.current;
    if (!c) return false;
    const ok = await c.start({
      selection,
      duration: durationRef.current,
      cuts: editsRef.current.cuts,
      inserts: editsRef.current.inserts,
    });
    mirror();
    return ok;
  }, [mirror]);

  const cancel = useCallback(() => {
    controller.current?.cancel();
    mirror();
  }, [mirror]);

  const retry = useCallback(async () => {
    const c = controller.current;
    if (!c) return false;
    const ok = await c.retry();
    mirror();
    return ok;
  }, [mirror]);

  const active = snapshot.state !== "idle";
  return useMemo(() => ({ snapshot, rehearse, cancel, retry, active }), [snapshot, rehearse, cancel, retry, active]);
}
