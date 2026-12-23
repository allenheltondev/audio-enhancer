// Punch and roll: re-record a selected stretch of a narration and splice the new take in.
// Pure logic, no React, no DOM. Unit tested in retakeWorkflow.test.ts.
//
// The workflow holds the original recording (its duration and words), a selection of the
// stretch to retake, any number of takes recorded against that selection, and at most one
// committed take. Everything an export needs is derived from those, never stored separately:
//
// - A take's words are relative to the take's own start. Trimming a take keeps the window
//   [trim.start, trim.end) of it; the kept window is what gets spliced in, so trimming
//   changes the kept duration.
// - Committing a take replaces the selection with the take's kept window. The output grows
//   or shrinks by (kept window - selection), and every original word after the selection
//   moves by that same delta. Take words are clipped to the kept window and placed at the
//   selection's start; original words that intersect the selection are replaced by the take
//   and leave the captions. Committing a different take recomputes all of this.
// - With nothing committed the output is exactly the original: same duration, same words.
//   Reverting clears the commit only (takes, trims and the selection stay, so a take can be
//   committed again), and because the output is recomputed from the untouched original
//   words, a revert restores the original duration and words exactly.
//
// Mutations never throw: they return { ok: true } or { ok: false, reason, message }.
// The constructor and restore() throw only on input that cannot describe a recording at all
// (a negative or non-finite duration, malformed words, JSON that serialize() would never
// produce). Words are kept as { text, start, end } copies, so callers cannot mutate state
// through them and snapshots are always copies.
//
// A permission denial (the microphone was refused) is recorded as a problem without
// touching takes or the commit; the next successful addTake clears it, per the issue's
// contract. No other mutation clears it.

/** One recognized word. Times are in seconds. */
export interface PunchWord {
  text: string;
  start: number;
  end: number;
}

/** A range of seconds, on the original timeline or (for a trim) on a take's own timeline. */
export interface Selection {
  start: number;
  end: number;
}

/** A recorded take. `words` are relative to the take's start; `trim` is the kept window. */
export interface Take {
  id: string;
  durationSeconds: number;
  words: PunchWord[];
  trim: Selection | null;
}

/** What addTake accepts: a take's id, its length, and optionally its take-relative words. */
export interface NewTake {
  id: string;
  durationSeconds: number;
  words?: readonly PunchWord[];
}

/** Why the workflow cannot proceed right now. */
export interface Problem {
  kind: "permission-denied";
  message: string;
}

/** What every mutation returns. */
export type MutationResult = { ok: true } | { ok: false; reason: string; message: string };

/** A take's kept length against the selection it would replace. */
export interface Comparison {
  originalDurationSeconds: number;
  takeDurationSeconds: number;
  deltaSeconds: number;
}

/** What an export would render: the output's length and its caption words. */
export interface ExportPlan {
  format: "wav" | "mp3";
  durationSeconds: number;
  captionWords: PunchWord[];
}

/** The whole workflow state plus the derived output. Always a copy. */
export interface Snapshot {
  durationSeconds: number;
  selection: Selection | null;
  takes: Take[];
  committedTakeId: string | null;
  problem: Problem | null;
  outputDurationSeconds: number;
  captionWords: PunchWord[];
}

const PERMISSION_DENIED_MESSAGE = "Microphone permission was denied.";

const ok = (): MutationResult => ({ ok: true });
const fail = (reason: string, message: string): MutationResult => ({ ok: false, reason, message });

const isFiniteNumber = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

/**
 * Words as { text, start, end } copies, or null when any word is malformed. Only these three
 * fields are kept, so extra fields on the input never leak into snapshots or captions.
 */
function copyWords(input: unknown): PunchWord[] | null {
  if (!Array.isArray(input)) return null;
  const words: PunchWord[] = [];
  for (const w of input) {
    if (typeof w !== "object" || w === null) return null;
    const { text, start, end } = w as Record<string, unknown>;
    if (typeof text !== "string" || !isFiniteNumber(start) || !isFiniteNumber(end) || end < start) return null;
    words.push({ text, start, end });
  }
  return words;
}

export class RetakeWorkflow {
  private readonly durationSeconds: number;
  private readonly words: PunchWord[];
  private selection: Selection | null = null;
  private takes: Take[] = [];
  private committedTakeId: string | null = null;
  private problem: Problem | null = null;

  constructor(durationSeconds: number, words: readonly PunchWord[] = []) {
    if (!isFiniteNumber(durationSeconds) || durationSeconds < 0) {
      throw new Error(`RetakeWorkflow: durationSeconds must be a non-negative finite number, got ${durationSeconds}.`);
    }
    const copied = copyWords(words);
    if (!copied) {
      throw new Error("RetakeWorkflow: words must be an array of { text, start, end } with finite times and end >= start.");
    }
    this.durationSeconds = durationSeconds;
    this.words = copied;
  }

  /** Selects the stretch of the original to retake. Re-selecting recomputes the derived output. */
  select(start: number, end: number): MutationResult {
    if (!isFiniteNumber(start) || !isFiniteNumber(end) || start < 0 || end > this.durationSeconds || start >= end) {
      return fail(
        "invalid-selection",
        `Select a range inside the recording (0 to ${this.durationSeconds} seconds) with start before end.`,
      );
    }
    this.selection = { start, end };
    return ok();
  }

  /**
   * Adds a take recorded against the selection. A take needs a selection first, a positive
   * length and an id no other take has. A successful addTake clears a permission denial.
   */
  addTake(take: NewTake): MutationResult {
    if (!this.selection) {
      return fail("no-selection", "Select the range to retake before recording a take.");
    }
    if (typeof take !== "object" || take === null || typeof take.id !== "string" || take.id.length === 0) {
      return fail("invalid-take", "A take needs a non-empty id.");
    }
    const words = take.words === undefined ? [] : copyWords(take.words);
    if (!words) {
      return fail("invalid-take", "Take words must be { text, start, end } with finite times, relative to the take's start.");
    }
    if (!isFiniteNumber(take.durationSeconds) || take.durationSeconds <= 0) {
      return fail("empty-take", "A take must be longer than 0 seconds.");
    }
    if (this.takes.some((t) => t.id === take.id)) {
      return fail("duplicate-take", `A take with id "${take.id}" already exists.`);
    }
    this.takes.push({ id: take.id, durationSeconds: take.durationSeconds, words, trim: null });
    this.problem = null;
    return ok();
  }

  /** Keeps only [start, end) of a take. Trimming the committed take recomputes the output. */
  trimTake(id: string, start: number, end: number): MutationResult {
    const take = this.takes.find((t) => t.id === id);
    if (!take) return fail("unknown-take", `No take with id "${id}".`);
    if (!isFiniteNumber(start) || !isFiniteNumber(end) || start < 0 || end > take.durationSeconds || start >= end) {
      return fail(
        "invalid-trim",
        `Trim within the take (0 to ${take.durationSeconds} seconds) with start before end.`,
      );
    }
    take.trim = { start, end };
    return ok();
  }

  /** The take's kept length against the selection, or null when the take is unknown. */
  compare(id: string): Comparison | null {
    const take = this.takes.find((t) => t.id === id);
    if (!take || !this.selection) return null;
    const originalDurationSeconds = this.selection.end - this.selection.start;
    const takeDurationSeconds = take.trim ? take.trim.end - take.trim.start : take.durationSeconds;
    return { originalDurationSeconds, takeDurationSeconds, deltaSeconds: takeDurationSeconds - originalDurationSeconds };
  }

  /** Splices a take in over the selection. Committing another take switches the output to it. */
  commit(id: string): MutationResult {
    if (!this.takes.some((t) => t.id === id)) return fail("unknown-take", `No take with id "${id}".`);
    if (!this.selection) return fail("no-selection", "Select the range to retake before committing a take.");
    this.committedTakeId = id;
    return ok();
  }

  /** Clears the commit, restoring the original output exactly. Takes and selection stay. */
  revert(): MutationResult {
    if (this.committedTakeId === null) {
      return fail("nothing-committed", "No take is committed, so there is nothing to revert.");
    }
    this.committedTakeId = null;
    return ok();
  }

  /** Records that the microphone was refused. Loses no takes or commit. */
  permissionDenied(message?: string): MutationResult {
    this.problem = { kind: "permission-denied", message: message ?? PERMISSION_DENIED_MESSAGE };
    return ok();
  }

  /** What an export in `format` would render. Uncommitted, this is the original. */
  exportPlan(format: "wav" | "mp3"): ExportPlan {
    const { outputDurationSeconds, captionWords } = this.derive();
    return { format, durationSeconds: outputDurationSeconds, captionWords };
  }

  /** The whole state plus the derived output. Everything returned is a copy. */
  snapshot(): Snapshot {
    const { outputDurationSeconds, captionWords } = this.derive();
    return {
      durationSeconds: this.durationSeconds,
      selection: this.selection ? { ...this.selection } : null,
      takes: this.takes.map((take) => ({
        id: take.id,
        durationSeconds: take.durationSeconds,
        words: take.words.map((w) => ({ ...w })),
        trim: take.trim ? { ...take.trim } : null,
      })),
      committedTakeId: this.committedTakeId,
      problem: this.problem ? { ...this.problem } : null,
      outputDurationSeconds,
      captionWords,
    };
  }

  /** The state as JSON, for saving across a reload. restore() takes it back. */
  serialize(): string {
    return JSON.stringify({
      version: 1,
      durationSeconds: this.durationSeconds,
      words: this.words,
      selection: this.selection,
      takes: this.takes,
      committedTakeId: this.committedTakeId,
      problem: this.problem,
    });
  }

  /**
   * Rebuilds a workflow from serialize()'s JSON, replaying it through the same validated
   * mutations. Throws when the JSON is malformed or describes an impossible state.
   */
  static restore(json: string): RetakeWorkflow {
    let data: unknown;
    try {
      data = JSON.parse(json);
    } catch {
      throw new Error("RetakeWorkflow.restore: not valid JSON.");
    }
    if (typeof data !== "object" || data === null) {
      throw new Error("RetakeWorkflow.restore: expected an object.");
    }
    const record = data as Record<string, unknown>;
    if (record.version !== undefined && record.version !== 1) {
      throw new Error(`RetakeWorkflow.restore: unsupported version ${String(record.version)}.`);
    }
    const workflow = new RetakeWorkflow(record.durationSeconds as number, record.words as readonly PunchWord[]);
    const replay = (result: MutationResult) => {
      if (!result.ok) throw new Error(`RetakeWorkflow.restore: ${result.message}`);
    };
    if (record.selection !== undefined && record.selection !== null) {
      const selection = record.selection as Record<string, unknown>;
      replay(workflow.select(selection.start as number, selection.end as number));
    }
    const takes = record.takes ?? [];
    if (!Array.isArray(takes)) throw new Error("RetakeWorkflow.restore: takes must be an array.");
    for (const t of takes) {
      if (typeof t !== "object" || t === null) throw new Error("RetakeWorkflow.restore: a take must be an object.");
      const take = t as Record<string, unknown>;
      replay(
        workflow.addTake({
          id: take.id as string,
          durationSeconds: take.durationSeconds as number,
          words: take.words as readonly PunchWord[] | undefined,
        }),
      );
      if (take.trim !== undefined && take.trim !== null) {
        const trim = take.trim as Record<string, unknown>;
        replay(workflow.trimTake(take.id as string, trim.start as number, trim.end as number));
      }
    }
    if (record.committedTakeId !== undefined && record.committedTakeId !== null) {
      replay(workflow.commit(record.committedTakeId as string));
    }
    if (record.problem !== undefined && record.problem !== null) {
      const problem = record.problem as Record<string, unknown>;
      if (problem.kind !== "permission-denied" || typeof problem.message !== "string") {
        throw new Error("RetakeWorkflow.restore: unknown problem shape.");
      }
      workflow.permissionDenied(problem.message);
    }
    return workflow;
  }

  private committedTake(): Take | undefined {
    return this.takes.find((t) => t.id === this.committedTakeId);
  }

  /**
   * The output's duration and caption words, derived from the original, the selection and
   * the committed take. Original words ending at or before the selection start are unchanged;
   * words starting at or after the selection end move by delta (kept window - selection);
   * words intersecting the selection are replaced by the take. Take words are clipped to the
   * kept window and placed at the selection's start.
   */
  private derive(): { outputDurationSeconds: number; captionWords: PunchWord[] } {
    const take = this.committedTake();
    const selection = this.selection;
    if (!take || !selection) {
      return { outputDurationSeconds: this.durationSeconds, captionWords: this.words.map((w) => ({ ...w })) };
    }
    const window = take.trim ?? { start: 0, end: take.durationSeconds };
    const delta = window.end - window.start - (selection.end - selection.start);
    const before: PunchWord[] = [];
    const after: PunchWord[] = [];
    for (const word of this.words) {
      if (word.end <= selection.start) before.push({ ...word });
      else if (word.start >= selection.end) {
        after.push({ text: word.text, start: word.start + delta, end: word.end + delta });
      }
    }
    const spliced: PunchWord[] = [];
    for (const word of take.words) {
      const start = Math.max(word.start, window.start);
      const end = Math.min(word.end, window.end);
      if (end > start) {
        spliced.push({
          text: word.text,
          start: selection.start + start - window.start,
          end: selection.start + end - window.start,
        });
      }
    }
    return { outputDurationSeconds: this.durationSeconds + delta, captionWords: [...before, ...spliced, ...after] };
  }
}
