// Rehearsing a punch-in (#21): pick a passage, hear the edited audio leading into it, count down to
// its start. Pure: no React, DOM or storage; playback and timers are injected.
//
// Times are seconds of the original audio. "Edited" time is what the listener hears: cuts removed,
// added pauses included. An added pause is played whole or not at all.
import type { Cut, Insert, Word } from "../api/types";
import { activeInserts, mergeCuts } from "../transcript/cuts";

/** The longest lead-in, in edited seconds. */
export const LEAD_IN_MAX = 5;

export interface Selection { start: number; end: number; text?: string }
export interface Problem { code: string; message: string }
export interface LeadIn { start: number; end: number; editedDurationSeconds: number }

export interface RehearsalInput {
  selection: Selection;
  duration: number;
  cuts?: readonly { start: number; end: number }[];
  inserts?: readonly { at: number; duration: number }[];
  /** May shorten the lead-in; never lengthens it past LEAD_IN_MAX. */
  leadInSeconds?: number;
}

export type Plan =
  | { ok: true; target: Selection; leadIn: LeadIn; countdownSeconds: number }
  | { ok: false; code: string; message: string };

const EPSILON = 0.0005;
const ms = (x: number) => Math.round(x * 1000) / 1000;

export function selectionFromWords(words: readonly { text: string; start: number; end: number }[] | null | undefined,
  firstIndex: number, lastIndex: number): { ok: true; selection: Selection } | { ok: false; code: string; message: string } {
  if (!words?.length) return { ok: false, code: "missing-transcript", message: "There is no transcript to select words from." };
  if (!Number.isInteger(firstIndex) || !Number.isInteger(lastIndex) || firstIndex < 0 || lastIndex >= words.length || firstIndex > lastIndex) {
    return { ok: false, code: "invalid-range", message: "That selection is not a range of words in this transcript." };
  }
  const picked = words.slice(firstIndex, lastIndex + 1);
  return { ok: true, selection: { start: picked[0]!.start, end: picked[picked.length - 1]!.end, text: picked.map((w) => w.text).join(" ") } };
}

/** The words any part of which lies in [start, end): what a waveform selection says. */
export function textInRange(words: readonly Word[] | undefined, start: number, end: number): string | undefined {
  return words?.filter((w) => w.end > start && w.start < end).map((w) => w.text).join(" ") || undefined;
}

export type LeadInStep = { kind: "audio"; from: number; to: number } | { kind: "pause"; seconds: number };

/**
 * Walks back from `end` through the edited audio for at most `budget` seconds: where that starts in
 * the original audio, how long it is, and what plays from there, in order.
 */
function walkBack(end: number, budget: number, cuts: readonly Cut[], inserts: readonly Insert[]) {
  const removed = mergeCuts(cuts.filter((c) => Number.isFinite(c.start) && Number.isFinite(c.end)), true);
  const pauses = activeInserts(removed, inserts.filter((i) => Number.isFinite(i.at) && Number.isFinite(i.duration) && i.duration > 0)
    .sort((a, b) => a.at - b.at)).filter((i) => i.at >= 0 && i.at <= end + EPSILON);
  const steps: LeadInStep[] = [];
  let from = end;
  let used = 0;
  let cursor = end; // everything from here to `end` has been looked at
  let pause = pauses.length - 1;
  let cut = removed.length - 1;
  while (budget - used > EPSILON) {
    while (cut >= 0 && removed[cut]!.start >= cursor) cut--;
    const before = removed[cut];
    const at = pauses[pause]?.at;
    if (at !== undefined && at >= cursor - EPSILON) {
      const { duration } = pauses[pause--]!;
      if (duration > budget - used + EPSILON) break;
      used += duration;
      from = Math.min(at, end);
      steps.unshift({ kind: "pause", seconds: duration });
    } else if (before && before.end >= cursor) {
      cursor = before.start; // removed audio takes no time
    } else {
      // Audio back to the nearest cut, added pause or the start of the track.
      const floor = Math.max(0, before?.end ?? 0, at ?? 0);
      const take = Math.min(cursor - floor, budget - used);
      if (take <= 0) break;
      from = cursor - take;
      used += take;
      const next = steps[0];
      if (next?.kind === "audio" && next.from === cursor) next.from = from;
      else steps.unshift({ kind: "audio", from, to: cursor });
      cursor = from;
    }
  }
  return { from, used, steps };
}

/** What a planned lead-in plays, in order: stretches of the original audio and added pauses. */
export function leadInSteps(leadIn: LeadIn, cuts: readonly Cut[] = [], inserts: readonly Insert[] = []): LeadInStep[] {
  return walkBack(leadIn.end, leadIn.editedDurationSeconds, cuts, inserts).steps;
}

export function planRehearsal(input: RehearsalInput): Plan {
  const { selection, duration, cuts = [], inserts = [], leadInSeconds } = input;
  const start = selection?.start;
  const end = selection?.end;
  if (!Number.isFinite(duration) || !Number.isFinite(start) || !Number.isFinite(end) || !(start >= 0 && start < end && end <= duration)) {
    return { ok: false, code: "invalid-range", message: "Select a passage inside the recording, with its end after its start." };
  }
  const limit = typeof leadInSeconds === "number" && !Number.isNaN(leadInSeconds)
    ? Math.min(LEAD_IN_MAX, Math.max(0, leadInSeconds)) : LEAD_IN_MAX;
  const walk = walkBack(start, limit, cuts, inserts);
  const editedDurationSeconds = Math.min(limit, ms(walk.used));
  const leadIn = { start: editedDurationSeconds > 0 ? Math.min(start, ms(walk.from)) : start, end: start, editedDurationSeconds };
  return { ok: true, target: { ...selection }, leadIn, countdownSeconds: Math.ceil(editedDurationSeconds) };
}

export type RehearsalState = "idle" | "playing-lead-in" | "ready" | "cancelled" | "error";

export interface Snapshot {
  state: RehearsalState;
  target?: Selection;
  leadIn?: LeadIn;
  countdownSeconds: number;
  problem?: Problem;
}

export interface RehearsalDeps {
  play(segment: { from: number; to: number }, onEnded: () => void, onError: (error: unknown) => void): void | Promise<void>;
  stop(): void;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
  /** Called after every change to the snapshot. */
  onChange?(snapshot: Snapshot): void;
}

const INTERRUPTED: Problem = { code: "playback-interrupted", message: "Playback of the lead-in was interrupted. Retry to hear it again." };

export class PunchRehearsal {
  private state: RehearsalState = "idle";
  private plan: Extract<Plan, { ok: true }> | undefined;
  private problem: Problem | undefined;
  private countdown = 0;
  private timer: unknown;
  /** Bumped whenever playback starts or is given up, so late callbacks are ignored. */
  private run = 0;
  private disposed = false;

  constructor(private readonly deps: RehearsalDeps) {}

  snapshot(): Snapshot {
    return {
      state: this.state,
      ...(this.plan && { target: { ...this.plan.target }, leadIn: { ...this.plan.leadIn } }),
      countdownSeconds: this.countdown,
      ...(this.problem && { problem: { ...this.problem } }),
    };
  }

  async start(input: RehearsalInput): Promise<boolean> {
    if (this.disposed) return false;
    const plan = planRehearsal(input);
    if (!plan.ok) {
      this.halt();
      this.plan = undefined;
      this.settle("error", { code: plan.code, message: plan.message });
      return false;
    }
    if (this.state === "playing-lead-in" && this.plan && samePassage(this.plan, plan)) return true;
    this.plan = plan;
    return this.begin();
  }

  cancel(): void {
    if (this.disposed || this.state === "idle" || this.state === "cancelled") return;
    this.halt();
    this.settle("cancelled");
  }

  async retry(): Promise<boolean> {
    if (this.disposed || !this.plan) return false;
    if (this.state === "playing-lead-in") return true;
    return this.begin();
  }

  dispose(): void {
    if (this.disposed) return;
    const playing = this.state === "playing-lead-in";
    this.halt();
    this.disposed = true;
    this.plan = undefined;
    this.problem = undefined;
    this.countdown = 0;
    if (playing) this.state = "cancelled";
  }

  private async begin(): Promise<boolean> {
    this.halt();
    const run = this.run;
    const { leadIn, countdownSeconds } = this.plan!;
    if (leadIn.editedDurationSeconds <= 0) {
      this.settle("ready");
      return true;
    }
    this.state = "playing-lead-in";
    this.problem = undefined;
    this.countdown = countdownSeconds;
    this.changed();
    const current = () => run === this.run && this.state === "playing-lead-in";
    const ended = () => {
      if (!current()) return;
      this.clearTick();
      this.settle("ready");
    };
    const failed = () => {
      if (!current()) return;
      this.halt();
      this.settle("error", INTERRUPTED);
    };
    try {
      const playing = this.deps.play({ from: leadIn.start, to: leadIn.end }, ended, failed);
      if (current()) this.tick();
      await playing;
    } catch {
      failed();
    }
    // False if it failed, or was cancelled or replaced while starting.
    const state = this.snapshot().state;
    return run === this.run && (state === "playing-lead-in" || state === "ready");
  }

  /** Counts down a second at a time; the end of playback, not the count, makes it ready. */
  private tick(): void {
    const setTimer = this.deps.setTimer ?? ((fn: () => void, delay: number) => setTimeout(fn, delay));
    this.timer = setTimer(() => {
      this.timer = undefined;
      if (this.state !== "playing-lead-in") return;
      this.countdown = Math.max(0, this.countdown - 1);
      if (this.countdown > 0) this.tick();
      this.changed();
    }, 1000);
  }

  private clearTick(): void {
    if (this.timer === undefined) return;
    if (this.deps.clearTimer) this.deps.clearTimer(this.timer);
    else clearTimeout(this.timer as ReturnType<typeof setTimeout>);
    this.timer = undefined;
  }

  /** Gives up the current playback, if any. */
  private halt(): void {
    this.run++;
    this.clearTick();
    if (this.state !== "playing-lead-in") return;
    try { this.deps.stop(); } catch { /* nothing left to stop */ }
  }

  private settle(state: RehearsalState, problem?: Problem): void {
    this.state = state;
    this.problem = problem;
    this.countdown = 0;
    this.changed();
  }

  private changed(): void {
    this.deps.onChange?.(this.snapshot());
  }
}

/** Whether two plans rehearse the same thing, so starting again while playing must not replay. */
function samePassage(a: Extract<Plan, { ok: true }>, b: Extract<Plan, { ok: true }>): boolean {
  return a.target.start === b.target.start && a.target.end === b.target.end
    && a.leadIn.start === b.leadIn.start && a.leadIn.editedDurationSeconds === b.leadIn.editedDurationSeconds;
}
