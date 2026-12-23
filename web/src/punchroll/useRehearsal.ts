// Bridges the docked player to a PunchRehearsal controller (#21).
//
// The rehearsal plays a short lead-in segment before the selected passage. The player has no
// "play this segment" primitive, so the bridge seeks to the segment start, plays, and watches the
// playhead in the same animation-frame loop that mirrors the controller's snapshot: when the
// playhead reaches the segment end (or a cut jumps it past) the segment is done. The countdown
// timer is the browser's own; tests inject their own into PunchRehearsal directly.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Player } from "../player/usePlayer";
import type { Cut, Insert } from "../api/types";
import { PunchRehearsal, type PlanRehearsalInput, type RehearsalSnapshot } from "./rehearsal";

export interface Rehearsal {
  snapshot: RehearsalSnapshot;
  /** Starts a rehearsal for the selection; resolves whether it started. */
  start(input: PlanRehearsalInput): Promise<boolean>;
  cancel(): void;
  retry(): Promise<boolean>;
  /** Whether a rehearsal is active (playing, ready, cancelled or error) and the bar should show. */
  active: boolean;
  dismiss(): void;
}

/**
 * One rehearsal controller per track page. The player must be the page's own: the rehearsal drives
 * it (seek + play + pause) and the page should not fight it while a lead-in is playing.
 */
export function useRehearsal(player: Player, cuts: readonly Cut[], inserts: readonly Insert[]): Rehearsal {
  const [snapshot, setSnapshot] = useState<RehearsalSnapshot>({ state: "idle", countdownSeconds: 0 });
  const [dismissed, setDismissed] = useState(false);

  // The player and edits move every render; the controller reads them through refs so it never
  // goes stale, and is created once.
  const playerRef = useRef(player);
  playerRef.current = player;
  const cutsRef = useRef(cuts);
  cutsRef.current = cuts;
  const insertsRef = useRef(inserts);
  insertsRef.current = inserts;

  // The segment currently being played, if any: the frame loop watches the playhead for its end.
  const segment = useRef<{ to: number; onEnded: () => void; onError: (e: unknown) => void } | undefined>(undefined);

  const controller = useMemo(() => new PunchRehearsal({
    play: (seg, onEnded, onError) => {
      const p = playerRef.current;
      if (!p.audioRef.current) { onError(new Error("No audio is loaded.")); return; }
      segment.current = { to: seg.to, onEnded, onError };
      p.seek(seg.from);
      p.play();
    },
    stop: () => {
      segment.current = undefined;
      playerRef.current.pause();
    },
  }), []);

  // Mirror the controller's snapshot into React state and watch the playhead for the end of the
  // lead-in segment. The controller is not reactive, so this loop runs while the page is mounted.
  useEffect(() => {
    let frame = 0;
    const poll = () => {
      const seg = segment.current;
      if (seg) {
        const p = playerRef.current;
        const audio = p.audioRef.current;
        if (!audio || audio.error) {
          segment.current = undefined;
          seg.onError(audio?.error ?? new Error("The audio could not be played."));
        } else if (p.time >= seg.to - 0.01 || audio.ended) {
          segment.current = undefined;
          p.pause();
          seg.onEnded();
        }
      }
      setSnapshot(controller.snapshot());
      frame = requestAnimationFrame(poll);
    };
    frame = requestAnimationFrame(poll);
    return () => cancelAnimationFrame(frame);
  }, [controller]);

  useEffect(() => () => controller.dispose(), [controller]);

  const start = useCallback(async (input: PlanRehearsalInput) => {
    setDismissed(false);
    return controller.start({ ...input, cuts: cutsRef.current, inserts: insertsRef.current });
  }, [controller]);

  const cancel = useCallback(() => controller.cancel(), [controller]);
  const retry = useCallback(() => controller.retry(), [controller]);
  const dismiss = useCallback(() => {
    controller.cancel();
    setDismissed(true);
  }, [controller]);

  const active = !dismissed && snapshot.state !== "idle";
  return { snapshot, start, cancel, retry, active, dismiss };
}
