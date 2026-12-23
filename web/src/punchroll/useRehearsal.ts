// Runs a PunchRehearsal against the page's player: the lead-in plays through the edited audio
// (cuts skipped, pauses held) and ends when the playhead reaches the target.
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import type { Player } from "../player/usePlayer";
import { PunchRehearsal, type RehearsalInput, type RehearsalSnapshot } from "./rehearsal";

interface Active { to: number; started: boolean; end(): void; fail(error: unknown): void }

export function useRehearsal(player: Player) {
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const playerRef = useRef(player);
  playerRef.current = player;
  const active = useRef<Active>(undefined);
  const [hidden, setHidden] = useState(false);

  const rehearsal = useMemo(() => {
    const r = new PunchRehearsal({
      play: ({ from, to }, end, fail) => {
        active.current = { to, started: false, end, fail };
        playerRef.current.seek(from);
        playerRef.current.play();
      },
      stop: () => { active.current = undefined; playerRef.current.pause(); },
    });
    return r;
  }, []);

  // Poll the snapshot into React state: the controller has no subscribers of its own.
  const snapshotRef = useRef<RehearsalSnapshot>(rehearsal.snapshot());
  const refresh = useCallback(() => { snapshotRef.current = rehearsal.snapshot(); rerender(); }, [rehearsal]);

  // The lead-in is over when the playhead reaches the target; stopping or an error before that is an interruption.
  useEffect(() => {
    const a = active.current;
    if (!a) return;
    if (player.playing) a.started = true;
    if (player.time >= a.to - 0.03 && a.started) {
      active.current = undefined;
      player.pause();
      a.end();
    } else if (player.error) {
      active.current = undefined;
      a.fail(player.error);
    } else if (a.started && !player.playing) {
      active.current = undefined;
      a.fail("playback was paused");
    }
    refresh();
  }, [player.time, player.playing, player.error, refresh, player]);

  // Keep the countdown moving: the controller ticks by itself, so re-read it every half second while rehearsing.
  const state = snapshotRef.current.state;
  useEffect(() => {
    if (state !== "playing-lead-in") return;
    const id = setInterval(refresh, 250);
    return () => clearInterval(id);
  }, [state, refresh]);

  useEffect(() => () => rehearsal.dispose(), [rehearsal]);

  return {
    snapshot: hidden ? { state: "idle" as const, countdownSeconds: 0 } : snapshotRef.current,
    start: useCallback(async (input: RehearsalInput) => { setHidden(false);
      const ok = await rehearsal.start(input); refresh(); return ok; }, [rehearsal, refresh]),
    retry: useCallback(async () => { setHidden(false);
      const ok = await rehearsal.retry(); refresh(); return ok; }, [rehearsal, refresh]),
    cancel: useCallback(() => { rehearsal.cancel(); refresh(); }, [rehearsal, refresh]),
    close: useCallback(() => { rehearsal.cancel(); setHidden(true); }, [rehearsal]),
  };
}
