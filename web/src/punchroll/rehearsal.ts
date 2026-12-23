// Punch-and-roll rehearsal (#21): select a passage, hear up to five seconds of edited lead-in,
// then punch in. Pure logic and a small controller: no React/DOM here.
//
// The lead-in is measured in EDITED time (cuts removed, added pauses counted), so across a cut the
// source span can exceed five seconds and across an added pause it must be shorter. It ends at the
// target's start and is as long as available: at the start of the track it is shorter or zero.
import { toEditedTime, toOriginalTime } from "../transcript/cuts";

export interface Selection { start: number; end: number; text?: string }

const fin = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

/** A passage selected in the transcript: from the first word's start to the last word's end. */
export function selectionFromWords(
  words: readonly { text: string; start: number; end: number }[] | null | undefined,
  firstIndex: number,
  lastIndex: number,
): { ok: true; selection: Selection } | { ok: false; code: string; message: string } {
  if (!words || words.length === 0)
    return { ok: false, code: "missing-transcript", message: "There is no transcript to select from." };
  if (!Number.isInteger(firstIndex) || !Number.isInteger(lastIndex)
    || firstIndex < 0 || lastIndex >= words.length || firstIndex > lastIndex)
    return { ok: false, code: "invalid-range", message: "Select a range of whole words." };
  const first = words[firstIndex]!;
  const last = words[lastIndex]!;
  return {
    ok: true,
    selection: {
      start: first.start,
      end: last.end,
      text: words.slice(firstIndex, lastIndex + 1).map((w) => w.text).join(" "),
    },
  };
}

export interface RehearsalPlan {
  target: Selection;
  leadIn: { start: number; end: number; editedDurationSeconds: number };
  countdownSeconds: number;
}

/** The most lead-in that plays before the target: five edited seconds by default. */
export const LEAD_IN_SECONDS = 5;

export function planRehearsal(input: {
  selection: Selection;
  duration: number;
  cuts?: readonly { start: number; end: number }[];
  inserts?: readonly { at: number; duration: number }[];
  leadInSeconds?: number;
}): { ok: true } & RehearsalPlan | { ok: false; code: string; message: string } {
  const { selection, duration, cuts = [], inserts = [] } = input;
  if (!fin(selection.start) || !fin(selection.end) || !fin(duration)
    || selection.start < 0 || selection.end <= selection.start || selection.end > duration)
    return { ok: false, code: "invalid-range", message: "The selection must lie within the recording (0 <= start < end <= duration)." };

  // `leadInSeconds` may lower the five-second default, never raise it.
  const cap = fin(input.leadInSeconds) ? Math.max(0, Math.min(input.leadInSeconds, LEAD_IN_SECONDS)) : LEAD_IN_SECONDS;

  // Work in edited time: where the target starts, and how much lead-in fits before it.
  const editedTargetStart = toEditedTime(cuts, selection.start, inserts);
  const editedLeadIn = Math.min(cap, Math.max(0, editedTargetStart));
  const editedLeadInStart = editedTargetStart - editedLeadIn;

  // Map the lead-in's edited start back to source time. A point inside a cut maps to just after
  // the cut and a point inside an added pause to where it was inserted, so the result plays.
  let sourceStart = toOriginalTime(cuts, editedLeadInStart, inserts);
  sourceStart = Math.max(0, Math.min(sourceStart, selection.start));

  if (sourceStart >= selection.start) {
    // No room for a lead-in (the target starts at the very beginning, or cuts removed everything
    // before it): ready immediately.
    return {
      ok: true,
      target: selection,
      leadIn: { start: selection.start, end: selection.start, editedDurationSeconds: 0 },
      countdownSeconds: 0,
    };
  }

  const editedDuration = toEditedTime(cuts, selection.start, inserts) - toEditedTime(cuts, sourceStart, inserts);
  return {
    ok: true,
    target: selection,
    leadIn: { start: sourceStart, end: selection.start, editedDurationSeconds: editedDuration },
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

export interface RehearsalDeps {
  play(segment: { from: number; to: number }, onEnded: () => void, onError: (error: unknown) => void): void | Promise<void>;
  stop(): void;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
}

/** How often the visible countdown ticks, in milliseconds. */
const TICK_MS = 1000;

/**
 * Drives one rehearsal: plays the lead-in once, ticks the countdown down, and reports ready when
 * the lead-in ends. Construction and snapshot never play. Playback problems surface as `error`
 * with a human-readable message; `retry` restarts the same target.
 */
export class PunchRehearsal {
  private state: RehearsalState = "idle";
  private target?: Selection;
  private leadIn?: { start: number; end: number; editedDurationSeconds: number };
  private countdownSeconds = 0;
  private problem?: { code: string; message: string };
  /** The input of the last start, kept so retry can repeat it. */
  private lastInput?: Parameters<typeof planRehearsal>[0];
  private timerHandle: unknown;
  private disposed = false;

  constructor(private readonly deps: RehearsalDeps) {}

  snapshot(): RehearsalSnapshot {
    return {
      state: this.state,
      target: this.target,
      leadIn: this.leadIn,
      countdownSeconds: this.countdownSeconds,
      problem: this.problem,
    };
  }

  async start(input: Parameters<typeof planRehearsal>[0]): Promise<boolean> {
    if (this.disposed) return false;
    // Already playing this lead-in: don't replay it.
    if (this.state === "playing-lead-in") return true;

    const plan = planRehearsal(input);
    if (!plan.ok) {
      this.state = "error";
      this.problem = { code: plan.code, message: plan.message };
      this.target = undefined;
      this.leadIn = undefined;
      this.countdownSeconds = 0;
      return false;
    }

    this.lastInput = input;
    this.target = plan.target;
    this.leadIn = plan.leadIn;
    this.problem = undefined;

    if (plan.leadIn.editedDurationSeconds <= 0 || plan.leadIn.start >= plan.leadIn.end) {
      // Zero lead-in: ready immediately, without playing anything.
      this.state = "ready";
      this.countdownSeconds = 0;
      return true;
    }

    this.state = "playing-lead-in";
    this.countdownSeconds = plan.countdownSeconds;
    this.scheduleTick();

    try {
      await this.deps.play(
        { from: plan.leadIn.start, to: plan.leadIn.end },
        () => this.onEnded(),
        (error) => this.onError(error),
      );
    } catch (error) {
      this.onError(error);
    }
    return true;
  }

  cancel(): void {
    if (this.state !== "playing-lead-in") return;
    this.clearTick();
    this.deps.stop();
    this.state = "cancelled";
    this.countdownSeconds = 0;
  }

  async retry(): Promise<boolean> {
    if (this.disposed || !this.lastInput) return false;
    // A retry restarts the same target from any state (cancelled, ready, error).
    this.state = "idle";
    return this.start(this.lastInput);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearTick();
    if (this.state === "playing-lead-in") this.deps.stop();
    this.state = "idle";
    this.countdownSeconds = 0;
  }

  private onEnded(): void {
    if (this.state !== "playing-lead-in") return;
    this.clearTick();
    this.state = "ready";
    this.countdownSeconds = 0;
  }

  private onError(error: unknown): void {
    if (this.state !== "playing-lead-in") return;
    this.clearTick();
    this.state = "error";
    this.countdownSeconds = 0;
    this.problem = {
      code: "playback",
      message: error instanceof Error && error.message
        ? `The lead-in could not be played: ${error.message}`
        : "The lead-in could not be played. Try again.",
    };
  }

  private scheduleTick(): void {
    const setTimer = this.deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
    this.timerHandle = setTimer(() => this.tick(), TICK_MS);
  }

  private clearTick(): void {
    if (this.timerHandle === undefined) return;
    const clearTimer = this.deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    clearTimer(this.timerHandle);
    this.timerHandle = undefined;
  }

  private tick(): void {
    if (this.state !== "playing-lead-in") return;
    this.countdownSeconds = Math.max(0, this.countdownSeconds - 1);
    if (this.countdownSeconds > 0) this.scheduleTick();
  }
}
