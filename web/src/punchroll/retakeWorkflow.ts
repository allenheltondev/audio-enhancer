// Punch and roll as a state machine: pick a passage of a recording, record takes of it, trim and compare
// them, and commit one in the passage's place. There is no audio and no browser in here, so every step can
// be tested without a microphone. The page drives it, and keeps what serialize() returns for a reload.
//
// The recording's own length and words never change. What the file would hold is worked out from them each
// time, so switching takes never builds on the take before, and reverting gives back exactly the original.
//
// All times are in seconds. Words must be sorted by start time.
import type { ExportFormat, Word } from "../api/types";

/** A stretch of the recording, or of a take. */
export interface Span { start: number; end: number }

/** A recording of the selected passage. */
export interface Take {
  id: string;
  durationSeconds: number;
  /** Timed from the start of the take. Empty when it is not known what was said. */
  words: Word[];
  /** The part that is kept, timed from the start of the take: all of it until it is trimmed. */
  trim: Span;
}

export interface NewTake { id: string; durationSeconds: number; words?: readonly Word[] }

export interface Comparison {
  /** How long the passage is that the take would replace. */
  originalDurationSeconds: number;
  /** How long the kept part of the take is. */
  takeDurationSeconds: number;
  /** How much longer committing the take makes the recording; negative when it gets shorter. */
  deltaSeconds: number;
}

export interface Problem { kind: "permission-denied"; message: string }

export interface ExportPlan { format: ExportFormat; durationSeconds: number; captionWords: Word[] }

export interface RetakeSnapshot {
  /** How long the original recording is. */
  durationSeconds: number;
  selection: Span | null;
  takes: Take[];
  committedTakeId: string | null;
  /** Why recording could not start. Cleared by the next take. */
  problem: Problem | null;
  /** The length and the words with the committed take in place, or the original's when there is none. */
  outputDurationSeconds: number;
  captionWords: Word[];
}

export type RefusalReason =
  | "invalid-selection" | "no-selection" | "empty-take" | "duplicate-take" | "invalid-trim" | "unknown-take" | "nothing-committed";

/** What every change returns. Changes never throw, and a refused one leaves everything as it was. */
export type Outcome = { ok: true } | { ok: false; reason: RefusalReason; message: string };

/** What serialize() writes. A problem is left out: after a reload the browser is asked for the microphone again. */
type Saved = Pick<RetakeSnapshot, "durationSeconds" | "selection" | "takes" | "committedTakeId"> & { words: Word[] };

const DENIED = "The browser did not allow the microphone. Allow it for this site, then try again.";

export class RetakeWorkflow {
  private readonly words: readonly Word[];
  private selection: Span | null = null;
  private readonly takes: Take[] = [];
  private committedTakeId: string | null = null;
  private problem: Problem | null = null;

  constructor(private readonly durationSeconds: number, words: readonly Word[]) {
    this.words = copyWords(words);
  }

  /** Picks the passage to record again. Takes already recorded stay, and are measured against the new range. */
  select(start: number, end: number): Outcome {
    if (!isInside(start, end, this.durationSeconds)) {
      return refuse("invalid-selection", `Pick a passage inside the recording, between 0 and ${shown(this.durationSeconds)} seconds.`);
    }
    this.selection = { start, end };
    return { ok: true };
  }

  /** Adds a recording of the passage. Its words, when they are known, are timed from its own start. */
  addTake({ id, durationSeconds, words }: NewTake): Outcome {
    if (!this.selection) return refuse("no-selection", "Pick the passage to record again first.");
    if (!id || !Number.isFinite(durationSeconds) || durationSeconds <= 0) return refuse("empty-take", "Nothing was recorded, so there is no take to keep.");
    if (this.find(id)) return refuse("duplicate-take", `There already is a take "${id}".`);
    this.takes.push({ id, durationSeconds, words: copyWords(words ?? []), trim: { start: 0, end: durationSeconds } });
    this.problem = null;
    return { ok: true };
  }

  /** Keeps only start..end of a take, timed from its start. The rest is not lost: a later trim can widen it again. */
  trimTake(id: string, start: number, end: number): Outcome {
    const take = this.find(id);
    if (!take) return unknownTake(id);
    if (!isInside(start, end, take.durationSeconds)) {
      return refuse("invalid-trim", `Keep a part of the take between 0 and ${shown(take.durationSeconds)} seconds.`);
    }
    take.trim = { start, end };
    return { ok: true };
  }

  /** The kept part of a take next to the passage it would replace, or null when there is no such take. */
  compare(id: string): Comparison | null {
    const take = this.find(id);
    if (!take || !this.selection) return null;
    const originalDurationSeconds = lengthOf(this.selection);
    const takeDurationSeconds = lengthOf(take.trim);
    return { originalDurationSeconds, takeDurationSeconds, deltaSeconds: tidy(takeDurationSeconds - originalDurationSeconds) };
  }

  /** Puts a take in the passage's place, instead of the one that was there. */
  commit(id: string): Outcome {
    if (!this.find(id)) return unknownTake(id);
    this.committedTakeId = id;
    return { ok: true };
  }

  /** Puts the original passage back. The takes stay, to be committed again. */
  revert(): Outcome {
    if (this.committedTakeId === null) return refuse("nothing-committed", "No take is in use, so there is nothing to revert.");
    this.committedTakeId = null;
    return { ok: true };
  }

  /** Notes that the browser refused the microphone. Takes and the committed one are not touched. */
  permissionDenied(message?: string): Outcome {
    this.problem = { kind: "permission-denied", message: message || DENIED };
    return { ok: true };
  }

  /** What an export has to hold: the committed take in place, or with none the original. */
  exportPlan(format: ExportFormat): ExportPlan {
    return { format, ...this.output() };
  }

  /** Everything there is to show. A copy: changing it changes nothing here. */
  snapshot(): RetakeSnapshot {
    const { durationSeconds, captionWords } = this.output();
    return {
      durationSeconds: this.durationSeconds,
      selection: this.selection && { ...this.selection },
      takes: this.takes.map((take) => ({ ...take, words: copyWords(take.words), trim: { ...take.trim } })),
      committedTakeId: this.committedTakeId,
      problem: this.problem && { ...this.problem },
      outputDurationSeconds: durationSeconds,
      captionWords,
    };
  }

  serialize(): string {
    const { durationSeconds, words, selection, takes, committedTakeId } = this;
    return JSON.stringify({ durationSeconds, words: [...words], selection, takes, committedTakeId } satisfies Saved);
  }

  /** The workflow serialize() wrote, rebuilt through the same checks as the first time. Throws on any other text. */
  static restore(json: string): RetakeWorkflow {
    const saved = JSON.parse(json) as Saved;
    const workflow = new RetakeWorkflow(saved.durationSeconds, saved.words);
    if (saved.selection) workflow.select(saved.selection.start, saved.selection.end);
    for (const take of saved.takes) {
      workflow.addTake(take);
      workflow.trimTake(take.id, take.trim.start, take.trim.end);
    }
    if (saved.committedTakeId !== null) workflow.commit(saved.committedTakeId);
    return workflow;
  }

  private find(id: string): Take | undefined {
    return this.takes.find((take) => take.id === id);
  }

  private output(): Pick<ExportPlan, "durationSeconds" | "captionWords"> {
    const passage = this.selection;
    const take = this.takes.find((t) => t.id === this.committedTakeId);
    if (!passage || !take) return { durationSeconds: this.durationSeconds, captionWords: copyWords(this.words) };
    const delta = lengthOf(take.trim) - lengthOf(passage);
    return {
      durationSeconds: tidy(this.durationSeconds + delta),
      // A word the passage's edge runs through keeps the side that is still heard; one that reaches past both edges, its beginning.
      captionWords: [
        ...clip(this.words, { start: 0, end: passage.start }),
        ...shift(clip(take.words, take.trim), passage.start - take.trim.start),
        ...shift(clip(this.words.filter((word) => word.start >= passage.start), { start: passage.end, end: Infinity }), delta),
      ],
    };
  }
}

const refuse = (reason: RefusalReason, message: string): Outcome => ({ ok: false, reason, message });
const unknownTake = (id: string) => refuse("unknown-take", `There is no take "${id}".`);
/** Whether start..end is a stretch of something `length` long. */
const isInside = (start: number, end: number, length: number) =>
  Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end > start && end <= length;
/** Decimal seconds added up in binary leave dust (2.3000000000000003), so times worked out here are rounded to the nanosecond. */
const tidy = (seconds: number) => Math.round(seconds * 1e9) / 1e9;
const lengthOf = ({ start, end }: Span) => tidy(end - start);
/** For a message: rounded down, so the limit it names is one that is accepted. */
const shown = (seconds: number) => Math.floor(seconds * 100) / 100;

const copyWords = (words: readonly Word[]): Word[] => words.map((word) => ({ ...word }));
const shift = (words: readonly Word[], by: number): Word[] => words.map((word) => ({ ...word, start: tidy(word.start + by), end: tidy(word.end + by) }));

/** The words heard in a span, cut off at its edges. Drops the ones outside it, and any without a usable time. */
function clip(words: readonly Word[], span: Span): Word[] {
  return words
    .filter((word) => word.end >= word.start && word.start < span.end && (word.start >= span.start || word.end > span.start))
    .map((word) => ({ ...word, start: Math.max(word.start, span.start), end: Math.min(word.end, span.end) }));
}
