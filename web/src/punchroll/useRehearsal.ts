// The rehearsal for the track page: the controller (rehearsal.ts), its own audio element for the
// lead-in (leadIn.ts), and the player kept out of its way. The page renders <audio ref={audioRef} />.
import { useCallback, useEffect, useRef, useState } from "react";
import type { Cut, Insert } from "../api/types";
import { playLeadIn } from "./leadIn";
import { PunchRehearsal, leadingSilence, type RehearsalSnapshot, type Selection } from "./rehearsal";

interface Options {
  /** The audio the player is on. */
  url: string | undefined;
  cuts: readonly Cut[];
  inserts: readonly Insert[];
  /** Whether the player is playing: starting it interrupts the lead-in. */
  playing: boolean;
  pausePlayer(): void;
  /** The audio failed to load, which for a presigned URL usually means it expired. */
  onAudioError(): void;
}

const IDLE: RehearsalSnapshot = { state: "idle", countdownSeconds: 0 };

export function useRehearsal(options: Options) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const latest = useRef(options);
  latest.current = options;
  const controller = useRef<PunchRehearsal>(undefined);
  const interrupt = useRef<(error: unknown) => void>(undefined);
  const [snapshot, setSnapshot] = useState(IDLE);
  /** The passage on screen, until the panel is closed. */
  const [passage, setPassage] = useState<{ selection: Selection; duration: number }>();

  useEffect(() => {
    let run: ReturnType<typeof playLeadIn> | undefined;
    let loaded: string | undefined;
    const rehearsal: PunchRehearsal = new PunchRehearsal({
      play(segment, onEnded, onError) {
        const audio = audioRef.current;
        const { url, cuts, inserts, pausePlayer, onAudioError } = latest.current;
        const { leadIn } = rehearsal.snapshot();
        if (!audio || !url || !leadIn) throw new Error("There is no audio to play.");
        pausePlayer();
        if (loaded !== url || audio.error) audio.src = loaded = url;
        const failed = (error: unknown) => {
          if (audio.error) onAudioError();
          onError(error);
        };
        interrupt.current = onError;
        run = playLeadIn(audio, { ...segment, silence: leadingSilence(leadIn, cuts, inserts) }, { cuts, inserts },
          { ended: onEnded, error: failed });
        return run.started.catch(failed);
      },
      stop() { run?.stop(); },
      onChange: () => setSnapshot(rehearsal.snapshot()),
    });
    controller.current = rehearsal;
    return () => rehearsal.dispose();
  }, []);

  // The player was started during the lead-in (Space, Play).
  useEffect(() => {
    if (options.playing) interrupt.current?.(new Error("The player started."));
  }, [options.playing]);

  /** Starts, or starts over, with the edits as they are now. */
  const rehearse = useCallback((selection: Selection, duration: number) => {
    setPassage({ selection, duration });
    const { cuts, inserts } = latest.current;
    void controller.current?.start({ selection, duration, cuts, inserts });
  }, []);
  const retry = useCallback(() => { if (passage) rehearse(passage.selection, passage.duration); }, [passage, rehearse]);
  const cancel = useCallback(() => controller.current?.cancel(), []);
  const close = useCallback(() => { controller.current?.cancel(); setPassage(undefined); }, []);

  return { audioRef, snapshot, selection: passage?.selection, rehearse, retry, cancel, close };
}
