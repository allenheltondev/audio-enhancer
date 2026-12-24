// The track page's side of punch-in rehearsal: one controller and one audio element for the page.
import { useCallback, useEffect, useRef, useState } from "react";
import type { Cut, Insert } from "../api/types";
import { createLeadInPlayer } from "./leadInPlayer";
import { PunchRehearsal, leadInSteps, type RehearsalInput, type Snapshot } from "./rehearsal";

type Input = RehearsalInput & { cuts: readonly Cut[]; inserts: readonly Insert[] };

/** `url` is the audio the player is on; it is read when a lead-in starts, so a retry gets a fresh one. */
export function useRehearsal(url: string | undefined) {
  /** Undefined while there is nothing to show. */
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const controller = useRef<PunchRehearsal>(undefined);
  const input = useRef<Input>(undefined);
  const urlRef = useRef(url);
  urlRef.current = url;

  useEffect(() => {
    const player = createLeadInPlayer(new Audio());
    const rehearsal: PunchRehearsal = new PunchRehearsal({
      play: (_segment, onEnded, onError) => {
        const { leadIn } = rehearsal.snapshot();
        const { cuts, inserts } = input.current!;
        if (!urlRef.current) throw new Error("There is no audio to play.");
        return player.play(urlRef.current, leadInSteps(leadIn!, cuts, inserts), onEnded, onError);
      },
      stop: player.stop,
      onChange: setSnapshot,
    });
    controller.current = rehearsal;
    return () => { rehearsal.dispose(); setSnapshot(undefined); };
  }, []);

  const start = useCallback((next: Input) => { input.current = next; void controller.current?.start(next); }, []);
  const retry = useCallback(() => void controller.current?.retry(), []);
  const cancel = useCallback(() => controller.current?.cancel(), []);
  const close = useCallback(() => { controller.current?.cancel(); setSnapshot(undefined); }, []);

  return { snapshot, start, retry, cancel, close };
}
