// Connects PunchRehearsal (#21) to the page's audio element: plays a source segment and reports when it ends.
import { useEffect, useMemo, useRef, useState } from "react";
import type { Player } from "../player/usePlayer";
import { PunchRehearsal, type PlanInput, type RehearsalSnapshot } from "./rehearsal";

const POLL_MS = 40;

export function usePunchRehearsal(player: Player) {
  const playerRef = useRef(player);
  playerRef.current = player;
  const [snapshot, setSnapshot] = useState<RehearsalSnapshot>({ state: "idle", countdownSeconds: 0 });
  const { r: rehearsal, update } = useMemo(() => {
    let poll: ReturnType<typeof setInterval> | undefined;
    let detach: (() => void) | undefined;
    const clear = () => { if (poll) clearInterval(poll); poll = undefined; detach?.(); detach = undefined; };
    let r!: PunchRehearsal;
    const update = () => setSnapshot(r.snapshot());
    r = new PunchRehearsal({
      play: (segment, onEnded, onError) => {
        const audio = playerRef.current.audioRef.current;
        if (!audio) throw new Error("The audio is not loaded yet");
        clear();
        const fail = () => { clear(); onError(new Error("The audio could not be played")); update(); };
        audio.addEventListener("error", fail);
        audio.addEventListener("ended", () => { clear(); onEnded(); update(); }, { once: true });
        detach = () => audio.removeEventListener("error", fail);
        playerRef.current.seek(segment.from);
        poll = setInterval(() => {
          if (audio.paused && !playerRef.current.playing) { clear(); onError(new Error("Playback was interrupted")); update(); }
          else if (audio.currentTime >= segment.to - 0.02) { clear(); audio.pause(); onEnded(); update(); }
        }, POLL_MS);
        playerRef.current.play();
      },
      stop: () => { clear(); playerRef.current.pause(); },
    });
    return { r, update };
  }, []);
  // Countdown ticks change state without a call from the UI.
  useEffect(() => {
    if (snapshot.state !== "playing-lead-in") return;
    const timer = setInterval(() => setSnapshot(rehearsal.snapshot()), 250);
    return () => clearInterval(timer);
  }, [snapshot.state, rehearsal]);
  useEffect(() => () => rehearsal.dispose(), [rehearsal]);
  const run = useMemo(() => ({
    start: async (input: PlanInput) => { const ok = rehearsal.start(input); update(); try { return await ok; } finally { update(); } },
    retry: async () => { const ok = rehearsal.retry(); update(); try { return await ok; } finally { update(); } },
    cancel: () => { rehearsal.cancel(); update(); },
  }), [rehearsal, update]);
  return { snapshot, ...run };
}
