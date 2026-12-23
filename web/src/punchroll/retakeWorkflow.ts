// Punch-and-roll retake workflow: pure logic, no React, no DOM. Unit tested in retakeWorkflow.test.ts.
//
// A recording has an original duration and words. A selection marks the stretch to retake. Takes are
// new recordings of that stretch, each with its own duration and (take-relative) words. A take can be
// trimmed to keep only part of it. Committing a take replaces the selection with the take's kept
// portion: the output duration shifts by (kept trim - selection), take words are clipped to the trim
// and placed at the selection's start, and later words are offset by the same delta. Committing a
// different take recomputes from the original. Reverting restores the original exactly.

/** One recognized word. Times are in seconds. */
export interface Word {
  text: string;
  start: number;
  end: number;
}

/** A range of time, in seconds. */
export interface Range {
  start: number;
  end: number;
}

/** A recorded take of the selected stretch. Words are take-relative (they start from 0). */
export interface Take {
  id: string;
  durationSeconds: number;
  words: Word[];
  /** The kept range within the take, when trimmed. */
  trim?: Range;
}

/** Why the workflow cannot continue, when it can be explained to the user. */
export interface Problem {
  kind: "permission-denied";
  message: string;
}

/** The result of a mutation: ok, or the reason and a message for the user. Mutations never throw. */
export type Result = { ok: true } | { ok: false; reason: string; message: string };

/** What `compare` returns: the selection's duration against the take's kept duration. */
export interface Comparison {
  originalDurationSeconds: number;
  takeDurationSeconds: number;
  deltaSeconds: number;
}

/** What an export would render: the format, the output duration and the caption words timed to it. */
export interface ExportPlan {
  format: "wav" | "mp3";
  durationSeconds: number;
  captionWords: Word[];
}

/** A copy of the workflow's state, for rendering. Mutating it changes nothing. */
export interface Snapshot {
  /** The original recording's duration. */
  durationSeconds: number;
  selection: Range | null;
  takes: Take[];
  committedTakeId: string | null;
  problem: Problem | null;
  /** The duration of the output: the original, adjusted by the committed take. */
  outputDurationSeconds: number;
  /** The words of the output, timed to it. */
  captionWords: Word[];
}

/** Slack for times that went through rounding. */
const EPSILON = 0.0005;

const ok = (): Result => ({ ok: true });
const fail = (reason: string, message: string): Result => ({ ok: false, reason, message });

/** Why the microphone was blocked, when the browser did not say. */
const DEFAULT_DENIED_MESSAGE =
  "The browser is blocking the microphone for this site. Allow it from the address bar, then try again.";

export class RetakeWorkflow {
  private readonly originalDurationSeconds: number;
  private readonly originalWords: Word[];
  private selection: Range | null = null;
  private takes: Take[] = [];
  private committedTakeId: string | null = null;
  private problem: Problem | null = null;

  constructor(durationSeconds: number, words: Word[]) {
    this.originalDurationSeconds = durationSeconds;
    this.originalWords = words.map((w) => ({ ...w }));
  }

  /** Marks the stretch of the original to retake. Must lie within the recording and be longer than zero. */
  select(start: number, end: number): Result {
    if (!(end > start)) return fail("invalid-selection", "The selection must be longer than zero.");
    if (start < -EPSILON || end > this.originalDurationSeconds + EPSILON) {
      return fail("invalid-selection", "The selection must lie within the recording.");
    }
    this.selection = { start: Math.max(0, start), end: Math.min(this.originalDurationSeconds, end) };
    return ok();
  }

  /**
   * Adds a take of the selected stretch. Words are take-relative. A successful take clears a
   * permission denial: the microphone worked this time.
   */
  addTake(take: { id: string; durationSeconds: number; words?: Word[] }): Result {
    if (!this.selection) return fail("no-selection", "Select the stretch to retake before recording a take.");
    if (!(take.durationSeconds > 0)) return fail("empty-take", "The take is empty.");
    if (this.takes.some((t) => t.id === take.id)) return fail("duplicate-take", `A take named ${take.id} already exists.`);
    this.takes.push({
      id: take.id,
      durationSeconds: take.durationSeconds,
      words: (take.words ?? []).map((w) => ({ ...w })),
    });
    if (this.problem?.kind === "permission-denied") this.problem = null;
    return ok();
  }

  /** Trims a take to keep only [start, end) of it. Must lie within the take and be longer than zero. */
  trimTake(id: string, start: number, end: number): Result {
    const take = this.takes.find((t) => t.id === id);
    if (!take) return fail("unknown-take", `No take named ${id}.`);
    if (!(end > start)) return fail("invalid-trim", "The trim must be longer than zero.");
    if (start < -EPSILON || end > take.durationSeconds + EPSILON) {
      return fail("invalid-trim", "The trim must lie within the take.");
    }
    take.trim = { start: Math.max(0, start), end: Math.min(take.durationSeconds, end) };
    return ok();
  }

  /** The selection's duration against the take's kept duration, or null for an unknown take. */
  compare(id: string): Comparison | null {
    const take = this.takes.find((t) => t.id === id);
    if (!take || !this.selection) return null;
    const originalDurationSeconds = this.selection.end - this.selection.start;
    const takeDurationSeconds = this.keptDuration(take);
    return { originalDurationSeconds, takeDurationSeconds, deltaSeconds: takeDurationSeconds - originalDurationSeconds };
  }

  /** Commits a take: the output replaces the selection with the take's kept portion. */
  commit(id: string): Result {
    const take = this.takes.find((t) => t.id === id);
    if (!take) return fail("unknown-take", `No take named ${id}.`);
    if (!this.selection) return fail("no-selection", "Select the stretch to retake before committing a take.");
    this.committedTakeId = id;
    return ok();
  }

  /** Reverts the commit, restoring the original duration and words exactly. */
  revert(): Result {
    if (!this.committedTakeId) return fail("nothing-committed", "No take has been committed.");
    this.committedTakeId = null;
    return ok();
  }

  /** Records that the microphone was blocked. Takes and the commit are kept. */
  permissionDenied(message?: string): Result {
    this.problem = { kind: "permission-denied", message: message ?? DEFAULT_DENIED_MESSAGE };
    return ok();
  }

  /** What an export would render. Uncommitted, it is the original recording. */
  exportPlan(format: "wav" | "mp3"): ExportPlan {
    return { format, durationSeconds: this.outputDurationSeconds(), captionWords: this.captionWords() };
  }

  /** A copy of the state. Mutating the copy changes nothing here. */
  snapshot(): Snapshot {
    return {
      durationSeconds: this.originalDurationSeconds,
      selection: this.selection ? { ...this.selection } : null,
      takes: this.takes.map((t) => ({ ...t, words: t.words.map((w) => ({ ...w })), trim: t.trim ? { ...t.trim } : undefined })),
      committedTakeId: this.committedTakeId,
      problem: this.problem ? { ...this.problem } : null,
      outputDurationSeconds: this.outputDurationSeconds(),
      captionWords: this.captionWords(),
    };
  }

  /** The state as JSON, to survive a reload. */
  serialize(): string {
    return JSON.stringify({
      durationSeconds: this.originalDurationSeconds,
      words: this.originalWords,
      selection: this.selection,
      takes: this.takes,
      committedTakeId: this.committedTakeId,
      problem: this.problem,
    });
  }

  /** The workflow a `serialize` string holds. */
  static restore(json: string): RetakeWorkflow {
    const data = JSON.parse(json) as {
      durationSeconds: number;
      words: Word[];
      selection: Range | null;
      takes: Take[];
      committedTakeId: string | null;
      problem: Problem | null;
    };
    const workflow = new RetakeWorkflow(data.durationSeconds, data.words);
    workflow.selection = data.selection;
    workflow.takes = data.takes;
    workflow.committedTakeId = data.committedTakeId;
    workflow.problem = data.problem;
    return workflow;
  }

  /** How much of the take is kept after trimming. */
  private keptDuration(take: Take): number {
    return take.trim ? take.trim.end - take.trim.start : take.durationSeconds;
  }

  /** The committed take, if any. */
  private committedTake(): Take | undefined {
    return this.takes.find((t) => t.id === this.committedTakeId);
  }

  /** The duration of the output: the original, adjusted by the committed take. */
  private outputDurationSeconds(): number {
    const take = this.committedTake();
    if (!take || !this.selection) return this.originalDurationSeconds;
    const delta = this.keptDuration(take) - (this.selection.end - this.selection.start);
    return this.originalDurationSeconds + delta;
  }

  /**
   * The caption words of the output. Uncommitted, they are the original words. Committed, the
   * selection's words are replaced by the take's words (clipped to the trim, placed at the
   * selection's start) and later words are offset by the duration delta.
   */
  private captionWords(): Word[] {
    const take = this.committedTake();
    if (!take || !this.selection) return this.originalWords.map((w) => ({ ...w }));

    const sel = this.selection;
    const trimStart = take.trim?.start ?? 0;
    const trimEnd = take.trim?.end ?? take.durationSeconds;
    const delta = trimEnd - trimStart - (sel.end - sel.start);

    const words: Word[] = [];

    // Original words before the selection, unchanged.
    for (const word of this.originalWords) {
      if (word.end <= sel.start + EPSILON) words.push({ ...word });
    }

    // Take words clipped to the trim, placed at the selection's start.
    for (const word of take.words) {
      const start = Math.max(word.start, trimStart);
      const end = Math.min(word.end, trimEnd);
      if (end > start + EPSILON) {
        words.push({
          text: word.text,
          start: sel.start + (start - trimStart),
          end: sel.start + (end - trimStart),
        });
      }
    }

    // Original words after the selection, offset by the delta.
    for (const word of this.originalWords) {
      if (word.start >= sel.end - EPSILON) {
        words.push({ text: word.text, start: word.start + delta, end: word.end + delta });
      }
    }

    return words.sort((a, b) => a.start - b.start);
  }
}
