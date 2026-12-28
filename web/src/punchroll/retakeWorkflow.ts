// The punch-and-roll retake workflow as a pure state machine: select a passage of a recording, record
// takes for it, trim and compare them, commit one, export, revert. No React, no DOM, no audio.
// Unit tested in retakeWorkflow.test.ts.
//
// The recording is never changed. A commit only says which take stands in for the selection, and the
// output (its length and its caption words) is worked out from the originals whenever it is asked for.
// So trimming or switching the committed take moves the output with it, and reverting is exact.
//
// Times are seconds: of the recording for its words and the selection, of the take for a take's own
// words and trim.
import type { ExportFormat } from "../api/types";

export interface TimeRange { start: number; end: number }

export interface RetakeWord {
  text: string;
  start: number;
  end: number;
  speaker?: string;
}

export interface TakeInput {
  id: string;
  durationSeconds: number;
  /** What the take says, timed from the take's start. */
  words?: readonly RetakeWord[];
}

export interface Take {
  id: string;
  durationSeconds: number;
  words: RetakeWord[];
  /** The part of the take that is used: all of it until it is trimmed. */
  trim: TimeRange;
}

export type RetakeRefusal =
  | "invalid-selection" | "no-selection" | "invalid-take" | "empty-take" | "duplicate-take" | "unknown-take" | "invalid-trim" | "nothing-committed";

/** What every change returns. A refused change leaves everything as it was. */
export type RetakeResult = { ok: true } | { ok: false; reason: RetakeRefusal; message: string };

export interface RetakeComparison {
  /** The selected passage as it was recorded. */
  originalDurationSeconds: number;
  /** The take, trimmed. */
  takeDurationSeconds: number;
  /** What committing the take adds to the recording: negative when it is the shorter of the two. */
  deltaSeconds: number;
}

export interface RetakeExportPlan {
  format: ExportFormat;
  durationSeconds: number;
  captionWords: RetakeWord[];
}

export interface RetakeSnapshot {
  /** The original recording's length, whatever is committed. */
  durationSeconds: number;
  selection: TimeRange | null;
  /** Every take, in the order they were recorded. */
  takes: Take[];
  committedTakeId: string | null;
  problem: { kind: "permission-denied"; message: string } | null;
  /** The recording's length with the committed take in place. */
  outputDurationSeconds: number;
  /** The words of the output, timed on the output. */
  captionWords: RetakeWord[];
}

/** Slack for times that went through rounding (the API and the transcript keep milliseconds). */
const EPSILON = 0.0005;
const DENIED = "The browser is blocking the microphone for this site. Allow it from the address bar, then try again.";

const refuse = (reason: RetakeRefusal, message: string): RetakeResult => ({ ok: false, reason, message });
const lengthOf = (range: TimeRange) => range.end - range.start;
const copyWords = (words: readonly RetakeWord[]): RetakeWord[] => words.map((word) => ({ ...word }));
const isWord = (word: RetakeWord | undefined) =>
  typeof word?.text === "string" && Number.isFinite(word.start) && Number.isFinite(word.end) && word.end >= word.start;

/** start..end as a stretch of something `length` seconds long, or undefined when it is not one. */
function rangeWithin(start: number, end: number, length: number): TimeRange | undefined {
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end > length + EPSILON) return undefined;
  const range = { start, end: Math.min(end, length) };
  return range.end > range.start ? range : undefined;
}

/** What serialize() writes. */
interface SavedWorkflow {
  version: 1;
  durationSeconds: number;
  words: RetakeWord[];
  selection: TimeRange | null;
  takes: Take[];
  committedTakeId: string | null;
}

export class RetakeWorkflow {
  private readonly durationSeconds: number;
  private readonly words: readonly RetakeWord[];
  private selection: TimeRange | null = null;
  private takes: Take[] = [];
  private committedTakeId: string | null = null;
  private problem: RetakeSnapshot["problem"] = null;

  /** A length that is not known (NaN while audio loads) counts as none, so there is nothing to select. */
  constructor(durationSeconds: number, words: readonly RetakeWord[] = []) {
    this.durationSeconds = Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds : 0;
    this.words = copyWords(words);
  }

  /** Chooses the passage to replace. Takes and a commit stay, and apply to the new range. */
  select(start: number, end: number): RetakeResult {
    const range = rangeWithin(start, end, this.durationSeconds);
    if (!range) return refuse("invalid-selection", "Select a passage inside the recording that ends after it starts.");
    this.selection = range;
    return { ok: true };
  }

  /** Adds a recorded take, untrimmed and not committed. The microphone evidently works, so a problem with it is over. */
  addTake(take: TakeInput): RetakeResult {
    if (!this.selection) return refuse("no-selection", "Select the passage to record again first.");
    const { id, durationSeconds, words = [] } = take ?? {};
    if (typeof id !== "string" || !id) return refuse("invalid-take", "A take needs an id.");
    if (this.find(id)) return refuse("duplicate-take", `There already is a take "${id}".`);
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return refuse("empty-take", "Nothing was recorded. Check the microphone, then try again.");
    if (!Array.isArray(words) || !words.every(isWord)) return refuse("invalid-take", "Every word of a take needs its text, and an end that is not before its start.");
    this.takes.push({ id, durationSeconds, words: copyWords(words), trim: { start: 0, end: durationSeconds } });
    this.problem = null;
    return { ok: true };
  }

  /** Keeps only start..end of a take, measured from the take's start. Trimming again starts from the whole take. */
  trimTake(id: string, start: number, end: number): RetakeResult {
    const take = this.find(id);
    if (!take) return unknownTake(id);
    const trim = rangeWithin(start, end, take.durationSeconds);
    if (!trim) return refuse("invalid-trim", "Keep a part of the take that ends after it starts, inside what was recorded.");
    take.trim = trim;
    return { ok: true };
  }

  /** How a take, as trimmed, compares with the passage it would replace. Null for a take there is not. */
  compare(id: string): RetakeComparison | null {
    const take = this.find(id);
    if (!take || !this.selection) return null;
    const originalDurationSeconds = lengthOf(this.selection);
    const takeDurationSeconds = lengthOf(take.trim);
    return { originalDurationSeconds, takeDurationSeconds, deltaSeconds: takeDurationSeconds - originalDurationSeconds };
  }

  /** Puts a take in place of the selection, instead of the one committed before, if any. */
  commit(id: string): RetakeResult {
    if (!this.find(id)) return unknownTake(id);
    this.committedTakeId = id;
    return { ok: true };
  }

  /** Back to the original recording. The takes stay, and can be committed again. */
  revert(): RetakeResult {
    if (this.committedTakeId === null) return refuse("nothing-committed", "No take is committed, so there is nothing to revert.");
    this.committedTakeId = null;
    return { ok: true };
  }

  /** The browser would not let the microphone be used. Nothing recorded so far is affected. */
  permissionDenied(message?: string): RetakeResult {
    this.problem = { kind: "permission-denied", message: message || DENIED };
    return { ok: true };
  }

  /** What an export of the recording as it stands has to contain: the original when nothing is committed. */
  exportPlan(format: ExportFormat): RetakeExportPlan {
    return { format, ...this.output() };
  }

  snapshot(): RetakeSnapshot {
    const { durationSeconds: outputDurationSeconds, captionWords } = this.output();
    return {
      durationSeconds: this.durationSeconds,
      selection: this.selection && { ...this.selection },
      takes: this.takes.map((take) => ({ ...take, words: copyWords(take.words), trim: { ...take.trim } })),
      committedTakeId: this.committedTakeId,
      problem: this.problem && { ...this.problem },
      outputDurationSeconds,
      captionWords,
    };
  }

  /**
   * Everything needed to carry on after a reload. A denied microphone is left out: that is about this
   * visit, not the work, and the browser is asked again on the next one.
   */
  serialize(): string {
    const { durationSeconds, selection, takes, committedTakeId } = this;
    const saved: SavedWorkflow = { version: 1, durationSeconds, words: [...this.words], selection, takes, committedTakeId };
    return JSON.stringify(saved);
  }

  /**
   * The workflow serialize() saved. Pass `words` when the transcript may have been corrected since, to
   * use them in place of the saved ones. Throws when the text is not a saved workflow.
   */
  static restore(json: string, words?: readonly RetakeWord[]): RetakeWorkflow {
    const saved = JSON.parse(json) as SavedWorkflow | null;
    if (saved?.version !== 1) throw new Error("This is not a saved retake, or a newer version of the app saved it.");
    // Through the same checks as the first time, so a damaged save cannot become an impossible state.
    const apply = (result: RetakeResult) => { if (!result.ok) throw new Error(`The saved retake is damaged. ${result.message}`); };
    const workflow = new RetakeWorkflow(saved.durationSeconds, words ?? saved.words);
    if (saved.selection) apply(workflow.select(saved.selection.start, saved.selection.end));
    for (const take of saved.takes) {
      apply(workflow.addTake(take));
      apply(workflow.trimTake(take.id, take.trim.start, take.trim.end));
    }
    if (saved.committedTakeId !== null) apply(workflow.commit(saved.committedTakeId));
    return workflow;
  }

  private find(id: string): Take | undefined {
    return this.takes.find((take) => take.id === id);
  }

  /** The recording with the committed take in place of the selection. */
  private output(): { durationSeconds: number; captionWords: RetakeWord[] } {
    const take = this.committedTakeId === null ? undefined : this.find(this.committedTakeId);
    if (!take || !this.selection) return { durationSeconds: this.durationSeconds, captionWords: copyWords(this.words) };
    const { start, end } = this.selection;
    const { trim } = take;
    const shift = lengthOf(trim) - lengthOf(this.selection);
    const before: RetakeWord[] = [];
    const after: RetakeWord[] = [];
    for (const word of this.words) {
      // A word the selection cuts through stays for whatever part of it still plays.
      if (word.start < start - EPSILON) before.push({ ...word, end: Math.min(word.end, start) });
      if (word.end > end + EPSILON) after.push({ ...word, start: Math.max(word.start, end) + shift, end: word.end + shift });
    }
    const retaken = take.words
      .filter((word) => word.end > trim.start + EPSILON && word.start < trim.end - EPSILON)
      .map((word) => ({ ...word, start: start + (Math.max(word.start, trim.start) - trim.start), end: start + (Math.min(word.end, trim.end) - trim.start) }));
    return { durationSeconds: this.durationSeconds + shift, captionWords: [...before, ...retaken, ...after] };
  }
}

const unknownTake = (id: string) => refuse("unknown-take", `There is no take "${id}".`);
