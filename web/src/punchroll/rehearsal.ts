// Punch-and-roll rehearsal (#21): select a passage and hear the edited lead-in before punching in.
// Pure logic: no React, no DOM. Unit tested in rehearsal.test.ts.
//
// The lead-in is measured in EDITED time (what the listener hears after cuts and added pauses),
// not source time. It ends at the target's start and lasts at most LEAD_IN_DEFAULT edited seconds,
// so its source span is longer across a cut (removed audio costs no edited time) and shorter across
// an added pause. At the start of the track it is as long as is available, down to zero.
import { toEditedTime, toOriginalTime } from "../transcript/cuts";

/** The most lead-in a rehearsal plays, in edited seconds. */
export const LEAD_IN_DEFAULT = 5;

export interface Selection { start: number; end: number; text?: string }

export interface RehearsalPlan {
  target: Selection;
  leadIn: { start: number; end: number; editedDurationSeconds: number };
  countdownSeconds: number;
}

export type PlanResult = { ok: true } & RehearsalPlan | { ok: false; code: string; message: string };

export interface PlanInput {
  selection: Selection;
  duration: number;
  cuts?: readonly { start: number; end: number }[];
  inserts?: readonly { at: number; duration: number }[];
  leadInSeconds?: number;
}

const fin = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

/**
 * The selection a range of transcript words makes: from the first word's start to the last word's
 * end, with their texts joined. Refuses a missing transcript and out-of-bounds or reversed indices.
 */
export function selectionFromWords(
  words: readonly { text: string; start: number; end: number }[] | null | undefined,
  firstIndex: number,
  lastIndex: number,
): { ok: true; selection: Selection } | { ok: false; code: string; message: string } {
  if (!words || words.length === 0) {
    return { ok: false, code: "missing-transcript", message: "There is no transcript to select from." };
  }
  if (!Number.isInteger(firstIndex) || !Number.isInteger(lastIndex)
    || firstIndex < 0 || lastIndex >= words.length || firstIndex > lastIndex) {
    return { ok: false, code: "invalid-range", message: "The selected words are out of range." };
  }
  const first = words[firstIndex]!;
  const last = words[lastIndex]!;
  const text = words.slice(firstIndex, lastIndex + 1).map((w) => w.text).join(" ");
  return { ok: true, selection: { start: first.start, end: last.end, text } };
}

/**
 * The rehearsal for a selection: the target and the lead-in that plays before it. The lead-in ends
 * at the target's start and lasts at most `leadInSeconds` edited seconds (default LEAD_IN_DEFAULT,
 * which `leadInSeconds` may lower), as long as the track has that much edited audio before the
 * target. Cuts before the target lengthen the source span; added pauses shorten it.
 */
export function planRehearsal(input: PlanInput): PlanResult {
  const { selection, duration, cuts = [], inserts = [] } = input;
  if (!fin(selection.start) || !fin(selection.end) || !fin(duration)
    || selection.start < 0 || selection.end <= selection.start || selection.end > duration) {
    return { ok: false, code: "invalid-range", message: "The selection must lie within the recording." };
  }
  const requested = fin(input.leadInSeconds) ? input.leadInSeconds : LEAD_IN_DEFAULT;
  const maxLeadIn = Math.max(0, Math.min(LEAD_IN_DEFAULT, requested));

  // Work in edited time: where the target starts once cuts and inserts are applied, and how far
  // back the lead-in reaches. The start of the track clamps it.
  const editedTargetStart = toEditedTime(cuts, selection.start, inserts);
  const editedLeadInStart = Math.max(0, editedTargetStart - maxLeadIn);
  const sourceStart = toOriginalTime(cuts, editedLeadInStart, inserts);
  const start = Math.min(sourceStart, selection.start);
  const editedDurationSeconds = editedTargetStart - toEditedTime(cuts, start, inserts);

  return {
    ok: true,
    target: selection,
    leadIn: { start, end: selection.start, editedDurationSeconds },
    countdownSeconds: Math.ceil(editedDurationSeconds),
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

export interface RehearsalDeps {
  play(segment: { from: number; to: number }, onEnded: () => void, onError: (error: unknown) => void): void | Promise<void>;
  stop(): void;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
}

/**
 * Drives one rehearsal: plans the lead-in, plays it once, counts down, and reports ready when the
 * lead-in ends. Cancel stops playback; a playback failure is an error that retry() replays.
 * Construction and snapshot() never play. dispose() is idempotent.
 */
export class PunchRehearsal {
  private state: RehearsalState = "idle";
  private target?: Selection;
  private leadIn?: { start: number; end: number; editedDurationSeconds: number };
  private countdown = 0;
  private problem?: { code: string; message: string };
  private timerHandle: unknown;
  private lastInput?: PlanInput;
  private disposed = false;

  constructor(private deps: RehearsalDeps) {}

  snapshot(): RehearsalSnapshot {
    return {
      state: this.state,
      target: this.target,
      leadIn: this.leadIn,
      countdownSeconds: this.countdown,
      problem: this.problem,
    };
  }

  /** Plans and plays the lead-in. Resolves false (state "error") when the input is invalid. */
  async start(input: PlanInput): Promise<boolean> {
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
      return false;
    }

    this.lastInput = input;
    this.target = plan.target;
    this.leadIn = plan.leadIn;
    this.countdown = plan.countdownSeconds;
    this.problem = undefined;

    // No lead-in to play (the target is at the very start): ready at once, without playing.
    if (plan.leadIn.editedDurationSeconds <= 0) {
      this.state = "ready";
      this.countdown = 0;
      return true;
    }

    this.state = "playing-lead-in";
    this.startCountdown();
    try {
      await this.deps.play(
        { from: plan.leadIn.start, to: plan.leadIn.end },
        () => this.handleEnded(),
        (error) => this.handleError(error),
      );
      return true;
    } catch (error) {
      this.handleError(error);
      return false;
    }
  }

  /** Stops the lead-in during playback. */
  cancel(): void {
    if (this.state !== "playing-lead-in") return;
    this.clearCountdown();
    this.deps.stop();
    this.state = "cancelled";
    this.countdown = 0;
  }

  /** Replays the last rehearsal. Resolves false when there is nothing to retry. */
  async retry(): Promise<boolean> {
    if (this.disposed || !this.lastInput) return false;
    this.state = "idle";
    return this.start(this.lastInput);
  }

  /** Stops playback and timers. Safe to call more than once. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearCountdown();
    this.deps.stop();
  }

  private startCountdown(): void {
    if (!this.deps.setTimer) return;
    const tick = () => {
      if (this.state !== "playing-lead-in") return;
      this.countdown = Math.max(0, this.countdown - 1);
      if (this.countdown > 0 && this.deps.setTimer) {
        this.timerHandle = this.deps.setTimer(tick, 1000);
      }
    };
    this.timerHandle = this.deps.setTimer(tick, 1000);
  }

  private clearCountdown(): void {
    if (this.timerHandle !== undefined && this.deps.clearTimer) {
      this.deps.clearTimer(this.timerHandle);
    }
    this.timerHandle = undefined;
  }

  private handleEnded(): void {
    if (this.state !== "playing-lead-in") return;
    this.clearCountdown();
    this.state = "ready";
    this.countdown = 0;
  }

  private handleError(error: unknown): void {
    this.clearCountdown();
    this.state = "error";
    this.countdown = 0;
    this.problem = {
      code: "playback-error",
      message: error instanceof Error && error.message ? error.message : "The lead-in could not be played.",
    };
  }
}
