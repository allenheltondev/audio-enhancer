// Punch-in rehearsal (#21). Pure planning plus a small controller; no React/DOM.
// The lead-in is the edited audio just before the passage to re-record, so the speaker can
// hear what they will be punching into. Cuts are skipped and added pauses count as time.
export interface Selection { start: number; end: number; text?: string }
export interface LeadIn { start: number; end: number; editedDurationSeconds: number }
export type Problem = { code: string; message: string };
export interface RehearsalInput {
  selection: Selection; duration: number;
  cuts?: readonly { start: number; end: number }[];
  inserts?: readonly { at: number; duration: number }[];
  leadInSeconds?: number;
}
export type RehearsalPlan =
  | { ok: true; target: Selection; leadIn: LeadIn; countdownSeconds: number }
  | { ok: false; code: string; message: string };

/** The longest lead-in, in edited seconds. */
export const MAX_LEAD_IN_SECONDS = 5;

const fin = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const ms = (x: number) => Math.round(x * 1000) / 1000;

export function selectionFromWords(
  words: readonly { text: string; start: number; end: number }[] | null | undefined,
  firstIndex: number, lastIndex: number,
): { ok: true; selection: Selection } | { ok: false; code: string; message: string } {
  if (!words || words.length === 0)
    return { ok: false, code: "missing-transcript", message: "There is no transcript to select words from. Select a range on the waveform instead." };
  if (!Number.isInteger(firstIndex) || !Number.isInteger(lastIndex) || firstIndex < 0 || lastIndex >= words.length || firstIndex > lastIndex)
    return { ok: false, code: "invalid-range", message: "That selection is not a valid range of words." };
  const first = words[firstIndex]!, last = words[lastIndex]!;
  const text = words.slice(firstIndex, lastIndex + 1).map((w) => w.text).join(" ");
  return { ok: true, selection: { start: first.start, end: last.end, text } };
}

export function planRehearsal(input: RehearsalInput): RehearsalPlan {
  const sel = input?.selection;
  const duration = input?.duration;
  if (!sel || !fin(sel.start) || !fin(sel.end) || !fin(duration) || sel.start < 0 || sel.start >= sel.end || sel.end > duration)
    return { ok: false, code: "invalid-range", message: "Choose a passage that starts before it ends and lies inside the recording." };
  const lead = input.leadInSeconds === undefined ? MAX_LEAD_IN_SECONDS : input.leadInSeconds;
  if (!fin(lead) || lead < 0)
    return { ok: false, code: "invalid-range", message: "The lead-in length must be zero or more seconds." };
  const wanted = Math.min(lead, MAX_LEAD_IN_SECONDS);
  const t = sel.start;
  const cuts = (input.cuts ?? []).filter((c) => fin(c.start) && fin(c.end) && c.end > c.start)
    .map((c) => ({ start: c.start, end: c.end })).sort((a, b) => a.start - b.start);
  const inserts = (input.inserts ?? []).filter((i) => fin(i.at) && fin(i.duration) && i.duration > 0 && i.at <= t
    && !cuts.some((c) => i.at > c.start && i.at < c.end));

  // Pieces of edited audio before the target, in source order: kept source spans and pauses.
  type Piece = { kind: "src"; start: number; end: number } | { kind: "pause"; at: number; duration: number };
  const pieces: Piece[] = [];
  let pos = 0;
  const addSpan = (a: number, b: number) => {
    // Split the kept span at each insert inside it.
    let from = a;
    for (const i of inserts.filter((x) => x.at >= a && x.at < b).sort((x, y) => x.at - y.at)) {
      if (i.at > from) pieces.push({ kind: "src", start: from, end: i.at });
      pieces.push({ kind: "pause", at: i.at, duration: i.duration });
      from = i.at;
    }
    if (b > from) pieces.push({ kind: "src", start: from, end: b });
  };
  for (const c of cuts) {
    if (c.start >= t) break;
    if (c.start > pos) addSpan(pos, c.start);
    pos = Math.max(pos, Math.min(c.end, t));
  }
  if (t > pos) addSpan(pos, t);
  // An added pause sitting exactly at the target plays just before it.
  for (const i of inserts) if (i.at === t) pieces.push({ kind: "pause", at: i.at, duration: i.duration });

  let remaining = wanted;
  let from = t;
  for (let k = pieces.length - 1; k >= 0 && remaining > 1e-9; k--) {
    const p = pieces[k]!;
    if (p.kind === "src") {
      const len = p.end - p.start;
      if (remaining <= len) { from = p.end - remaining; remaining = 0; } else { from = p.start; remaining -= len; }
    } else {
      from = Math.min(from, p.at);
      remaining -= p.duration;
    }
  }
  const edited = ms(wanted - Math.max(0, remaining));
  const leadIn: LeadIn = edited <= 0
    ? { start: t, end: t, editedDurationSeconds: 0 }
    : { start: ms(Math.min(from, t)), end: t, editedDurationSeconds: edited };
  return { ok: true, target: { ...sel }, leadIn, countdownSeconds: Math.ceil(leadIn.editedDurationSeconds) };
}

export type RehearsalState = "idle" | "playing-lead-in" | "ready" | "cancelled" | "error";
export interface RehearsalSnapshot {
  state: RehearsalState; target?: Selection; leadIn?: LeadIn; countdownSeconds: number; problem?: Problem;
}
export interface RehearsalDeps {
  play(segment: { from: number; to: number }, onEnded: () => void, onError: (error: unknown) => void): void | Promise<void>;
  stop(): void;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
}

export class PunchRehearsal {
  private snap: RehearsalSnapshot = { state: "idle", countdownSeconds: 0 };
  private last: RehearsalInput | undefined;
  private run = 0;
  private timer: unknown;
  private hasTimer = false;
  private disposed = false;
  constructor(private readonly deps: RehearsalDeps) {}

  snapshot(): RehearsalSnapshot {
    const s = this.snap;
    return { ...s, target: s.target && { ...s.target }, leadIn: s.leadIn && { ...s.leadIn }, problem: s.problem && { ...s.problem } };
  }

  async start(input: RehearsalInput): Promise<boolean> {
    if (this.disposed) return false;
    if (this.snap.state === "playing-lead-in") return true;
    const plan = planRehearsal(input);
    if (!plan.ok) {
      this.halt();
      this.snap = { state: "error", countdownSeconds: 0, problem: { code: plan.code, message: plan.message } };
      return false;
    }
    this.last = input;
    return this.begin(plan);
  }

  cancel(): void {
    if (this.disposed || this.snap.state !== "playing-lead-in") return;
    this.halt();
    this.deps.stop();
    this.snap = { ...this.snap, state: "cancelled" };
  }

  async retry(): Promise<boolean> {
    if (this.disposed || !this.last) return false;
    if (this.snap.state === "playing-lead-in") return true;
    return this.start(this.last);
  }

  dispose(): void {
    if (this.disposed) return;
    const playing = this.snap.state === "playing-lead-in";
    this.disposed = true;
    this.halt();
    if (playing) this.deps.stop();
  }

  private async begin(plan: Extract<RehearsalPlan, { ok: true }>): Promise<boolean> {
    this.halt();
    const id = this.run;
    const { target, leadIn } = plan;
    if (leadIn.end - leadIn.start <= 0) {
      this.snap = { state: "ready", target, leadIn, countdownSeconds: 0 };
      return true;
    }
    this.snap = { state: "playing-lead-in", target, leadIn, countdownSeconds: plan.countdownSeconds };
    this.schedule(id);
    const fail = (error: unknown) => {
      if (id !== this.run || this.snap.state !== "playing-lead-in") return;
      this.halt();
      this.deps.stop();
      const detail = error instanceof Error && error.message ? ` (${error.message})` : "";
      this.snap = { state: "error", target, leadIn, countdownSeconds: 0,
        problem: { code: "playback-failed", message: `Playback was interrupted${detail}. Try the rehearsal again.` } };
    };
    const ended = () => {
      if (id !== this.run || this.snap.state !== "playing-lead-in") return;
      this.halt();
      this.snap = { state: "ready", target, leadIn, countdownSeconds: 0 };
    };
    try {
      const result = this.deps.play({ from: leadIn.start, to: leadIn.end }, ended, fail);
      if (result && typeof (result as Promise<void>).then === "function") await (result as Promise<void>).catch(fail);
    } catch (error) {
      fail(error);
    }
    return this.snap.state !== "error";
  }

  private schedule(id: number) {
    const set = this.deps.setTimer ?? ((fn, wait) => setTimeout(fn, wait));
    this.hasTimer = true;
    this.timer = set(() => {
      if (id !== this.run || this.snap.state !== "playing-lead-in") return;
      this.hasTimer = false;
      this.snap = { ...this.snap, countdownSeconds: Math.max(0, this.snap.countdownSeconds - 1) };
      if (this.snap.countdownSeconds > 0) this.schedule(id);
    }, 1000);
  }

  /** Invalidates callbacks from the current run and clears its timer. */
  private halt() {
    this.run++;
    if (this.hasTimer) {
      (this.deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>)))(this.timer);
      this.hasTimer = false;
    }
  }
}
