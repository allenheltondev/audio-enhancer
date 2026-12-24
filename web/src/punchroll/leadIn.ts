// Plays a rehearsal's lead-in on an audio element: from `from` to `to`, jumping over cuts and
// holding for added pauses, the way the player does (player/usePlayer.ts). Anything else that
// stops the element is reported as an error. No React; the element and timers are passed in.
import type { Cut, Insert } from "../api/types";
import { activeInserts, cutAt, nextPlayableTime } from "../transcript/cuts";

export interface LeadInAudio {
  currentTime: number;
  readonly paused: boolean;
  readonly ended: boolean;
  play(): Promise<void>;
  pause(): void;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface LeadInEnv {
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  requestFrame(fn: () => void): number;
  cancelFrame(handle: number): void;
}

const browser: LeadInEnv = {
  setTimer: (fn, delay) => setTimeout(fn, delay),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  requestFrame: (fn) => requestAnimationFrame(fn),
  cancelFrame: (handle) => cancelAnimationFrame(handle),
};

/** As in the player: act a frame early, so no removed (or target) audio gets through. */
const LOOKAHEAD = 0.02;
const EPSILON = 0.0005;

export function playLeadIn(audio: LeadInAudio,
  segment: { from: number; to: number; /** Silence before any audio. */ silence: number },
  edits: { cuts: readonly Cut[]; inserts: readonly Insert[] },
  on: { ended(): void; error(error: unknown): void },
  env: LeadInEnv = browser): { started: Promise<void>; stop(): void } {
  const { from, to } = segment;
  const { cuts } = edits;
  // A cut running up to the target (the words before it were deleted) ends the audio where it starts.
  const end = cuts.find((c) => c.start < to && c.end >= to - EPSILON)?.start ?? to;
  const pauses = activeInserts(cuts, edits.inserts).filter((i) => i.at > from && i.at <= to + EPSILON);
  let done = false;
  /** Silent on purpose: the element is paused by us. */
  let holding = false;
  let timer: unknown;
  let frame: number | undefined;

  const cleanup = () => {
    done = true;
    env.clearTimer(timer);
    if (frame !== undefined) env.cancelFrame(frame);
    for (const [type, listener] of listeners) audio.removeEventListener(type, listener);
  };
  const fail = (error: unknown) => {
    if (done) return;
    cleanup();
    audio.pause();
    on.error(error);
  };
  const hold = (seconds: number, then: () => void) => {
    holding = true;
    audio.pause();
    timer = env.setTimer(() => { if (!done) then(); }, seconds * 1000);
  };
  /** The audio is over; the pauses left before the target still play. */
  const finish = () => {
    const rest = pauses.splice(0).reduce((n, i) => n + i.duration, 0);
    const complete = () => { cleanup(); on.ended(); };
    if (rest > 0) hold(rest, complete);
    else { audio.pause(); complete(); }
  };
  const resume = () => {
    holding = false;
    audio.play().catch((error: unknown) => { if (!holding) fail(error); });
  };
  const tick = () => {
    if (done || holding || audio.paused) return;
    const now = Math.max(audio.currentTime, from); // reads 0 while a new source is still loading
    const pause = pauses[0];
    if (pause && pause.at < end && pause.at <= now + LOOKAHEAD) {
      pauses.shift();
      hold(pause.duration, resume);
      audio.currentTime = pause.at;
      return;
    }
    if (now + LOOKAHEAD >= end) { finish(); return; }
    const cut = cutAt(cuts, now, LOOKAHEAD);
    if (cut) audio.currentTime = nextPlayableTime(cuts, cut.end);
  };
  const loop = () => {
    tick();
    if (!done) frame = env.requestFrame(loop);
  };

  const listeners: [string, () => void][] = [
    ["timeupdate", tick], // keeps going when animation frames are throttled (background tabs)
    // Events arrive late, so one left over from our own earlier pause finds the element playing.
    ["pause", () => { if (!holding && audio.paused && !audio.ended) fail(new Error("Playback was paused.")); }],
    ["ended", () => {
      if (holding) return;
      if (audio.currentTime >= end - 0.05) finish();
      else fail(new Error("The audio ended early."));
    }],
    ["error", () => fail(new Error("The audio could not be played."))],
  ];
  for (const [type, listener] of listeners) audio.addEventListener(type, listener);

  const begin = (): Promise<void> => {
    holding = false;
    if (end <= from + EPSILON) { finish(); return Promise.resolve(); }
    audio.currentTime = from;
    const playing = audio.play();
    frame = env.requestFrame(loop);
    // Pausing for a hold or at the end can reject a play() still pending; that is not a failure.
    return playing.catch((error: unknown) => { if (!done && !holding) throw error; });
  };

  let started = Promise.resolve();
  if (segment.silence > 0) hold(segment.silence, () => { begin().catch(fail); });
  else started = begin().catch((error: unknown) => { cleanup(); throw error; });
  return { started, stop: () => { if (done) return; cleanup(); audio.pause(); } };
}
