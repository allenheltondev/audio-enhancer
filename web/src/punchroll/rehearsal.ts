// Punch and roll rehearsal (#21). Pure: no React/DOM. Picks the passage to re-record, works out the
// edited lead-in that plays before it, and runs the lead-in + countdown through injected playback.
import { toEditedTime, toOriginalTime } from "../transcript/cuts";

export interface Selection { start: number; end: number; text?: string }
export interface LeadIn { start: number; end: number; editedDurationSeconds: number }
export type Problem = { code: string; message: string };
export interface RehearsalInput {
  selection: Selection;
  duration: number;
  cuts?: readonly { start: number; end: number }[];
  inserts?: readonly { at: number; duration: number }[];
  leadInSeconds?: number;
}

/** The longest lead-in, in seconds of edited audio. */
export const MAX_LEAD_IN = 5;

const fin = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
/** Removes float noise (e.g. 3.0000000000000004) so ceil does not add a second. */
const round = (x: number) => Math.round(x * 1e6) / 1e6;

export function selectionFromWords(words: readonly { text: string; start: number; end: number }[] | null | undefined,
  firstIndex: number, lastIndex: number): { ok: true; selection: Selection } | { ok: false; code: string; message: string } {
  if (!words || words.length === 0)
    return { ok: false, code: "missing-transcript", message: "There is no transcript to choose a passage from." };
  if (!Number.isInteger(firstIndex) || !Number.isInteger(lastIndex) || firstIndex < 0 || lastIndex >= words.length || firstIndex > lastIndex)
    return { ok: false, code: "invalid-range", message: "The selected words are not a valid passage." };
  const first = words[firstIndex]!;
  const last = words[lastIndex]!;
  return {
    ok: true,
    selection: { start: first.start, end: last.end, text: words.slice(firstIndex, lastIndex + 1).map((w) => w.text).join(" ") },
  };
}

export function planRehearsal(input: RehearsalInput):
  { ok: true; target: Selection; leadIn: LeadIn; countdownSeconds: number } | { ok: false; code: string; message: string } {
  const { selection, duration, cuts = [], inserts = [], leadInSeconds = MAX_LEAD_IN } = input ?? {} as RehearsalInput;
  if (!selection || !fin(selection.start) || !fin(selection.end) || !fin(duration)
    || selection.start < 0 || selection.start >= selection.end || selection.end > duration)
    return { ok: false, code: "invalid-range", message: "Choose a passage inside the recording to re-record." };
  if (!fin(leadInSeconds) || leadInSeconds < 0)
    return { ok: false, code: "invalid-lead-in", message: "The lead-in length must be zero or more seconds." };

  const target: Selection = { start: selection.start, end: selection.end };
  if (selection.text !== undefined) target.text = selection.text;

  // Work in edited time: cuts before the target shorten what is heard, inserted pauses lengthen it.
  const targetEdited = toEditedTime(cuts, target.start, inserts);
  const length = round(Math.max(0, Math.min(MAX_LEAD_IN, leadInSeconds, targetEdited)));
  const start = length > 0 ? Math.min(target.start, Math.max(0, toOriginalTime(cuts, targetEdited - length, inserts))) : target.start;
  return {
    ok: true,
    target,
    leadIn: { start, end: target.start, editedDurationSeconds: length },
    countdownSeconds: Math.ceil(length),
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

const describe = (error: unknown) => {
  const detail = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return `Playback stopped before the lead-in finished${detail ? ` (${detail})` : ""}. Try again.`;
};

export class PunchRehearsal {
  private state: RehearsalState = "idle";
  private target?: Selection;
  private leadIn?: LeadIn;
  private countdown = 0;
  private problem?: Problem;
  private lastInput?: RehearsalInput;
  private timer: unknown;
  private hasTimer = false;
  /** Bumped whenever a run ends or a new one begins, so late callbacks from an old run are ignored. */
  private run = 0;
  private disposed = false;

  constructor(private readonly deps: RehearsalDeps) {}

  snapshot(): RehearsalSnapshot {
    const s: RehearsalSnapshot = { state: this.state, countdownSeconds: this.countdown };
    if (this.target) s.target = { ...this.target };
    if (this.leadIn) s.leadIn = { ...this.leadIn };
    if (this.problem) s.problem = { ...this.problem };
    return s;
  }

  async start(input: RehearsalInput): Promise<boolean> {
    if (this.disposed) return false;
    if (this.state === "playing-lead-in") return true; // already rehearsing: never replay
    return this.begin(input);
  }

  cancel(): void {
    if (this.state !== "playing-lead-in") return;
    this.run++;
    this.clearTick();
    this.state = "cancelled";
    this.deps.stop();
  }

  async retry(): Promise<boolean> {
    if (this.disposed || !this.lastInput) return false;
    if (this.state === "playing-lead-in") { this.run++; this.clearTick(); this.deps.stop(); this.state = "idle"; }
    return this.begin(this.lastInput);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const active = this.state === "playing-lead-in";
    this.run++;
    this.clearTick();
    if (active) { this.state = "cancelled"; this.deps.stop(); }
  }

  private async begin(input: RehearsalInput): Promise<boolean> {
    const run = ++this.run;
    this.clearTick();
    this.problem = undefined;
    const plan = planRehearsal(input);
    if (!plan.ok) {
      this.lastInput = undefined;
      this.target = this.leadIn = undefined;
      this.countdown = 0;
      this.state = "error";
      this.problem = { code: plan.code, message: plan.message };
      return false;
    }
    this.lastInput = input;
    this.target = plan.target;
    this.leadIn = plan.leadIn;
    this.countdown = plan.countdownSeconds;
    if (plan.leadIn.editedDurationSeconds <= 0) { this.countdown = 0; this.state = "ready"; return true; }

    this.state = "playing-lead-in";
    this.scheduleTick(run);
    let failed = false;
    const fail = (error: unknown) => {
      if (run !== this.run) return;
      failed = true;
      this.run++;
      this.clearTick();
      this.state = "error";
      this.problem = { code: "playback-failed", message: describe(error) };
      try { this.deps.stop(); } catch { /* already failing */ }
    };
    try {
      const played = this.deps.play({ from: plan.leadIn.start, to: plan.leadIn.end }, () => {
        if (run !== this.run) return;
        this.run++;
        this.clearTick();
        this.countdown = 0;
        this.state = "ready";
      }, fail);
      if (played && typeof (played as Promise<void>).then === "function") await played;
    } catch (error) {
      fail(error);
    }
    return !failed;
  }

  private scheduleTick(run: number) {
    const set = this.deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
    this.hasTimer = true;
    this.timer = set(() => {
      this.hasTimer = false;
      if (run !== this.run || this.state !== "playing-lead-in") return;
      if (this.countdown > 0) this.countdown--;
      this.scheduleTick(run);
    }, 1000);
  }

  private clearTick() {
    if (!this.hasTimer) return;
    this.hasTimer = false;
    (this.deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>)))(this.timer);
  }
}
