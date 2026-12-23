export type Word = { text: string; start: number; end: number };
export type Selection = { start: number; end: number };
export type Take = { id: string; durationSeconds: number; words: Word[]; trimStart: number; trimEnd: number };
export type Problem = { kind: "permission-denied"; message: string };
export type FailReason =
  | "invalid-selection" | "no-selection" | "invalid-take" | "duplicate-take"
  | "invalid-trim" | "unknown-take" | "nothing-committed";
export type Result = { ok: true } | { ok: false; reason: FailReason; message: string };
export type Comparison = { originalDurationSeconds: number; takeDurationSeconds: number; deltaSeconds: number };
export type ExportPlan = { format: "wav" | "mp3"; durationSeconds: number; captionWords: Word[] };
export type Snapshot = {
  durationSeconds: number;
  selection: Selection | null;
  takes: Take[];
  committedTakeId: string | null;
  problem: Problem | null;
  outputDurationSeconds: number;
  captionWords: Word[];
};

const fail = (reason: FailReason, message: string): Result => ({ ok: false, reason, message });
const OK: Result = { ok: true };
const num = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
const copyWords = (words: Word[]): Word[] => words.map((w) => ({ text: w.text, start: w.start, end: w.end }));
const validWord = (w: Word) => !!w && typeof w.text === "string" && num(w.start) && num(w.end) && w.start >= 0 && w.end >= w.start;

export class RetakeWorkflow {
  private readonly duration: number;
  private readonly words: Word[];
  private selection: Selection | null = null;
  private takes: Take[] = [];
  private committed: string | null = null;
  private problem: Problem | null = null;

  constructor(durationSeconds: number, words: Word[] = []) {
    if (!num(durationSeconds) || durationSeconds <= 0) throw new RangeError("durationSeconds must be a positive number");
    this.duration = durationSeconds;
    this.words = copyWords(words);
  }

  select(start: number, end: number): Result {
    if (!num(start) || !num(end) || start < 0 || end > this.duration || start >= end) {
      return fail("invalid-selection", "Selection must be within the recording and end after it starts.");
    }
    this.selection = { start, end };
    return OK;
  }

  addTake(input: { id: string; durationSeconds: number; words?: Word[] }): Result {
    if (!this.selection) return fail("no-selection", "Select the section to replace before recording a take.");
    if (!input || typeof input.id !== "string" || input.id === "") return fail("invalid-take", "A take needs an id.");
    if (!num(input.durationSeconds) || input.durationSeconds <= 0) return fail("invalid-take", "The take is empty.");
    const words = input.words ?? [];
    if (!Array.isArray(words) || !words.every(validWord)) return fail("invalid-take", "The take has invalid words.");
    if (this.takes.some((t) => t.id === input.id)) return fail("duplicate-take", `Take ${input.id} already exists.`);
    this.takes.push({ id: input.id, durationSeconds: input.durationSeconds, words: copyWords(words), trimStart: 0, trimEnd: input.durationSeconds });
    this.problem = null;
    return OK;
  }

  trimTake(id: string, start: number, end: number): Result {
    const take = this.takes.find((t) => t.id === id);
    if (!take) return fail("unknown-take", `Unknown take ${id}.`);
    if (!num(start) || !num(end) || start < 0 || end > take.durationSeconds || start >= end) {
      return fail("invalid-trim", "Trim must be within the take and end after it starts.");
    }
    take.trimStart = start;
    take.trimEnd = end;
    return OK;
  }

  compare(id: string): Comparison | null {
    const take = this.takes.find((t) => t.id === id);
    if (!take || !this.selection) return null;
    const original = this.selection.end - this.selection.start;
    const kept = take.trimEnd - take.trimStart;
    return { originalDurationSeconds: original, takeDurationSeconds: kept, deltaSeconds: kept - original };
  }

  commit(id: string): Result {
    if (!this.takes.some((t) => t.id === id)) return fail("unknown-take", `Unknown take ${id}.`);
    this.committed = id;
    return OK;
  }

  revert(): Result {
    if (this.committed === null) return fail("nothing-committed", "There is no committed take to revert.");
    this.committed = null;
    return OK;
  }

  permissionDenied(message = "Microphone permission was denied."): Result {
    this.problem = { kind: "permission-denied", message };
    return OK;
  }

  exportPlan(format: "wav" | "mp3"): ExportPlan {
    const { outputDurationSeconds, captionWords } = this.output();
    return { format, durationSeconds: outputDurationSeconds, captionWords };
  }

  snapshot(): Snapshot {
    const { outputDurationSeconds, captionWords } = this.output();
    return {
      durationSeconds: this.duration,
      selection: this.selection ? { ...this.selection } : null,
      takes: this.takes.map((t) => ({ ...t, words: copyWords(t.words) })),
      committedTakeId: this.committed,
      problem: this.problem ? { ...this.problem } : null,
      outputDurationSeconds,
      captionWords,
    };
  }

  serialize(): string {
    return JSON.stringify({
      duration: this.duration, words: this.words, selection: this.selection,
      takes: this.takes, committed: this.committed, problem: this.problem,
    });
  }

  static restore(json: string): RetakeWorkflow {
    const d = JSON.parse(json);
    const wf = new RetakeWorkflow(d.duration, d.words);
    wf.selection = d.selection ? { ...d.selection } : null;
    wf.takes = (d.takes ?? []).map((t: Take) => ({ ...t, words: copyWords(t.words) }));
    wf.committed = d.committed ?? null;
    wf.problem = d.problem ? { ...d.problem } : null;
    return wf;
  }

  private output(): { outputDurationSeconds: number; captionWords: Word[] } {
    const take = this.committed ? this.takes.find((t) => t.id === this.committed) : undefined;
    if (!take || !this.selection) return { outputDurationSeconds: this.duration, captionWords: copyWords(this.words) };
    const { start, end } = this.selection;
    const kept = take.trimEnd - take.trimStart;
    const shift = kept - (end - start);
    const before = this.words.filter((w) => w.end <= start);
    const after = this.words.filter((w) => w.start >= end).map((w) => ({ ...w, start: w.start + shift, end: w.end + shift }));
    const inserted: Word[] = [];
    for (const w of take.words) {
      const s = Math.max(w.start, take.trimStart);
      const e = Math.min(w.end, take.trimEnd);
      if (e <= s && !(w.start === w.end && w.start >= take.trimStart && w.start <= take.trimEnd)) continue;
      inserted.push({ text: w.text, start: start + (s - take.trimStart), end: start + (e - take.trimStart) });
    }
    return { outputDurationSeconds: this.duration + shift, captionWords: [...before, ...inserted, ...after] };
  }
}
