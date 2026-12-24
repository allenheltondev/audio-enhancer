// Punch and roll rehearsal (#21): pick a passage, hear the edited audio that leads into it, and
// count down to the punch-in. Pure: no React/DOM/storage; playback and timers are passed in.
//
// Times are seconds of the original audio. "Edited" time is what the listener hears: cuts removed,
// added pauses included.
import { activeInserts, mergeCuts, toEditedTime } from "../transcript/cuts";

export interface Selection { start: number; end: number; text?: string }
export interface Problem { code: string; message: string }
export interface LeadIn { start: number; end: number; editedDurationSeconds: number }
export interface RehearsalInput {
  selection: Selection;
  duration: number;
  cuts?: readonly { start: number; end: number }[];
  inserts?: readonly { at: number; duration: number }[];
  /** Shortens the lead-in; it is never longer than LEAD_IN_SECONDS. */
  leadInSeconds?: number;
}
export type RehearsalPlan =
  | { ok: true; target: Selection; leadIn: LeadIn; countdownSeconds: number }
  | { ok: false; code: string; message: string };

export const LEAD_IN_SECONDS = 5;

type TimedWord = { text: string; start: number; end: number };
type Range = { start: number; end: number };
type Pause = { at: number; duration: number };

const ms = (x: number) => Math.round(x * 1000);
const refuse = (code: string, message: string) => ({ ok: false as const, code, message });

/** The passage from word `firstIndex` through word `lastIndex` (inclusive). */
export function selectionFromWords(words: readonly TimedWord[] | null | undefined, firstIndex: number, lastIndex: number):
  { ok: true; selection: Selection } | { ok: false; code: string; message: string } {
  if (!words?.length) return refuse("missing-transcript", "There is no transcript to select words from.");
  if (!Number.isInteger(firstIndex) || !Number.isInteger(lastIndex) || firstIndex < 0 || lastIndex < firstIndex || lastIndex >= words.length) {
    return refuse("invalid-range", "Select one or more words in the transcript.");
  }
  const text = words.slice(firstIndex, lastIndex + 1).map((w) => w.text).join(" ");
  return { ok: true, selection: { start: words[firstIndex]!.start, end: words[lastIndex]!.end, text } };
}

/** The words overlapping a range of audio (a waveform selection), or undefined if there are none. */
export function textBetween(words: readonly TimedWord[] | null | undefined, start: number, end: number): string | undefined {
  return words?.filter((w) => w.end > start && w.start < end).map((w) => w.text).join(" ") || undefined;
}

/** Cuts merged and sorted, and the added pauses that play (none inside a cut), sorted. */
function normalizeEdits(cuts: readonly Range[] = [], inserts: readonly Pause[] = []): { cuts: Range[]; inserts: Pause[] } {
  const merged = mergeCuts(cuts.filter((c) => Number.isFinite(c.start) && Number.isFinite(c.end)));
  const sorted = inserts.filter((i) => Number.isFinite(i.at) && Number.isFinite(i.duration) && i.duration > 0)
    .sort((a, b) => a.at - b.at);
  return { cuts: merged, inserts: activeInserts(merged, sorted) };
}

/**
 * Walks back from `target`, collecting up to `budget` of edited audio: cut ranges cost nothing,
 * added pauses (including one right before the target) cost their length. All in milliseconds.
 * `from` is where the lead-in starts; when the budget runs out inside an added pause, that is the
 * pause's position and only the rest of the pause fits.
 */
function walkBack(target: number, cuts: Range[], pauses: Pause[], budget: number): { from: number; used: number } {
  let position = target;
  let from = target;
  let used = 0;
  let c = cuts.length - 1;
  while (c >= 0 && cuts[c]!.start >= target) c--;
  let p = pauses.length - 1;
  while (p >= 0 && pauses[p]!.at > target) p--;
  while (used < budget) {
    const pause = pauses[p];
    if (pause && pause.at >= position) {
      used += Math.min(pause.duration, budget - used);
      from = position;
      p--;
      continue;
    }
    if (position <= 0) break;
    const cut = cuts[c];
    if (cut && cut.end >= position) {
      position = cut.start;
      c--;
      continue;
    }
    const step = Math.min(position - Math.max(0, cut?.end ?? 0, pause?.at ?? 0), budget - used);
    position -= step;
    used += step;
    from = position;
  }
  return { from, used };
}

/** Checks the passage and works out its lead-in: the last few edited seconds before it. */
export function planRehearsal(input: RehearsalInput): RehearsalPlan {
  const { selection, duration, leadInSeconds } = input;
  const { start, end } = selection ?? {};
  if (!Number.isFinite(duration) || !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end > duration) {
    return refuse("invalid-range", "Select a passage inside the recording, ending after it starts.");
  }
  const limit = typeof leadInSeconds === "number" && !Number.isNaN(leadInSeconds)
    ? Math.min(LEAD_IN_SECONDS, Math.max(0, leadInSeconds)) : LEAD_IN_SECONDS;
  const edits = normalizeEdits(input.cuts, input.inserts);
  const target = ms(start);
  const { from, used } = walkBack(target,
    edits.cuts.map((c) => ({ start: ms(c.start), end: ms(c.end) })),
    edits.inserts.map((i) => ({ at: ms(i.at), duration: ms(i.duration) })),
    ms(limit));
  return {
    ok: true,
    target: { ...selection },
    leadIn: { start: from === target ? start : from / 1000, end: start, editedDurationSeconds: used / 1000 },
    countdownSeconds: Math.ceil(used / 1000),
  };
}

/**
 * The silence to play before any audio: the part of an added pause at the lead-in's first point
 * that belongs to it. Playing {start, end} covers only the pauses after `start`.
 */
export function leadingSilence(leadIn: LeadIn, cuts: readonly Range[] = [], inserts: readonly Pause[] = []): number {
  const edits = normalizeEdits(cuts, inserts);
  const after = toEditedTime(edits.cuts, leadIn.end, edits.inserts) - toEditedTime(edits.cuts, leadIn.start, edits.inserts);
  return Math.max(0, ms(leadIn.editedDurationSeconds - after) / 1000);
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
  /** Plays the edited audio from `from` up to `to`, then calls onEnded (or onError if it cannot). */
  play(segment: { from: number; to: number }, onEnded: () => void, onError: (error: unknown) => void): void | Promise<void>;
  stop(): void;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
  /** Called after anything in snapshot() changes. */
  onChange?(): void;
}

type Plan = Extract<RehearsalPlan, { ok: true }>;

function interrupted(error: unknown): Problem {
  const blocked = (error as { name?: unknown } | null | undefined)?.name === "NotAllowedError";
  return {
    code: "playback-interrupted",
    message: blocked ? "The browser blocked playback. Retry to hear the lead-in." : "The lead-in was interrupted. Retry to hear it again.",
  };
}

export class PunchRehearsal {
  private readonly deps: RehearsalDeps;
  private state: RehearsalState = "idle";
  private plan?: Plan;
  private countdown = 0;
  private problem?: Problem;
  /** Bumped whenever playback is started or abandoned, so late callbacks from before are ignored. */
  private attempt = 0;
  private playing = false;
  private timer?: { handle: unknown };
  private disposed = false;

  constructor(deps: RehearsalDeps) {
    this.deps = deps;
  }

  snapshot(): RehearsalSnapshot {
    return {
      state: this.state,
      ...(this.plan && { target: { ...this.plan.target }, leadIn: { ...this.plan.leadIn } }),
      countdownSeconds: this.countdown,
      ...(this.problem && { problem: { ...this.problem } }),
    };
  }

  /** Rehearses a passage. Resolves false if it cannot be rehearsed or played. */
  start(input: RehearsalInput): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    const plan = planRehearsal(input);
    if (!plan.ok) {
      this.halt();
      this.attempt++;
      this.plan = undefined;
      this.settle("error", { code: plan.code, message: plan.message });
      return Promise.resolve(false);
    }
    // Asked again for what is already playing: let it play.
    if (this.state === "playing-lead-in" && this.plan && samePlan(this.plan, plan)) return Promise.resolve(true);
    return this.run(plan);
  }

  cancel(): void {
    if (this.disposed || this.state === "idle" || this.state === "cancelled") return;
    this.halt();
    this.attempt++;
    this.settle("cancelled");
  }

  /** Plays the same passage's lead-in again. Resolves false if there is none. */
  retry(): Promise<boolean> {
    if (this.disposed || !this.plan) return Promise.resolve(false);
    if (this.state === "playing-lead-in") return Promise.resolve(true);
    return this.run(this.plan);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.attempt++;
    if (this.state === "playing-lead-in") {
      this.state = "cancelled";
      this.countdown = 0;
    }
    this.halt();
  }

  private async run(plan: Plan): Promise<boolean> {
    this.halt();
    const attempt = ++this.attempt;
    this.plan = plan;
    if (plan.leadIn.editedDurationSeconds <= 0) {
      this.settle("ready");
      return true;
    }
    this.state = "playing-lead-in";
    this.problem = undefined;
    this.countdown = plan.countdownSeconds;
    this.playing = true;
    this.deps.onChange?.();
    try {
      // Called without awaiting anything first: browsers only allow playback from the user's gesture.
      const started = this.deps.play({ from: plan.leadIn.start, to: plan.leadIn.end },
        () => this.ended(attempt), (error) => this.failed(attempt, error));
      if (started) await started;
    } catch (error) {
      this.failed(attempt, error);
    }
    if (attempt !== this.attempt) return false;
    // Re-read: the callbacks above may have moved the state on.
    const state = this.snapshot().state;
    if (state === "playing-lead-in") this.tick(attempt);
    return state === "playing-lead-in" || state === "ready";
  }

  private tick(attempt: number) {
    const set = this.deps.setTimer ?? ((fn: () => void, delay: number) => setTimeout(fn, delay));
    this.timer = {
      handle: set(() => {
        if (attempt !== this.attempt || this.state !== "playing-lead-in") return;
        this.countdown = Math.max(0, this.countdown - 1);
        this.deps.onChange?.();
        if (this.countdown > 0) this.tick(attempt);
      }, 1000),
    };
  }

  private ended(attempt: number) {
    if (attempt !== this.attempt || !this.playing) return;
    this.playing = false;
    this.clear();
    this.settle("ready");
  }

  private failed(attempt: number, error: unknown) {
    if (attempt !== this.attempt || !this.playing) return;
    this.halt();
    this.settle("error", interrupted(error));
  }

  private settle(state: RehearsalState, problem?: Problem) {
    this.state = state;
    this.problem = problem;
    this.countdown = 0;
    this.deps.onChange?.();
  }

  private clear() {
    if (!this.timer) return;
    const clear = this.deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    clear(this.timer.handle);
    this.timer = undefined;
  }

  /** Stops the countdown and any playback this rehearsal started. */
  private halt() {
    this.clear();
    if (!this.playing) return;
    this.playing = false;
    try { this.deps.stop(); } catch { /* playback is already gone */ }
  }
}

function samePlan(a: Plan, b: Plan): boolean {
  return a.target.start === b.target.start && a.target.end === b.target.end
    && a.leadIn.start === b.leadIn.start && a.leadIn.editedDurationSeconds === b.leadIn.editedDurationSeconds;
}
