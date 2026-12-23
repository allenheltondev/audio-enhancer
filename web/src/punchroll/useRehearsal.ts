// Wires a PunchRehearsal to the page's audio element. The lead-in plays through the normal player,
// so cuts are skipped and added pauses are held exactly as in the edited result.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Cut, Insert } from "../api/types";
import type { Player } from "../player/usePlayer";
import { PunchRehearsal, selectionFromWords, type Problem, type RehearsalSnapshot, type Selection } from "./rehearsal";

const POLL_MS = 40;

export interface RehearsalControls {
  snapshot: RehearsalSnapshot;
  /** A refusal that happened before rehearsal could start (no transcript, bad word range). */
  problem: Problem | undefined;
  rehearseWords(words: readonly { text: string; start: number; end: number }[] | undefined, first: number, last: number): void;
  rehearseRange(selection: Selection): void;
  cancel(): void;
  retry(): void;
  dismiss(): void;
  active: boolean;
}

export function useRehearsal(player: Player, cuts: readonly Cut[], inserts: readonly Insert[], duration: number): RehearsalControls {
  const [snapshot, setSnapshot] = useState<RehearsalSnapshot>({ state: "idle", countdownSeconds: 0 });
  const [early, setEarly] = useState<Problem>();
  const [hidden, setHidden] = useState(false);
  const live = useRef({ player, cuts, inserts, duration });
  live.current = { player, cuts, inserts, duration };

  const rehearsal = useMemo(() => {
    let poll: ReturnType<typeof setInterval> | undefined;
    let detach = () => {};
    const stop = () => {
      if (poll) clearInterval(poll);
      poll = undefined;
      detach();
      detach = () => {};
      live.current.player.audioRef.current?.pause();
    };
    return new PunchRehearsal({
      stop,
      play: async (segment, onEnded, onError) => {
        const { player: p } = live.current;
        const audio = p.audioRef.current;
        if (!audio) throw new Error("The audio is not loaded yet");
        p.seek(segment.from);
        const onAudioError = () => onError(new Error("The audio could not be played"));
        audio.addEventListener("error", onAudioError);
        detach = () => audio.removeEventListener("error", onAudioError);
        await audio.play();
        poll = setInterval(() => {
          if (audio.ended || audio.currentTime >= segment.to - 0.02) {
            clearInterval(poll);
            poll = undefined;
            detach();
            audio.pause();
            onEnded();
          }
        }, POLL_MS);
      },
    });
  }, []);

  const sync = useCallback(() => setSnapshot(rehearsal.snapshot()), [rehearsal]);
  // Countdown ticks and playback events change the controller on their own; mirror them into state.
  useEffect(() => {
    const id = setInterval(sync, 100);
    return () => { clearInterval(id); rehearsal.cancel(); };
  }, [rehearsal, sync]);

  const begin = useCallback(async (selection: Selection) => {
    setEarly(undefined);
    setHidden(false);
    const { cuts: c, inserts: i, duration: d } = live.current;
    await rehearsal.start({ selection, duration: d, cuts: c, inserts: i.map((x) => ({ at: x.at, duration: x.duration })) });
    sync();
  }, [rehearsal, sync]);

  return {
    snapshot, problem: early, active: !hidden && (snapshot.state !== "idle" || !!early),
    rehearseWords: (words, first, last) => {
      const r = selectionFromWords(words, first, last);
      setHidden(false);
      if (!r.ok) { setEarly({ code: r.code, message: r.message }); return; }
      void begin(r.selection);
    },
    rehearseRange: (selection) => void begin(selection),
    cancel: () => { rehearsal.cancel(); sync(); },
    retry: () => { setEarly(undefined); setHidden(false); void rehearsal.retry().then(sync); sync(); },
    dismiss: () => { rehearsal.cancel(); setEarly(undefined); setHidden(true); },
  };
}
