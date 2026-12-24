// Rehearsing a punch-in (#21): pick a passage, hear the edited audio leading into it, count down to
// it. Pure: no React, DOM or audio. Times are seconds of the original audio; "edited" lengths are
// what the listener hears, with cuts removed and added pauses played.
import { activeInserts, mergeCuts } from "../transcript/cuts";

export interface Selection { start: number; end: number; text?: string }
export interface LeadIn { start: number; end: number; editedDurationSeconds: number }
export interface Problem { code: string; message: string }

/** The longest lead-in, in edited seconds. */
export const LEAD_IN_MAX = 5;
const EPSILON = 1e-6;
const ms = (x: number) => Math.round(x * 1000) / 1000;

export function selectionFromWords(words: readonly { text: string; start: number; end: number }[] | null | undefined,
  firstIndex: number, lastIndex: number): { ok: true; selection: Selection } | ({ ok: false } & Problem) {
  if (!words?.length) return { ok: false, code: "missing-transcript", message: "There is no transcript to select words from yet." };
  if (!Number.isInteger(firstIndex) || !Number.isInteger(lastIndex) || firstIndex < 0 || lastIndex >= words.length || firstIndex > lastIndex) {
    return { ok: false, code: "invalid-range", message: "Those words are not in the transcript. Select the passage again." };
  }
  return { ok: true, selection: {
    start: words[firstIndex]!.start,
    end: words[lastIndex]!.end,
    text: words.slice(firstIndex, lastIndex + 1).map((w) => w.text).join(" "),
  } };
}

export type RehearsalPlan = { ok: true; target: Selection; leadIn: LeadIn; countdownSeconds: number };
export interface RehearsalInput {
  selection: Selection;
  duration: number;
  cuts?: readonly { start: number; end: number }[];
  inserts?: readonly { at: number; duration: number }[];
  /** Shortens the lead-in; it is never longer than LEAD_IN_MAX. */
  leadInSeconds?: number;
}

/**
 * Where the lead-in starts: walking back from the target, source audio and added pauses use up the
 * edited seconds allowed, and cuts cost nothing. A pause longer than what is left keeps its place at
 * the start of the lead-in and counts only for what is left (createSegmentPlayer plays that much).
 */
export function planRehearsal(input: RehearsalInput): RehearsalPlan | ({ ok: false } & Problem) {
  const { selection, duration, leadInSeconds } = input;
  const start = selection?.start;
  const end = selection?.end;
  if (!Number.isFinite(duration) || !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end > duration) {
    return { ok: false, code: "invalid-range", message: "Choose a passage inside the recording that ends after it starts." };
  }
  const limit = typeof leadInSeconds === "number" && !Number.isNaN(leadInSeconds)
    ? Math.min(LEAD_IN_MAX, Math.max(0, leadInSeconds)) : LEAD_IN_MAX;
  const cuts = mergeCuts(input.cuts ?? []);
  // Added pauses before the target, nearest first. One at the target's start plays before it.
  const pauses = activeInserts(cuts, [...(input.inserts ?? [])].sort((a, b) => a.at - b.at))
    .filter((i) => i.at >= 0 && i.at <= start && i.duration > 0).reverse();

  let remaining = limit;
  let cursor = start; // walks back through the source
  let from = start; // the earliest point that is heard
  let p = 0;
  let c = cuts.length - 1;
  while (remaining > EPSILON) {
    const pause = pauses[p];
    if (pause && pause.at >= cursor - EPSILON) {
      remaining -= Math.min(remaining, pause.duration);
      from = Math.min(from, pause.at);
      p++;
      continue;
    }
    if (cursor <= 0) break;
    while (c >= 0 && cuts[c]!.start >= cursor) c--;
    const cut = cuts[c];
    if (cut && cut.end >= cursor) { cursor = Math.max(0, cut.start); continue; }
    const floor = Math.max(0, cut?.end ?? 0, pause?.at ?? 0);
    const take = Math.min(remaining, cursor - floor);
    cursor -= take;
    remaining -= take;
    from = cursor;
  }

  const editedDurationSeconds = ms(limit - Math.max(0, remaining));
  return {
    ok: true,
    target: { start, end, ...(selection.text !== undefined ? { text: selection.text } : {}) },
    leadIn: { start: Math.min(start, Math.max(0, ms(from))), end: start, editedDurationSeconds },
    countdownSeconds: Math.ceil(editedDurationSeconds),
  };
}

export type RehearsalState = "idle" | "playing-lead-in" | "ready" | "cancelled" | "error";

export interface RehearsalSnapshot {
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
}

const INTERRUPTED: Problem = { code: "playback-interrupted", message: "The lead-in was interrupted before it finished. Retry to hear it again." };

/** Plays one lead-in at a time and counts down to the target. Never plays until start or retry. */
export class PunchRehearsal {
  private state: RehearsalState = "idle";
  private plan?: RehearsalPlan;
  private countdown = 0;
  private problem?: Problem;
  /** Bumped to make the callbacks of an earlier playback do nothing. */
  private run = 0;
  private started: Promise<boolean> = Promise.resolve(true);
  private timer: unknown;
  private disposed = false;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly deps: RehearsalDeps) {}

  snapshot(): RehearsalSnapshot {
    return {
      state: this.state,
      countdownSeconds: this.countdown,
      ...(this.plan ? { target: { ...this.plan.target }, leadIn: { ...this.plan.leadIn } } : {}),
      ...(this.problem ? { problem: { ...this.problem } } : {}),
    };
  }

  /** Calls `listener` after every change of the snapshot. Returns how to stop. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  start(input: RehearsalInput): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    const plan = planRehearsal(input);
    if (!plan.ok) {
      this.halt();
      this.plan = undefined;
      this.set("error", 0, { code: plan.code, message: plan.message });
      return Promise.resolve(false);
    }
    // Asking again for what is already playing leaves it playing.
    if (this.state === "playing-lead-in" && JSON.stringify(plan) === JSON.stringify(this.plan)) return this.started;
    this.plan = plan;
    return this.begin(plan);
  }

  cancel(): void {
    if (this.state === "idle" || this.state === "cancelled") return;
    this.halt();
    this.set("cancelled", 0);
  }

  retry(): Promise<boolean> {
    if (this.disposed || !this.plan) return Promise.resolve(false);
    return this.state === "playing-lead-in" ? this.started : this.begin(this.plan);
  }

  dispose(): void {
    if (this.disposed) return;
    if (this.state === "playing-lead-in") this.cancel();
    this.disposed = true;
    this.listeners.clear();
  }

  private begin(plan: RehearsalPlan): Promise<boolean> {
    this.halt();
    const run = this.run;
    const { start: from, end: to, editedDurationSeconds } = plan.leadIn;
    if (editedDurationSeconds <= 0) {
      this.set("ready", 0);
      return (this.started = Promise.resolve(true));
    }
    this.set("playing-lead-in", plan.countdownSeconds);
    let result: void | Promise<void>;
    try {
      result = this.deps.play({ from, to }, () => this.ended(run), (error) => this.failed(run, error));
    } catch (error) {
      this.failed(run, error);
      return (this.started = Promise.resolve(false));
    }
    // The countdown starts when the sound does.
    if (result && typeof result.then === "function") {
      this.started = result.then(
        () => { this.tick(run); return run === this.run; },
        (error) => { this.failed(run, error); return false; });
    } else {
      this.tick(run);
      this.started = Promise.resolve(run === this.run);
    }
    return this.started;
  }

  private tick(run: number): void {
    if (run !== this.run || this.state !== "playing-lead-in" || this.countdown <= 0) return;
    const fn = () => {
      if (run !== this.run || this.state !== "playing-lead-in") return;
      this.set("playing-lead-in", this.countdown - 1);
      this.tick(run);
    };
    this.timer = this.deps.setTimer ? this.deps.setTimer(fn, 1000) : setTimeout(fn, 1000);
  }

  private ended(run: number): void {
    if (run !== this.run || this.state !== "playing-lead-in") return;
    this.clearTimer();
    this.set("ready", 0);
  }

  private failed(run: number, _error: unknown): void {
    if (run !== this.run || this.state !== "playing-lead-in") return;
    this.halt();
    this.set("error", 0, INTERRUPTED);
  }

  /** Ends the current playback, if any. */
  private halt(): void {
    this.run++;
    this.clearTimer();
    if (this.state !== "playing-lead-in") return;
    try { this.deps.stop(); } catch { /* the player is already gone */ }
  }

  private clearTimer(): void {
    if (this.timer === undefined) return;
    if (this.deps.clearTimer) this.deps.clearTimer(this.timer);
    else clearTimeout(this.timer as ReturnType<typeof setTimeout>);
    this.timer = undefined;
  }

  private set(state: RehearsalState, countdown: number, problem?: Problem): void {
    this.state = state;
    this.countdown = countdown;
    this.problem = problem;
    for (const listener of this.listeners) listener();
  }
}
