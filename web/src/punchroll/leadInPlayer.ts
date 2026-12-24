// Plays one lead-in on an audio element of its own, so the main player's state is left alone:
// each stretch of the original audio in turn, silence for each added pause. Anything that stops the
// audio other than this (a media key, unplugged headphones, a load error) is an interruption.
import type { LeadInStep } from "./rehearsal";

/** What is used of an HTMLAudioElement. */
export interface LeadInAudio {
  src: string;
  currentTime: number;
  readonly readyState: number;
  play(): Promise<void>;
  pause(): void;
  load(): void;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

/** How often the position is checked: fine enough not to let the target's first sound through. */
const POLL_MS = 15;
/** Stop this far short of a stretch's end (the player's cut lookahead). */
const LOOKAHEAD = 0.02;

export function createLeadInPlayer(audio: LeadInAudio) {
  let stopCurrent = () => {};
  /** The URL last loaded (audio.src reads back resolved, so it cannot be compared). Forgotten after a failure. */
  let loaded: string | undefined;

  function play(url: string, steps: readonly LeadInStep[], onEnded: () => void, onError: (error: unknown) => void): Promise<void> {
    stopCurrent();
    let done = false;
    let index = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    /** Whether this is what is making sound now: only then is a "pause" event an interruption. */
    let sounding = false;

    const finish = () => {
      if (done) return false;
      done = true;
      sounding = false;
      clearTimeout(timer);
      for (const [type, listener] of listeners) audio.removeEventListener(type, listener);
      audio.pause();
      return true;
    };
    const fail = (error: unknown) => {
      if (!finish()) return;
      loaded = undefined;
      onError(error);
    };
    stopCurrent = () => { finish(); };

    const next = (): Promise<void> => {
      const step = steps[index];
      if (!step) {
        if (finish()) onEnded();
        return Promise.resolve();
      }
      if (step.kind === "pause") {
        sounding = false;
        audio.pause();
        timer = setTimeout(() => { index++; void next(); }, step.seconds * 1000);
        return Promise.resolve();
      }
      // Before the element has loaded, this is where it will start; "loadedmetadata" sets it again.
      audio.currentTime = step.from;
      sounding = true;
      const started = audio.play().catch((error: unknown) => {
        if (done) return; // stopped while starting
        fail(error);
        throw error;
      });
      watch(step.to);
      started.catch(() => {}); // reported by fail; later stretches have no caller to reject to
      return started;
    };

    /** Moves on when the stretch has been heard. */
    const watch = (to: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (done) return;
        if (audio.readyState > 0 && audio.currentTime >= to - LOOKAHEAD) {
          sounding = false;
          index++;
          void next();
        } else watch(to);
      }, POLL_MS);
    };

    const listeners: [string, () => void][] = [
      ["loadedmetadata", () => {
        const step = steps[index];
        if (step?.kind === "audio") audio.currentTime = step.from;
      }],
      ["error", () => fail(new Error("The audio could not be loaded."))],
      // The file ending where the lead-in does is not an interruption.
      ["ended", () => {
        const step = steps[index];
        if (step?.kind !== "audio") return;
        sounding = false;
        index++;
        void next();
      }],
      ["pause", () => {
        // The event is queued: by the time it runs, the element may be playing the next stretch.
        const element = audio as LeadInAudio & { paused?: boolean; ended?: boolean };
        if (sounding && element.paused !== false && !element.ended) fail(new Error("Playback was paused."));
      }],
    ];
    for (const [type, listener] of listeners) audio.addEventListener(type, listener);
    if (loaded !== url) {
      loaded = url;
      audio.src = url;
      audio.load();
    }
    return next();
  }

  return { play, stop: () => stopCurrent() };
}
