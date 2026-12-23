// Punch and roll: re-record one stretch of a narration and splice the new take in.
//
// A RetakeWorkflow holds the original recording's duration and caption words, the selected stretch
// being retaken, the takes recorded against it (each optionally trimmed) and which take is committed.
// The output — duration and caption words — is never stored; it is derived from that state, so
// committing a different take, re-trimming a committed take or reverting just derives it again.
// A committed take replaces the selection: the output shifts by the kept trim minus the selection,
// the take's words (clipped to the trim) land at the selection's start and the words after the
// selection move by the same shift. With nothing committed the output is the original exactly.
//
// Pure logic: no DOM, no microphone. The recorder UI feeds it takes and reads snapshots, and
// serialize/restore carries a session over a reload. Mutations never throw; they return
// { ok: true } or { ok: false, reason, message }.

/** A caption word on a timeline, in seconds. Take words are relative to their take's start. */
export interface Word {
  text: string;
  start: number;
  end: number;
}

export interface Selection {
  start: number;
  end: number;
}

/** The part of a take that is kept, in the take's own time. */
export interface Trim {
  start: number;
  end: number;
}

export interface Take {
  id: string;
  durationSeconds: number;
  words: Word[];
  /** null while the whole take is kept. */
  trim: Trim | null;
}

export interface Problem {
  kind: "permission-denied";
  message: string;
}

export interface Snapshot {
  /** The original recording's duration, before any commit. */
  durationSeconds: number;
  selection: Selection | null;
  takes: Take[];
  committedTakeId: string | null;
  problem: Problem | null;
  /** What the output plays as now: the original, or the original with the committed take spliced in. */
  outputDurationSeconds: number;
  captionWords: Word[];
}

export interface ExportPlan {
  format: "wav" | "mp3";
  durationSeconds: number;
  captionWords: Word[];
}

export interface Comparison {
  /** The selected stretch's length: what the take would replace. */
  originalDurationSeconds: number;
  /** The take's kept length, after its trim. */
  takeDurationSeconds: number;
  /** What committing would add to the output: kept trim minus selection. */
  deltaSeconds: number;
}

export type MutationResult = { ok: true } | { ok: false; reason: string; message: string };

const DEFAULT_PERMISSION_MESSAGE = "Permission to use the microphone was denied.";

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** Well-formed words only, copied, so a caller cannot mutate the workflow's state through them. */
function copyWords(input: unknown): Word[] {
  if (!Array.isArray(input)) return [];
  const words: Word[] = [];
  for (const entry of input) {
    if (typeof entry !== "object" || entry === null) continue;
    const { text, start, end } = entry as Record<string, unknown>;
    if (typeof text !== "string" || !isFiniteNumber(start) || !isFiniteNumber(end) || start > end) continue;
    words.push({ text, start, end });
  }
  return words;
}

/** The take's kept length: its trim, or the whole take while untrimmed. */
function keptSeconds(take: Take): number {
  return take.trim ? take.trim.end - take.trim.start : take.durationSeconds;
}

export class RetakeWorkflow {
  private readonly durationSeconds: number;
  private readonly words: Word[];
  private selection: Selection | null = null;
  private takes: Take[] = [];
  private committedTakeId: string | null = null;
  private problem: Problem | null = null;

  constructor(durationSeconds: number, words: readonly Word[]) {
    if (!isFiniteNumber(durationSeconds) || durationSeconds < 0) {
      throw new Error(`RetakeWorkflow: durationSeconds must be a finite, non-negative number, got ${durationSeconds}`);
    }
    this.durationSeconds = durationSeconds;
    this.words = copyWords(words);
  }

  /** Selects the stretch of the original to retake. Changing it re-derives the output of any commit. */
  select(start: number, end: number): MutationResult {
    if (!isFiniteNumber(start) || !isFiniteNumber(end) || start < 0 || end > this.durationSeconds || start >= end) {
      return {
        ok: false,
        reason: "invalid-selection",
        message: `Select a range of the recording (0 to ${this.durationSeconds}s) whose start is before its end.`,
      };
    }
    this.selection = { start, end };
    return { ok: true };
  }

  /** Adds a take recorded against the selection. A successful take clears a permission denial. */
  addTake(input: { id: string; durationSeconds: number; words?: Word[] }): MutationResult {
    if (!this.selection) {
      return { ok: false, reason: "no-selection", message: "Select the stretch to retake before recording a take." };
    }
    const id = typeof input?.id === "string" ? input.id.trim() : "";
    const durationSeconds = input?.durationSeconds;
    if (!id || !isFiniteNumber(durationSeconds) || durationSeconds <= 0) {
      return { ok: false, reason: "empty-take", message: "A take needs an id and a positive duration." };
    }
    if (this.takes.some((take) => take.id === id)) {
      return { ok: false, reason: "duplicate-take", message: `A take with id "${id}" already exists.` };
    }
    this.takes.push({ id, durationSeconds, words: copyWords(input?.words), trim: null });
    this.problem = null;
    return { ok: true };
  }

  /** Keeps only `start`–`end` of the take. The kept length changes, so a commit re-derives. */
  trimTake(id: string, start: number, end: number): MutationResult {
    const take = this.takes.find((t) => t.id === id);
    if (!take) {
      return { ok: false, reason: "unknown-take", message: `No take with id "${id}".` };
    }
    if (!isFiniteNumber(start) || !isFiniteNumber(end) || start < 0 || end > take.durationSeconds || start >= end) {
      return {
        ok: false,
        reason: "invalid-trim",
        message: `Trim within the take (0 to ${take.durationSeconds}s) with a start before its end.`,
      };
    }
    take.trim = { start, end };
    return { ok: true };
  }

  /** The take's kept length against the selection's, or null when the take is unknown. */
  compare(id: string): Comparison | null {
    const take = this.takes.find((t) => t.id === id);
    if (!take || !this.selection) return null;
    const originalDurationSeconds = this.selection.end - this.selection.start;
    const takeDurationSeconds = keptSeconds(take);
    return { originalDurationSeconds, takeDurationSeconds, deltaSeconds: takeDurationSeconds - originalDurationSeconds };
  }

  /** Splices the take over the selection. Committing another take switches the commit. */
  commit(id: string): MutationResult {
    const take = this.takes.find((t) => t.id === id);
    if (!take) {
      return { ok: false, reason: "unknown-take", message: `No take with id "${id}".` };
    }
    if (!this.selection) {
      return { ok: false, reason: "no-selection", message: "Select the stretch to retake before committing a take." };
    }
    this.committedTakeId = take.id;
    return { ok: true };
  }

  /** Drops the commit; the output is the original again. Takes and selection are kept. */
  revert(): MutationResult {
    if (this.committedTakeId === null) {
      return { ok: false, reason: "nothing-committed", message: "No take is committed, so there is nothing to revert." };
    }
    this.committedTakeId = null;
    return { ok: true };
  }

  /** Records a microphone permission denial. Takes and any commit are left untouched. */
  permissionDenied(message?: string): MutationResult {
    this.problem = {
      kind: "permission-denied",
      message: typeof message === "string" && message.length > 0 ? message : DEFAULT_PERMISSION_MESSAGE,
    };
    return { ok: true };
  }

  /** What an export would contain now: the committed output, or the original while uncommitted. */
  exportPlan(format: "wav" | "mp3"): ExportPlan {
    const output = this.output();
    return { format, durationSeconds: output.durationSeconds, captionWords: output.words };
  }

  /** A copy of the whole state; mutating it changes nothing here. */
  snapshot(): Snapshot {
    const output = this.output();
    return {
      durationSeconds: this.durationSeconds,
      selection: this.selection ? { ...this.selection } : null,
      takes: this.takes.map((take) => ({
        id: take.id,
        durationSeconds: take.durationSeconds,
        words: take.words.map((word) => ({ ...word })),
        trim: take.trim ? { ...take.trim } : null,
      })),
      committedTakeId: this.committedTakeId,
      problem: this.problem ? { ...this.problem } : null,
      outputDurationSeconds: output.durationSeconds,
      captionWords: output.words,
    };
  }

  /** The state as JSON, for carrying the session over a reload. */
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
   * Rebuilds a workflow from `serialize()`'s output by replaying the same validated mutations, so
   * selection, takes, trims and the commit all survive. Throws when the JSON is unusable.
   */
  static restore(json: string): RetakeWorkflow {
    let data: unknown;
    try {
      data = JSON.parse(json);
    } catch {
      throw new Error("RetakeWorkflow.restore: not valid JSON.");
    }
    if (typeof data !== "object" || data === null) {
      throw new Error("RetakeWorkflow.restore: expected a serialized workflow.");
    }
    const record = data as Record<string, unknown>;
    if (record.version !== undefined && record.version !== 1) {
      throw new Error(`RetakeWorkflow.restore: unsupported version ${String(record.version)}.`);
    }
    const workflow = new RetakeWorkflow(record.durationSeconds as number, record.words as Word[]);

    const selection = record.selection;
    if (typeof selection === "object" && selection !== null) {
      const { start, end } = selection as Record<string, unknown>;
      if (isFiniteNumber(start) && isFiniteNumber(end)) workflow.select(start, end);
    }
    if (Array.isArray(record.takes)) {
      for (const entry of record.takes) {
        if (typeof entry !== "object" || entry === null) continue;
        const take = entry as Record<string, unknown>;
        const added = workflow.addTake({
          id: take.id as string,
          durationSeconds: take.durationSeconds as number,
          words: take.words as Word[],
        });
        if (!added.ok) continue;
        const trim = take.trim;
        if (typeof trim === "object" && trim !== null) {
          const { start, end } = trim as Record<string, unknown>;
          if (isFiniteNumber(start) && isFiniteNumber(end)) workflow.trimTake(take.id as string, start, end);
        }
      }
    }
    if (typeof record.committedTakeId === "string") workflow.commit(record.committedTakeId);
    const problem = record.problem;
    if (typeof problem === "object" && problem !== null) {
      const { kind, message } = problem as Record<string, unknown>;
      if (kind === "permission-denied") workflow.permissionDenied(typeof message === "string" ? message : undefined);
    }
    return workflow;
  }

  /**
   * The recording as it plays now. A committed take replaces the selection: words ending at or
   * before its start keep their times, words starting at or after its end move by the shift (kept
   * trim minus selection), words overlapping it are replaced by the take's words clipped to the
   * trim and placed at the selection's start. Anything else is the original, unchanged.
   */
  private output(): { durationSeconds: number; words: Word[] } {
    const take = this.committedTakeId === null ? undefined : this.takes.find((t) => t.id === this.committedTakeId);
    const selection = this.selection;
    if (!take || !selection) {
      return { durationSeconds: this.durationSeconds, words: this.words.map((word) => ({ ...word })) };
    }
    const trim = take.trim ?? { start: 0, end: take.durationSeconds };
    const deltaSeconds = keptSeconds(take) - (selection.end - selection.start);
    const words: Word[] = [];
    for (const word of this.words) {
      if (word.end <= selection.start) words.push({ ...word });
    }
    for (const word of take.words) {
      const start = Math.max(word.start, trim.start);
      const end = Math.min(word.end, trim.end);
      if (end > start) {
        words.push({
          text: word.text,
          start: selection.start + (start - trim.start),
          end: selection.start + (end - trim.start),
        });
      }
    }
    for (const word of this.words) {
      if (word.start >= selection.end) {
        words.push({ text: word.text, start: word.start + deltaSeconds, end: word.end + deltaSeconds });
      }
    }
    return { durationSeconds: this.durationSeconds + deltaSeconds, words };
  }
}
