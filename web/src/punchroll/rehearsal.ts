// Punch-in rehearsal (#21). Pure planning plus a small controller with injected playback and timers:
// no React, DOM or audio element here. The lead-in is the edited audio that plays up to the target.
export interface Selection { start: number; end: number; text?: string }
export interface LeadIn { start: number; end: number; editedDurationSeconds: number }
export type Problem = { code: string; message: string };
export interface PlanInput {
  selection: Selection; duration: number;
  cuts?: readonly { start: number; end: number }[]; inserts?: readonly { at: number; duration: number }[];
  leadInSeconds?: number;
}
export type Plan = { ok: true; target: Selection; leadIn: LeadIn; countdownSeconds: number } | ({ ok: false } & Problem);

export const MAX_LEAD_IN_SECONDS = 5;
const ms = (x: number) => Math.round(x * 1000) / 1000;
const fin = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

export function selectionFromWords(words: readonly { text: string; start: number; end: number }[] | null | undefined,
  firstIndex: number, lastIndex: number): { ok: true; selection: Selection } | ({ ok: false } & Problem) {
  if (!Array.isArray(words) || words.length === 0)
    return { ok: false, code: "missing-transcript", message: "There is no transcript to select words from." };
  if (!Number.isInteger(firstIndex) || !Number.isInteger(lastIndex) || firstIndex < 0 || lastIndex >= words.length || firstIndex > lastIndex)
    return { ok: false, code: "invalid-range", message: "That word selection is outside the transcript." };
  const first = words[firstIndex]!, last = words[lastIndex]!;
  if (!fin(first.start) || !fin(last.end) || !(first.start < last.end) || first.start < 0)
    return { ok: false, code: "invalid-range", message: "The selected words have no usable timing." };
  const text = words.slice(firstIndex, lastIndex + 1).map((w) => w.text).join(" ");
  return { ok: true, selection: { start: first.start, end: last.end, text } };
}

export function planRehearsal(input: PlanInput): Plan {
  const { selection, duration } = input ?? ({} as PlanInput);
  if (!selection || !fin(selection.start) || !fin(selection.end) || !fin(duration)
    || selection.start < 0 || selection.start >= selection.end || selection.end > duration)
    return { ok: false, code: "invalid-range", message: "Choose a passage inside the recording to re-record." };
  const limit = input.leadInSeconds === undefined ? MAX_LEAD_IN_SECONDS : input.leadInSeconds;
  if (!fin(limit) || limit < 0)
    return { ok: false, code: "invalid-range", message: "The lead-in length must be zero or more seconds." };
  const budget = Math.min(limit, MAX_LEAD_IN_SECONDS);
  const cuts = (input.cuts ?? []).filter((c) => fin(c.start) && fin(c.end) && c.end > c.start);
  const inserts = (input.inserts ?? []).filter((i) => fin(i.at) && fin(i.duration) && i.duration > 0
    && !cuts.some((c) => i.at > c.start && i.at < c.end));

  // Walk back from the target, spending edited time: source outside cuts and whole added pauses.
  let pos = ms(selection.start);
  let remaining = budget;
  let edited = 0;
  let pausesDone = -1;
  for (let guard = 0; guard < 10000 && pos > 0 && remaining > 1e-9; guard++) {
    if (pausesDone !== pos) {
      pausesDone = pos;
      let blocked = false;
      for (const ins of inserts) {
        if (ms(ins.at) !== pos) continue;
        if (ins.duration <= remaining + 1e-9) { remaining -= ins.duration; edited += ins.duration; } else blocked = true;
      }
      if (blocked || remaining <= 1e-9) break;
    }
    const cut = cuts.find((c) => c.start < pos && pos <= c.end && ms(c.start) < pos);
    if (cut) { pos = ms(Math.max(0, cut.start)); continue; }
    let prev = 0;
    for (const c of cuts) if (ms(c.end) < pos) prev = Math.max(prev, ms(c.end));
    for (const i of inserts) if (ms(i.at) < pos) prev = Math.max(prev, ms(i.at));
    const take = Math.min(pos - prev, remaining);
    pos = ms(pos - take);
    remaining -= take;
    edited += take;
  }
  const editedDurationSeconds = ms(edited);
  const target: Selection = { ...selection };
  return {
    ok: true, target,
    leadIn: { start: pos, end: selection.start, editedDurationSeconds },
    countdownSeconds: Math.max(0, Math.ceil(editedDurationSeconds - 1e-9)) || 0,
  };
}

export type RehearsalState = "idle" | "playing-lead-in" | "ready" | "cancelled" | "error";
export interface RehearsalDeps {
  play(segment: { from: number; to: number }, onEnded: () => void, onError: (error: unknown) => void): void | Promise<void>;
  stop(): void;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
}
export interface RehearsalSnapshot {
  state: RehearsalState; target?: Selection; leadIn?: LeadIn; countdownSeconds: number; problem?: Problem;
}

export class PunchRehearsal {
  private state: RehearsalState = "idle";
  private target?: Selection;
  private leadIn?: LeadIn;
  private countdown = 0;
  private problem?: Problem;
  private last?: PlanInput;
  private timer: unknown;
  private hasTimer = false;
  private run = 0;
  private disposed = false;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  constructor(private readonly deps: RehearsalDeps) {
    this.setTimer = deps.setTimer ?? ((fn, delay) => setTimeout(fn, delay));
    this.clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  snapshot(): RehearsalSnapshot {
    const s: RehearsalSnapshot = { state: this.state, countdownSeconds: this.countdown };
    if (this.target) s.target = { ...this.target };
    if (this.leadIn) s.leadIn = { ...this.leadIn };
    if (this.problem) s.problem = { ...this.problem };
    return s;
  }

  async start(input: PlanInput): Promise<boolean> {
    if (this.disposed) return false;
    if (this.state === "playing-lead-in") return true;
    const plan = planRehearsal(input);
    if (!plan.ok) {
      this.stopTimer();
      this.run++;
      this.state = "error";
      this.problem = { code: plan.code, message: plan.message };
      this.target = undefined;
      this.leadIn = undefined;
      this.countdown = 0;
      this.last = undefined;
      return false;
    }
    this.last = input;
    return this.begin(plan);
  }

  cancel(): void {
    if (this.disposed) return;
    if (this.state === "playing-lead-in") {
      this.run++;
      this.stopTimer();
      this.deps.stop();
      this.state = "cancelled";
    } else if (this.state === "ready") {
      this.state = "cancelled";
    }
  }

  async retry(): Promise<boolean> {
    if (this.disposed || !this.last) return false;
    const plan = planRehearsal(this.last);
    if (!plan.ok) return false;
    if (this.state === "playing-lead-in") { this.run++; this.stopTimer(); this.deps.stop(); }
    return this.begin(plan);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.run++;
    this.stopTimer();
    if (this.state === "playing-lead-in") this.deps.stop();
    if (this.state !== "idle") this.state = "cancelled";
  }

  private async begin(plan: Extract<Plan, { ok: true }>): Promise<boolean> {
    const run = ++this.run;
    this.stopTimer();
    this.target = plan.target;
    this.leadIn = plan.leadIn;
    this.problem = undefined;
    if (plan.leadIn.editedDurationSeconds <= 0) {
      this.state = "ready";
      this.countdown = 0;
      return true;
    }
    this.state = "playing-lead-in";
    this.countdown = plan.countdownSeconds;
    this.schedule(run);
    const fail = (error: unknown) => {
      if (run !== this.run) return;
      this.run++;
      this.stopTimer();
      try { this.deps.stop(); } catch { /* already failed */ }
      this.state = "error";
      this.problem = { code: "playback-failed", message: `Playback stopped before the lead-in finished${reason(error)}. Try again.` };
    };
    try {
      const result = this.deps.play({ from: plan.leadIn.start, to: plan.leadIn.end }, () => {
        if (run !== this.run) return;
        this.stopTimer();
        this.state = "ready";
        this.countdown = 0;
      }, fail);
      if (result && typeof (result as Promise<void>).then === "function") await result;
    } catch (error) {
      fail(error);
    }
    const state = this.state as RehearsalState;
    return run === this.run ? state !== "error" : state === "ready" || state === "playing-lead-in";
  }

  private schedule(run: number) {
    this.hasTimer = true;
    this.timer = this.setTimer(() => {
      if (run !== this.run || this.state !== "playing-lead-in") return;
      this.hasTimer = false;
      this.countdown = Math.max(0, this.countdown - 1);
      if (this.countdown > 0) this.schedule(run);
    }, 1000);
  }

  private stopTimer() {
    if (this.hasTimer) this.clearTimer(this.timer);
    this.hasTimer = false;
    this.timer = undefined;
  }
}

function reason(error: unknown): string {
  const text = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return text ? ` (${text})` : "";
}
