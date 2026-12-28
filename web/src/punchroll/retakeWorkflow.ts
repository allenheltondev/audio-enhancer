// The retake workflow ("punch and roll") as plain state: choose a passage, record takes of it, trim
// and compare them, commit one, revert. No React, no DOM, no audio. Tested in retakeWorkflow.test.ts.
//
// Only the original and the choices are kept. The output (its length and its caption words) is worked
// out from them whenever it is asked for, so switching takes or trimming the committed one cannot
// drift, and reverting gives back the original exactly.
//
// Every change returns { ok: true }, or why it was refused with nothing changed. None of them throws.
import type { ExportFormat } from "../api/types";

export interface CaptionWord {
  text: string;
  /** Seconds. */
  start: number;
  end: number;
  speaker?: string;
}

export interface Range { start: number; end: number }

export interface Take {
  id: string;
  /** Length of the take as recorded. */
  durationSeconds: number;
  /** The part of the take that is kept: all of it until it is trimmed. */
  trim: Range;
  /** Timed from the start of the take, whatever its trim. */
  words: CaptionWord[];
}

export interface RetakeSnapshot {
  /** Length of the original recording. */
  durationSeconds: number;
  /** The passage of the original that the takes are for. */
  selection: Range | null;
  takes: Take[];
  committedTakeId: string | null;
  /** The browser refused the microphone. Stays until a take is recorded. */
  problem: { kind: "permission-denied"; message: string } | null;
  /** Length of the recording with the committed take in it: the original's when there is none. */
  outputDurationSeconds: number;
  /** The words of that recording, timed on it. */
  captionWords: CaptionWord[];
}

/** What an export of the recording has to contain. */
export interface ExportPlan {
  format: ExportFormat;
  durationSeconds: number;
  captionWords: CaptionWord[];
}

/** What `serialize` writes. */
interface SavedWorkflow extends Pick<RetakeSnapshot, "durationSeconds" | "selection" | "takes" | "committedTakeId"> {
  version: 1;
  words: readonly CaptionWord[];
}

export interface Comparison {
  /** Length of the passage in the original. */
  originalDurationSeconds: number;
  /** Length of what is kept of the take. */
  takeDurationSeconds: number;
  /** How much longer the recording gets with the take; negative when it gets shorter. */
  deltaSeconds: number;
}

export type RetakeRefusal = "invalid-selection" | "no-selection" | "invalid-take" | "empty-take" | "duplicate-take"
  | "unknown-take" | "invalid-trim" | "nothing-committed";
export type RetakeResult = { ok: true } | { ok: false; reason: RetakeRefusal; message: string };

const DENIED = "The browser is blocking the microphone for this site. Allow it, then try again.";

const refuse = (reason: RetakeRefusal, message: string): RetakeResult => ({ ok: false, reason, message });
const unknown = (id: string) => refuse("unknown-take", `There is no take called "${id}".`);
const lengthOf = (range: Range) => range.end - range.start;
const isRange = (start: number, end: number, limit: number) =>
  Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end > start && end <= limit;
/** Copies words, leaving out any without usable times: they cannot be captioned, or saved as JSON. */
const copyWords = (words: readonly CaptionWord[] | undefined): CaptionWord[] =>
  (Array.isArray(words) ? words as readonly CaptionWord[] : [])
    .filter((word) => Number.isFinite(word?.start) && Number.isFinite(word?.end)).map((word) => ({ ...word }));

export class RetakeWorkflow {
  private readonly words: readonly CaptionWord[];
  private selection: Range | null = null;
  private readonly takes: Take[] = [];
  private committedTakeId: string | null = null;
  private problem: RetakeSnapshot["problem"] = null;

  /** `words` are the original recording's, in order. */
  constructor(private readonly durationSeconds: number, words: readonly CaptionWord[] = []) {
    this.words = copyWords(words);
  }

  /** Chooses the passage of the original to replace. Takes already recorded are kept. */
  select(start: number, end: number): RetakeResult {
    if (!isRange(start, end, this.durationSeconds)) {
      return refuse("invalid-selection", "Choose a passage inside the recording that ends after it starts.");
    }
    this.selection = { start, end };
    return { ok: true };
  }

  /** Adds a recorded take. Its words are timed from the start of the take. */
  addTake(take: { id: string; durationSeconds: number; words?: readonly CaptionWord[] }): RetakeResult {
    if (!this.selection) return refuse("no-selection", "Choose the passage to replace before recording a take of it.");
    if (typeof take?.id !== "string" || !take.id) return refuse("invalid-take", "A take needs an id.");
    if (this.find(take.id)) return refuse("duplicate-take", `There is already a take called "${take.id}".`);
    const { id, durationSeconds } = take;
    if (!isRange(0, durationSeconds, Infinity)) return refuse("empty-take", "Nothing was recorded. Check the microphone, then try again.");
    this.takes.push({ id, durationSeconds, trim: { start: 0, end: durationSeconds }, words: copyWords(take.words) });
    this.problem = null; // there is a take, so the microphone works
    return { ok: true };
  }

  /** Keeps only start to end (seconds of the take) of a take. */
  trimTake(id: string, start: number, end: number): RetakeResult {
    const take = this.find(id);
    if (!take) return unknown(id);
    if (!isRange(start, end, take.durationSeconds)) return refuse("invalid-trim", "Keep a part inside the take that ends after it starts.");
    take.trim = { start, end };
    return { ok: true };
  }

  /** How what is kept of a take compares with the passage it would replace, or null when there is no such take. */
  compare(id: string): Comparison | null {
    const take = this.find(id);
    if (!take || !this.selection) return null;
    const originalDurationSeconds = lengthOf(this.selection);
    const takeDurationSeconds = lengthOf(take.trim);
    return { originalDurationSeconds, takeDurationSeconds, deltaSeconds: takeDurationSeconds - originalDurationSeconds };
  }

  /** Puts a take in place of the passage, instead of any take committed before. */
  commit(id: string): RetakeResult {
    if (!this.find(id)) return unknown(id);
    this.committedTakeId = id;
    return { ok: true };
  }

  /** Goes back to the original. The takes are kept. */
  revert(): RetakeResult {
    if (this.committedTakeId === null) return refuse("nothing-committed", "No take is in the recording: it is still the original.");
    this.committedTakeId = null;
    return { ok: true };
  }

  /** Notes that the browser refused the microphone. Nothing recorded or committed is lost. */
  permissionDenied(message?: string): RetakeResult {
    this.problem = { kind: "permission-denied", message: message || DENIED };
    return { ok: true };
  }

  /** The original, or the recording with the committed take in it. The same for either format. */
  exportPlan(format: ExportFormat): ExportPlan {
    return { format, ...this.output() };
  }

  /** Everything there is to show, as a copy. */
  snapshot(): RetakeSnapshot {
    const { durationSeconds, captionWords } = this.output();
    return {
      durationSeconds: this.durationSeconds,
      selection: this.selection && { ...this.selection },
      takes: structuredClone(this.takes),
      committedTakeId: this.committedTakeId,
      problem: this.problem && { ...this.problem },
      outputDurationSeconds: durationSeconds,
      captionWords,
    };
  }

  /**
   * The original, the passage, the takes with their trims and the commit, as text to load after a
   * reload. Not the microphone problem: the page asks the browser again.
   */
  serialize(): string {
    const { durationSeconds, words, selection, takes, committedTakeId } = this;
    return JSON.stringify({ version: 1, durationSeconds, words, selection, takes, committedTakeId } satisfies SavedWorkflow);
  }

  /**
   * The workflow that `serialize` wrote. Pass `words` when the transcript may have been corrected since.
   * It goes through the same checks as the first time, and throws if the text is not a whole save.
   */
  static restore(json: string, words?: readonly CaptionWord[]): RetakeWorkflow {
    const saved = JSON.parse(json) as SavedWorkflow;
    if (saved?.version !== 1 || !Number.isFinite(saved.durationSeconds)) throw new Error("This is not a saved retake.");
    const workflow = new RetakeWorkflow(saved.durationSeconds, words ?? saved.words);
    const redo = (result: RetakeResult) => { if (!result.ok) throw new Error(`The saved retake is damaged. ${result.message}`); };
    if (saved.selection) redo(workflow.select(saved.selection.start, saved.selection.end));
    for (const take of saved.takes) {
      redo(workflow.addTake(take));
      redo(workflow.trimTake(take.id, take.trim.start, take.trim.end));
    }
    if (saved.committedTakeId !== null) redo(workflow.commit(saved.committedTakeId));
    return workflow;
  }

  private find(id: string | null): Take | undefined {
    return this.takes.find((take) => take.id === id);
  }

  /** The recording as it stands. Always new objects, so callers may keep or change them. */
  private output(): Omit<ExportPlan, "format"> {
    const take = this.find(this.committedTakeId);
    if (!take || !this.selection) return { durationSeconds: this.durationSeconds, captionWords: copyWords(this.words) };
    const { start, end } = this.selection;
    const { trim } = take;
    const shift = lengthOf(trim) - lengthOf(this.selection);
    const before: CaptionWord[] = [];
    const after: CaptionWord[] = [];
    for (const word of this.words) {
      // A word that crosses an edge of the passage keeps the part that still plays; one that crosses both keeps two.
      if (word.start < start || word.end <= start) before.push({ ...word, end: Math.min(word.end, start) });
      if (word.end > end || word.start >= end) after.push({ ...word, start: Math.max(word.start, end) + shift, end: word.end + shift });
    }
    const spoken: CaptionWord[] = [];
    for (const word of take.words) {
      const from = Math.max(word.start, trim.start);
      const to = Math.min(word.end, trim.end);
      if (to > from) spoken.push({ ...word, start: start + (from - trim.start), end: start + (to - trim.start) });
    }
    return { durationSeconds: this.durationSeconds + shift, captionWords: [...before, ...spoken, ...after] };
  }
}
