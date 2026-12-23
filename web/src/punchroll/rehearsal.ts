// Punch-and-roll rehearsal (#21). Pure logic: no React, no DOM. Unit tested in rehearsal.test.ts.
//
// A rehearsal plays up to five seconds of edited lead-in before a selected passage so the narrator
// can hear the context and punch in. The lead-in is measured in EDITED time (cuts removed, inserted
// pauses added), so its source span may exceed five seconds across a cut and must be shorter across
// an insert. PunchRehearsal is the controller: it plans the lead-in, plays it once, ticks a visible
// countdown, and supports cancel and retry.
import type { Cut, Insert } from "../api/types";
import { toEditedTime, toOriginalTime } from "../transcript/cuts";

/** A passage selected for re-recording, in original (source) seconds. */
export interface Selection { start: number; end: number; text?: string }

export type RehearsalProblem = { code: string; message: string };
export type SelectionResult = { ok: true; selection: Selection } | { ok: false; code: string; message: string };

const fin = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

/**
 * The selection for a range of transcript words: from the first word's start to the last word's
 * end, with their texts joined. Refuses when there is no transcript or the indices are out of
 * bounds or reversed.
 */
export function selectionFromWords(
  words: readonly { text: string; start: number; end: number }[] | null | undefined,
  firstIndex: number,
  lastIndex: number,
): SelectionResult {
  if (!words || words.length === 0)
    return { ok: false, code: "missing-transcript", message: "There is no transcript to select from." };
  if (!Number.isInteger(firstIndex) || !Number.isInteger(lastIndex)
    || firstIndex < 0 || lastIndex >= words.length || firstIndex > lastIndex)
    return { ok: false, code: "invalid-range", message: "Select a range of words in the transcript." };
  const first = words[firstIndex]!;
  const last = words[lastIndex]!;
  const text = words.slice(firstIndex, lastIndex + 1).map((w) => w.text).join(" ");
  return { ok: true, selection: { start: first.start, end: last.end, text } };
}

export interface PlanRehearsalInput {
  selection: Selection;
  /** Length of the source audio in seconds. */
  duration: number;
  /** Ranges of the original audio that were cut. */
  cuts?: readonly { start: number; end: number }[];
  /** Silences added at points of the original audio. */
  inserts?: readonly { at: number; duration: number }[];
  /** Maximum lead-in in edited seconds. Defaults to 5; may only lower it. */
  leadInSeconds?: number;
}

export type PlanRehearsalResult =
  | { ok: true; target: Selection; leadIn: { start: number; end: number; editedDurationSeconds: number }; countdownSeconds: number }
  | { ok: false; code: string; message: string };

/** The default maximum lead-in, in edited seconds. */
export const DEFAULT_LEAD_IN_SECONDS = 5;

/**
 * Plans a rehearsal: the target selection and the lead-in that plays before it. The lead-in ends at
 * the target's start and lasts at most `leadInSeconds` of EDITED time (cuts removed, inserts added),
 // so its source span stretches across cuts and shrinks across inserts. Near the start of the track
 * it is as long as the available audio allows, down to zero.
 */
export function planRehearsal(input: PlanRehearsalInput): PlanRehearsalResult {
  const { selection, duration } = input;
  const cuts = input.cuts ?? [];
  const inserts = input.inserts ?? [];
  if (!selection || !fin(selection.start) || !fin(selection.end) || !fin(duration)
    || selection.start < 0 || selection.end <= selection.start || selection.end > duration)
    return { ok: false, code: "invalid-range", message: "Select a passage inside the recording." };

  const maxLeadIn = input.leadInSeconds !== undefined && fin(input.leadInSeconds) && input.leadInSeconds > 0
    ? Math.min(input.leadInSeconds, DEFAULT_LEAD_IN_SECONDS)
    : DEFAULT_LEAD_IN_SECONDS;

  // Edited time at the target's start: how much edited audio precedes it.
  const editedAtTarget = toEditedTime(cuts as readonly Cut[], selection.start, inserts as readonly Insert[]);
  const editedDuration = Math.min(maxLeadIn, Math.max(0, editedAtTarget));
  const leadInEditedStart = editedAtTarget - editedDuration;
  // Back to source time. A point where a cut was maps to just after the cut; a point inside an
  // inserted silence maps to where it was inserted.
  const leadInStart = Math.max(0, toOriginalTime(cuts as readonly Cut[], leadInEditedStart, inserts as readonly Insert[]));

  return {
    ok: true,
    target: selection,
    leadIn: { start: leadInStart, end: selection.start, editedDurationSeconds: editedDuration },
    countdownSeconds: Math.ceil(editedDuration),
  };
}

export type RehearsalState = "idle" | "playing-lead-in" | "ready" | "cancelled" | "error";

export interface RehearsalSnapshot {
  state: RehearsalState;
  target?: Selection;
  leadIn?: { start: number; end: number; editedDurationSeconds: number };
  countdownSeconds: number;
  problem?: { code: string; message: string };
}

export interface PunchRehearsalDeps {
  /** Plays a source segment; calls onEnded when it finishes or onError if it fails. */
  play(segment: { from: number; to: number }, onEnded: () => void, onError: (error: unknown) => void): void | Promise<void>;
  /** Stops any active playback. */
  stop(): void;
  /** Injected timer, so tests can drive the countdown. Defaults to setTimeout. */
  setTimer?(fn: () => void, ms: number): unknown;
  /** Clears a timer created by setTimer. Defaults to clearTimeout. */
  clearTimer?(handle: unknown): void;
}

/**
 * Controller for one rehearsal. Construction and snapshot never play. start() plans and, when the
 * plan is valid, plays the lead-in exactly once while the countdown ticks down each second.
 * Playback ending moves to "ready"; cancel() stops and moves to "cancelled"; a playback failure
 * moves to "error"; retry() starts the same target again.
 */
export class PunchRehearsal {
  private readonly deps: PunchRehearsalDeps;
  private state: RehearsalState = "idle";
  private target: Selection | undefined;
  private leadIn: { start: number; end: number; editedDurationSeconds: number } | undefined;
  private countdown = 0;
  private problem: { code: string; message: string } | undefined;
  private lastInput: PlanRehearsalInput | undefined;
  private timer: unknown = undefined;
  private disposed = false;
  /** Set while a play() call is in flight, so a late resolution cannot revive a cancelled run. */
  private playToken = 0;

  constructor(deps: PunchRehearsalDeps) {
    this.deps = deps;
  }

  snapshot(): RehearsalSnapshot {
    return {
      state: this.state,
      target: this.target,
      leadIn: this.leadIn,
      countdownSeconds: this.countdown,
      problem: this.problem,
    };
  }

  async start(input: PlanRehearsalInput): Promise<boolean> {
    if (this.disposed) return false;
    // Already playing this lead-in: do not replay it.
    if (this.state === "playing-lead-in") return true;

    const plan = planRehearsal(input);
    if (!plan.ok) {
      this.state = "error";
      this.problem = { code: plan.code, message: plan.message };
      this.target = undefined;
      this.leadIn = undefined;
      this.countdown = 0;
      this.clearCountdown();
      return false;
    }

    this.lastInput = input;
    this.target = plan.target;
    this.leadIn = plan.leadIn;
    this.problem = undefined;
    this.countdown = plan.countdownSeconds;

    // No lead-in (start of track): ready immediately, nothing to play.
    if (plan.leadIn.editedDurationSeconds <= 0 || plan.leadIn.end <= plan.leadIn.start) {
      this.state = "ready";
      this.countdown = 0;
      return true;
    }

    this.state = "playing-lead-in";
    const token = ++this.playToken;
    this.startCountdown();

    try {
      await this.deps.play(
        { from: plan.leadIn.start, to: plan.leadIn.end },
        () => { if (token === this.playToken) this.onPlaybackEnded(); },
        (error) => { if (token === this.playToken) this.onPlaybackError(error); },
      );
    } catch (error) {
      if (token === this.playToken) this.onPlaybackError(error);
    }
    return true;
  }

  cancel(): void {
    if (this.disposed) return;
    if (this.state !== "playing-lead-in") return;
    ++this.playToken; // ignore any late play resolution
    this.deps.stop();
    this.clearCountdown();
    this.state = "cancelled";
    this.countdown = 0;
  }

  async retry(): Promise<boolean> {
    if (this.disposed) return false;
    if (!this.lastInput) return false;
    // Retry from a cancelled, ready or error state restarts the same target.
    this.state = "idle";
    return this.start(this.lastInput);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    ++this.playToken;
    this.clearCountdown();
    if (this.state === "playing-lead-in") this.deps.stop();
    this.state = "idle";
    this.target = undefined;
    this.leadIn = undefined;
    this.countdown = 0;
    this.problem = undefined;
    this.lastInput = undefined;
  }

  private onPlaybackEnded(): void {
    if (this.state !== "playing-lead-in") return;
    this.clearCountdown();
    this.state = "ready";
    this.countdown = 0;
  }

  private onPlaybackError(error: unknown): void {
    if (this.state !== "playing-lead-in") return;
    this.clearCountdown();
    this.state = "error";
    this.countdown = 0;
    const detail = error instanceof Error ? error.message : typeof error === "string" ? error : "Playback failed.";
    this.problem = { code: "playback-error", message: `The lead-in could not be played. ${detail}` };
  }

  private startCountdown(): void {
    this.clearCountdown();
    if (this.countdown <= 0) return;
    const setTimer = this.deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
    const tick = () => {
      if (this.state !== "playing-lead-in") return;
      if (this.countdown > 0) this.countdown -= 1;
      if (this.countdown > 0) this.timer = setTimer(tick, 1000);
      else this.timer = undefined;
    };
    this.timer = setTimer(tick, 1000);
  }

  private clearCountdown(): void {
    if (this.timer === undefined) return;
    const clearTimer = this.deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    clearTimer(this.timer);
    this.timer = undefined;
  }
}
