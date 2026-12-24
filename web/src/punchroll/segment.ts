// Plays one stretch of the edited audio on its own audio element: cuts are skipped, added pauses are
// held, and it stops at the stretch's end. No React or DOM, so it is unit tested with a fake element.
// The rules match usePlayer's, which keeps playing whole recordings.
import { activeInserts, cutAt, mergeCuts, toEditedTime } from "../transcript/cuts";
import { LEAD_IN_MAX, type RehearsalDeps } from "./rehearsal";

/** The parts of HTMLAudioElement this uses. */
export interface SegmentAudio {
  src: string;
  currentTime: number;
  readonly readyState: number;
  readonly paused: boolean;
  readonly ended: boolean;
  readonly error: unknown;
  play(): Promise<void> | void;
  pause(): void;
  addEventListener(name: string, listener: () => void): void;
  removeEventListener(name: string, listener: () => void): void;
}

interface Deps {
  audio(): SegmentAudio;
  /** The audio to play, on the original timeline. */
  url(): string | undefined;
  cuts(): readonly { start: number; end: number }[];
  inserts(): readonly { at: number; duration: number }[];
  /** The audio could not be loaded (a presigned URL may have expired). */
  onLoadError?(): void;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
}

/** How often the position is checked while playing, and how far ahead of a boundary it acts. */
const CHECK_MS = 15;
const LOOKAHEAD = 0.02;
/** The plan rounds the lead-in's start to milliseconds. */
const ROUNDING = 0.001;

export function createSegmentPlayer(deps: Deps): Pick<RehearsalDeps, "play" | "stop"> & { interrupt(): void } {
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let end: (() => void) | undefined;
  let fail: (() => void) | undefined;

  const stop = () => {
    end?.();
    end = fail = undefined;
  };

  const play: RehearsalDeps["play"] = ({ from, to }, onEnded, onError) => {
    stop();
    const url = deps.url();
    if (!url) throw new Error("There is no audio to play yet.");
    const audio = deps.audio();
    const cuts = mergeCuts(deps.cuts());
    const inserts = activeInserts(cuts, [...deps.inserts()].sort((a, b) => a.at - b.at)).filter((i) => i.at >= from - ROUNDING && i.at <= to);
    // A pause at the very start may be longer than the lead-in has room for: hold only what fits.
    const first = inserts.filter((i) => i.at <= from + ROUNDING).reduce((n, i) => n + i.duration, 0);
    const length = toEditedTime(cuts, to) - toEditedTime(cuts, from) + inserts.reduce((n, i) => n + i.duration, 0);
    const opening = Math.max(0, first - Math.max(0, length - LEAD_IN_MAX));

    let done = false;
    let holding = false;
    let last = from + ROUNDING; // pauses at or before this point have been held
    let timer: unknown;

    const close = () => {
      done = true;
      if (timer !== undefined) clearTimer(timer);
      for (const [name, listener] of listeners) audio.removeEventListener(name, listener);
      audio.pause();
    };
    const finish = () => { if (!done) { stop(); onEnded(); } };
    const broken = (error: unknown) => { if (!done) { stop(); onError(error); } };
    const schedule = () => {
      if (timer !== undefined) clearTimer(timer);
      timer = setTimer(() => { timer = undefined; check(); if (!done && !holding) schedule(); }, CHECK_MS);
    };
    const resume = () => {
      holding = false;
      if (last >= to - LOOKAHEAD) { finish(); return; }
      void Promise.resolve(audio.play()).catch(broken);
      schedule();
    };
    const wait = (seconds: number) => {
      holding = true;
      if (timer !== undefined) clearTimer(timer);
      timer = setTimer(() => { timer = undefined; resume(); }, seconds * 1000);
    };
    /** Holds for an added pause between the last check and just past `now`. */
    const hold = (now: number) => {
      const insert = inserts.find((i) => i.at > last && i.at <= now + LOOKAHEAD);
      if (!insert) return false;
      last = insert.at;
      holding = true;
      audio.pause();
      audio.currentTime = insert.at;
      wait(insert.duration);
      return true;
    };
    function check() {
      if (done || holding || audio.paused || audio.readyState === 0) return;
      let now = audio.currentTime;
      if (hold(now)) return;
      const cut = cutAt(cuts, now, LOOKAHEAD);
      if (cut) {
        last = cut.end - 0.0001; // so a pause at the cut's far edge still holds
        now = cut.end;
        if (now < to - LOOKAHEAD) { audio.currentTime = now; return; }
        if (!hold(now)) finish();
        return;
      }
      if (now >= to - LOOKAHEAD) finish();
      else last = now;
    }

    const listeners: [string, () => void][] = [
      ["timeupdate", () => check()], // keeps watch when timers are throttled (background tabs)
      // Some browsers drop a position set before the audio was loaded.
      ["loadedmetadata", () => { if (audio.currentTime < from - 0.05) audio.currentTime = from; }],
      ["ended", () => finish()],
      ["pause", () => { if (!holding && audio.paused && !audio.ended) broken(new Error("Playback was paused.")); }],
      ["error", () => { deps.onLoadError?.(); broken(new Error("The audio could not be loaded.")); }],
    ];
    for (const [name, listener] of listeners) audio.addEventListener(name, listener);
    end = close;
    fail = () => broken(new Error("Playback was interrupted."));

    try {
      if (audio.src !== url || audio.error) audio.src = url;
      audio.currentTime = from;
      // Called right away, inside the user's click, so the browser lets this element play.
      const started = Promise.resolve(audio.play());
      if (opening < 0.001) {
        schedule();
        return started.catch((error) => { if (!done) { stop(); throw error; } });
      }
      // The lead-in opens with silence: stay paused for it. Pausing rejects the play above.
      holding = true;
      started.catch(() => undefined);
      audio.pause();
      wait(opening);
    } catch (error) {
      stop();
      throw error;
    }
  };

  return { play, stop, interrupt: () => fail?.() };
}
