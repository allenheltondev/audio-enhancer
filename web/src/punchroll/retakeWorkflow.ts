export interface CaptionWord { text: string; start: number; end: number }
export interface TakeInput { id: string; durationSeconds: number; words?: CaptionWord[] }
export interface Take {
  id: string;
  durationSeconds: number;
  words: CaptionWord[];
  trimStart: number;
  trimEnd: number;
}
export interface Selection { start: number; end: number }
export interface Problem { kind: "permission-denied"; message: string }
export type Result = { ok: true } | { ok: false; reason: string; message: string };
export interface Comparison {
  originalDurationSeconds: number;
  takeDurationSeconds: number;
  deltaSeconds: number;
}
export interface ExportPlan {
  format: "wav" | "mp3";
  durationSeconds: number;
  captionWords: CaptionWord[];
}
export interface Snapshot {
  durationSeconds: number;
  selection: Selection | null;
  takes: Take[];
  committedTakeId: string | null;
  problem: Problem | null;
  outputDurationSeconds: number;
  captionWords: CaptionWord[];
}

const OK: Result = { ok: true };
const fail = (reason: string, message: string): Result => ({ ok: false, reason, message });
const num = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
const copyWords = (w: CaptionWord[]): CaptionWord[] => w.map((x) => ({ text: x.text, start: x.start, end: x.end }));
const copyTake = (t: Take): Take => ({ ...t, words: copyWords(t.words) });

export class RetakeWorkflow {
  private selection: Selection | null = null;
  private takes: Take[] = [];
  private committedTakeId: string | null = null;
  private problem: Problem | null = null;
  private readonly duration: number;
  private readonly words: CaptionWord[];

  constructor(durationSeconds: number, words: CaptionWord[]) {
    if (!num(durationSeconds) || durationSeconds <= 0) throw new RangeError("durationSeconds must be positive");
    this.duration = durationSeconds;
    this.words = copyWords(words);
  }

  select(start: number, end: number): Result {
    if (!num(start) || !num(end) || start < 0 || end <= start || end > this.duration) {
      return fail("invalid-selection", "Selection must satisfy 0 <= start < end <= duration.");
    }
    this.selection = { start, end };
    return OK;
  }

  addTake(input: TakeInput): Result {
    if (!this.selection) return fail("no-selection", "Select a range before adding a take.");
    if (!input || typeof input.id !== "string" || input.id === "") return fail("invalid-take", "Take needs an id.");
    if (!num(input.durationSeconds) || input.durationSeconds <= 0) return fail("empty-take", "Take has no audio.");
    if (this.takes.some((t) => t.id === input.id)) return fail("duplicate-take", `Take ${input.id} already exists.`);
    this.takes.push({
      id: input.id,
      durationSeconds: input.durationSeconds,
      words: copyWords(input.words ?? []),
      trimStart: 0,
      trimEnd: input.durationSeconds,
    });
    this.problem = null;
    return OK;
  }

  trimTake(id: string, start: number, end: number): Result {
    const take = this.takes.find((t) => t.id === id);
    if (!take) return fail("unknown-take", `Unknown take ${id}.`);
    if (!num(start) || !num(end) || start < 0 || end <= start || end > take.durationSeconds) {
      return fail("invalid-trim", "Trim must satisfy 0 <= start < end <= take duration.");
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
    this.committedTakeId = id;
    return OK;
  }

  revert(): Result {
    if (this.committedTakeId === null) return fail("nothing-committed", "No take is committed.");
    this.committedTakeId = null;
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
      takes: this.takes.map(copyTake),
      committedTakeId: this.committedTakeId,
      problem: this.problem ? { ...this.problem } : null,
      outputDurationSeconds,
      captionWords,
    };
  }

  serialize(): string {
    return JSON.stringify({
      durationSeconds: this.duration,
      words: this.words,
      selection: this.selection,
      takes: this.takes,
      committedTakeId: this.committedTakeId,
      problem: this.problem,
    });
  }

  static restore(json: string): RetakeWorkflow {
    const d = JSON.parse(json);
    const wf = new RetakeWorkflow(d.durationSeconds, d.words ?? []);
    if (d.selection) {
      const r = wf.select(d.selection.start, d.selection.end);
      if (!r.ok) throw new Error(r.message);
    }
    for (const t of d.takes ?? []) {
      const a = wf.addTake({ id: t.id, durationSeconds: t.durationSeconds, words: t.words });
      if (!a.ok) throw new Error(a.message);
      const r = wf.trimTake(t.id, t.trimStart, t.trimEnd);
      if (!r.ok) throw new Error(r.message);
    }
    if (d.committedTakeId != null) {
      const r = wf.commit(d.committedTakeId);
      if (!r.ok) throw new Error(r.message);
    }
    wf.problem = d.problem ? { kind: "permission-denied", message: String(d.problem.message) } : null;
    return wf;
  }

  private output(): { outputDurationSeconds: number; captionWords: CaptionWord[] } {
    const take = this.takes.find((t) => t.id === this.committedTakeId);
    const sel = this.selection;
    if (!take || !sel) return { outputDurationSeconds: this.duration, captionWords: copyWords(this.words) };
    const kept = take.trimEnd - take.trimStart;
    const delta = kept - (sel.end - sel.start);
    const out: CaptionWord[] = [];
    for (const w of this.words) if (w.end <= sel.start) out.push({ ...w });
    for (const w of take.words) {
      const s = Math.max(w.start, take.trimStart);
      const e = Math.min(w.end, take.trimEnd);
      if (e <= s) continue;
      out.push({ text: w.text, start: sel.start + (s - take.trimStart), end: sel.start + (e - take.trimStart) });
    }
    for (const w of this.words) if (w.start >= sel.end) out.push({ text: w.text, start: w.start + delta, end: w.end + delta });
    return { outputDurationSeconds: this.duration + delta, captionWords: out };
  }
}
