export interface Word {
  text: string;
  start: number;
  end: number;
}

export interface Selection {
  start: number;
  end: number;
}

export interface Take {
  id: string;
  durationSeconds: number;
  words: Word[];
  trim: Selection;
}

export type FailureReason =
  | 'invalid-selection'
  | 'no-selection'
  | 'invalid-take'
  | 'duplicate-take'
  | 'invalid-trim'
  | 'unknown-take'
  | 'nothing-committed'
  | 'invalid-format';

export type Result = { ok: true } | { ok: false; reason: FailureReason; message: string };

export interface Problem {
  kind: 'permission-denied';
  message: string;
}

export interface Comparison {
  originalDurationSeconds: number;
  takeDurationSeconds: number;
  deltaSeconds: number;
}

export interface Snapshot {
  durationSeconds: number;
  selection: Selection | null;
  takes: Take[];
  committedTakeId: string | null;
  problem: Problem | null;
  outputDurationSeconds: number;
  captionWords: Word[];
}

export interface ExportPlan {
  format: 'wav' | 'mp3';
  durationSeconds: number;
  captionWords: Word[];
}

const OK: Result = { ok: true };
const fail = (reason: FailureReason, message: string): Result => ({ ok: false, reason, message });
const isNum = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const copyWords = (words: Word[]) => words.map((w) => ({ text: w.text, start: w.start, end: w.end }));
const validWord = (w: Word) =>
  !!w && typeof w.text === 'string' && isNum(w.start) && isNum(w.end) && w.start >= 0 && w.end >= w.start;

export class RetakeWorkflow {
  private readonly durationSeconds: number;
  private readonly words: Word[];
  private selection: Selection | null = null;
  private takes: Take[] = [];
  private committedTakeId: string | null = null;
  private problem: Problem | null = null;

  constructor(durationSeconds: number, words: Word[]) {
    if (!isNum(durationSeconds) || durationSeconds <= 0) {
      throw new RangeError('durationSeconds must be a positive number');
    }
    this.durationSeconds = durationSeconds;
    this.words = copyWords((words ?? []).filter(validWord));
  }

  select(start: number, end: number): Result {
    if (!isNum(start) || !isNum(end) || start < 0 || end <= start || end > this.durationSeconds) {
      return fail('invalid-selection', 'Selection must lie within the recording and have a positive length.');
    }
    this.selection = { start, end };
    return OK;
  }

  addTake(input: { id: string; durationSeconds: number; words?: Word[] }): Result {
    if (!this.selection) return fail('no-selection', 'Select a range before adding a take.');
    if (!input || typeof input.id !== 'string' || input.id === '') {
      return fail('invalid-take', 'A take needs an id.');
    }
    if (!isNum(input.durationSeconds) || input.durationSeconds <= 0) {
      return fail('invalid-take', 'A take must have a duration greater than zero.');
    }
    if (this.takes.some((t) => t.id === input.id)) {
      return fail('duplicate-take', `Take ${input.id} already exists.`);
    }
    const words = input.words ?? [];
    if (!Array.isArray(words) || !words.every(validWord)) {
      return fail('invalid-take', 'Take words are invalid.');
    }
    this.takes.push({
      id: input.id,
      durationSeconds: input.durationSeconds,
      words: copyWords(words),
      trim: { start: 0, end: input.durationSeconds },
    });
    this.problem = null;
    return OK;
  }

  trimTake(id: string, start: number, end: number): Result {
    const take = this.takes.find((t) => t.id === id);
    if (!take) return fail('unknown-take', `Unknown take ${id}.`);
    if (!isNum(start) || !isNum(end) || start < 0 || end <= start || end > take.durationSeconds) {
      return fail('invalid-trim', 'Trim must lie within the take and have a positive length.');
    }
    take.trim = { start, end };
    return OK;
  }

  compare(id: string): Comparison | null {
    const take = this.takes.find((t) => t.id === id);
    if (!take || !this.selection) return null;
    const original = this.selection.end - this.selection.start;
    const kept = take.trim.end - take.trim.start;
    return { originalDurationSeconds: original, takeDurationSeconds: kept, deltaSeconds: kept - original };
  }

  commit(id: string): Result {
    if (!this.takes.some((t) => t.id === id)) return fail('unknown-take', `Unknown take ${id}.`);
    this.committedTakeId = id;
    return OK;
  }

  revert(): Result {
    if (this.committedTakeId === null) return fail('nothing-committed', 'There is no committed take to revert.');
    this.committedTakeId = null;
    return OK;
  }

  permissionDenied(message = 'Microphone permission was denied.'): Result {
    this.problem = { kind: 'permission-denied', message };
    return OK;
  }

  exportPlan(format: 'wav' | 'mp3'): ExportPlan {
    if (format !== 'wav' && format !== 'mp3') throw new RangeError(`Unsupported format ${String(format)}`);
    const { outputDurationSeconds, captionWords } = this.output();
    return { format, durationSeconds: outputDurationSeconds, captionWords };
  }

  snapshot(): Snapshot {
    const { outputDurationSeconds, captionWords } = this.output();
    return {
      durationSeconds: this.durationSeconds,
      selection: this.selection ? { ...this.selection } : null,
      takes: this.takes.map((t) => ({
        id: t.id,
        durationSeconds: t.durationSeconds,
        words: copyWords(t.words),
        trim: { ...t.trim },
      })),
      committedTakeId: this.committedTakeId,
      problem: this.problem ? { ...this.problem } : null,
      outputDurationSeconds,
      captionWords,
    };
  }

  serialize(): string {
    return JSON.stringify({
      durationSeconds: this.durationSeconds,
      words: this.words,
      selection: this.selection,
      takes: this.takes,
      committedTakeId: this.committedTakeId,
      problem: this.problem,
    });
  }

  static restore(json: string): RetakeWorkflow {
    const data = JSON.parse(json);
    const flow = new RetakeWorkflow(data.durationSeconds, data.words);
    if (data.selection) {
      const r = flow.select(data.selection.start, data.selection.end);
      if (!r.ok) throw new Error(r.message);
    }
    for (const t of data.takes ?? []) {
      const r = flow.addTake(t);
      if (!r.ok) throw new Error(r.message);
      const tr = flow.trimTake(t.id, t.trim.start, t.trim.end);
      if (!tr.ok) throw new Error(tr.message);
    }
    if (data.committedTakeId != null) {
      const r = flow.commit(data.committedTakeId);
      if (!r.ok) throw new Error(r.message);
    }
    flow.problem = data.problem ? { kind: 'permission-denied', message: String(data.problem.message) } : null;
    return flow;
  }

  private output(): { outputDurationSeconds: number; captionWords: Word[] } {
    const take = this.committedTakeId ? this.takes.find((t) => t.id === this.committedTakeId) : undefined;
    const sel = this.selection;
    if (!take || !sel) {
      return { outputDurationSeconds: this.durationSeconds, captionWords: copyWords(this.words) };
    }
    const kept = take.trim.end - take.trim.start;
    const delta = kept - (sel.end - sel.start);
    const words: Word[] = [];
    for (const w of this.words) {
      if (w.end <= sel.start) words.push({ ...w });
    }
    for (const w of take.words) {
      const s = Math.max(w.start, take.trim.start);
      const e = Math.min(w.end, take.trim.end);
      if (e <= s && !(w.start === w.end && w.start >= take.trim.start && w.start <= take.trim.end)) continue;
      words.push({ text: w.text, start: sel.start + (s - take.trim.start), end: sel.start + (Math.max(e, s) - take.trim.start) });
    }
    for (const w of this.words) {
      if (w.start >= sel.end) words.push({ text: w.text, start: w.start + delta, end: w.end + delta });
    }
    return { outputDurationSeconds: this.durationSeconds + delta, captionWords: words };
  }
}
