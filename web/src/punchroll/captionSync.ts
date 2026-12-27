// Captions for a recording with replaced passages (punch and roll): the words of each accepted take in
// place of the ones it replaces, all timed to the output. Pure logic: no React, no DOM. Unit tested in
// captionSync.test.ts.
//
// There are three clocks. The recording's words, the replaced passages and the added pauses are in
// seconds of the original audio. A take's words and its trim are in seconds of that take. The result is
// in seconds of the output, where a passage lasts as long as its trimmed take, so everything after it
// moves by the difference, and an added pause moves everything after it by its length. A pause strictly
// inside a replaced passage went with that audio, as it does inside a cut (see activeInserts).
//
// It is all or nothing. While a take is being transcribed, or when that failed or came back for another
// revision, captions with the other takes in them would still not say what the audio says. Then nothing
// is replaced: the result has the original words, captionsReady is false and `problems` says what each
// replacement needs.
//
// Cuts are not an input of their own: to these rules a cut is a replacement with an empty trim.
import type { Insert, Word } from "../api/types";
import { activeInserts } from "../transcript/cuts";
import { formatTime } from "../transcript/timeline";

/** Slack for times that went through rounding (transcripts keep milliseconds), as in transcript/cuts.ts. */
const EPSILON = 0.0005;

/** A stretch of audio, in seconds. */
export interface Span {
  start: number;
  end: number;
}

/** A passage of the recording replaced by an accepted take. */
export interface Replacement {
  id: string;
  /** The passage it replaces, in the original audio. */
  original: Span;
  /** The part of the take that plays, in the take. Empty (it starts where it ends) to only remove the passage. */
  trim: Span;
  /** What was said in the whole take, timed in the take. */
  takeWords: readonly Pick<Word, "text" | "start" | "end">[];
  /** Where the take's transcription stands. */
  status: "ready" | "pending" | "failed";
  /** The revision the take was transcribed for, so a response that comes too late can be told from a current one. */
  revision?: number;
}

export interface CaptionSyncOptions {
  /** The revision the captions are for. Words transcribed for any other are stale. Not checked when left out. */
  currentRevision?: number;
  /** Added pauses, in the original audio. */
  inserts?: readonly Insert[];
}

export interface CaptionWord extends Word {
  /** Whose audio the word is heard in. On every word once the captions are ready, on none before. */
  source?: "original" | "replacement";
  /** The replacement a word of a take belongs to. */
  replacementId?: string;
}

export interface CaptionProblem {
  kind: "pending" | "failed" | "stale" | "overlap" | "invalid-interval";
  /** The replacement to wait for, transcribe again or change. */
  replacementId: string;
  /** What to tell the user about it. */
  message: string;
}

export interface CaptionSync {
  status: "ready" | "pending" | "failed" | "stale";
  /** Whether `words` match the output. Captions are only to be shown or written from them when they do. */
  captionsReady: boolean;
  /** Once ready, timed to the output: a caption writer has no pauses left to add. Until then the recording's words, unchanged. */
  words: CaptionWord[];
  /** The recording's words as they were given, whatever was replaced: what reverting goes back to. */
  originalWords: Word[];
  /** Why the captions are not ready, starting with what `status` reports. Empty when they are. */
  problems: CaptionProblem[];
}

const STATUS: Record<CaptionProblem["kind"], CaptionSync["status"]> = {
  pending: "pending", failed: "failed", stale: "stale", overlap: "failed", "invalid-interval": "failed",
};

/**
 * The captions of a recording with `replacements` in it. `words` must be sorted by start time, as
 * transcripts are; replacements and inserts can come in any order. Nothing passed in is changed.
 */
export function syncReplacementCaptions(words: readonly Word[], replacements: readonly Replacement[],
  { currentRevision, inserts = [] }: CaptionSyncOptions = {}): CaptionSync {
  const problems = findProblems(replacements, currentRevision);
  const status = problems[0] ? STATUS[problems[0].kind] : "ready";
  const captionsReady = status === "ready";
  return {
    status, captionsReady,
    words: captionsReady ? placeWords(words, replacements, inserts) : copyOf(words),
    originalWords: copyOf(words),
    problems,
  };
}

const copyOf = (words: readonly Word[]) => words.map((word) => ({ ...word }));
const byStart = (a: Replacement, b: Replacement) => a.original.start - b.original.start;
/** Sums of seconds pick up float noise (0.1 + 0.2). Dropped here, far below the milliseconds that matter. */
const tidy = (seconds: number) => Math.max(0, Math.round(seconds * 1e6) / 1e6);

/**
 * The words of the output, in order. One sweep over the original audio that keeps how far the output has
 * moved from it: every take and every pause reached so far is in `shift`.
 */
function placeWords(words: readonly Word[], replacements: readonly Replacement[], inserts: readonly Insert[]): CaptionWord[] {
  const takes = [...replacements].sort(byStart);
  const pauses = activeInserts(takes.map((take) => take.original), [...inserts].sort((a, b) => a.at - b.at));
  const output: CaptionWord[] = [];
  let shift = 0;
  let nextTake = 0;
  let nextPause = 0;
  /** Where the last replaced passage ends. */
  let replacedUntil = -Infinity;

  const playPauses = (until: number) => {
    for (; nextPause < pauses.length && pauses[nextPause]!.at <= until + EPSILON; nextPause++) shift += pauses[nextPause]!.duration;
  };
  const playTake = () => {
    const { id, original, trim, takeWords } = takes[nextTake++]!;
    playPauses(original.start);
    const offset = original.start + shift - trim.start;
    for (const word of takeWords) {
      const start = Math.max(word.start, trim.start);
      const end = Math.min(word.end, trim.end);
      // A sliver left by the trim is not a word any more; one the trim leaves whole is, however short.
      const whole = start === word.start && end === word.end;
      if (whole || end - start > EPSILON) {
        // Nothing else of the word: speaker labels are numbered per transcription, so a take's say nothing about the recording's.
        output.push({ text: word.text, start: tidy(start + offset), end: tidy(end + offset), source: "replacement", replacementId: id });
      }
    }
    shift += trim.end - trim.start - (original.end - original.start);
    replacedUntil = original.end;
  };
  const nextPassage = () => takes[nextTake]?.original.start ?? Infinity;

  for (const word of words) {
    // A word that starts in a passage is heard from the passage's end, which can be where the next one starts.
    let start = Math.max(word.start, replacedUntil);
    while (nextPassage() <= start + EPSILON) {
      playTake();
      start = Math.max(start, replacedUntil);
    }
    if (word.end <= replacedUntil + EPSILON) continue;
    // One that runs into a passage is heard up to it.
    const end = Math.min(word.end, nextPassage());
    playPauses(start);
    output.push({ ...word, start: tidy(start + shift), end: tidy(end + shift), source: "original" });
  }
  while (nextTake < takes.length) playTake();
  return output;
}

/**
 * What keeps the captions from matching the audio. What decides the status comes first: takes to wait
 * for, then replacements that cannot be placed and takes to retry, then words that came too late.
 */
function findProblems(replacements: readonly Replacement[], currentRevision: number | undefined): CaptionProblem[] {
  const outdated = ({ revision }: Replacement) => currentRevision !== undefined && revision !== undefined && revision !== currentRevision;
  const pending = replacements.filter((r) => r.status === "pending");
  const failed = replacements.filter((r) => r.status === "failed");
  const stale = replacements.filter((r) => r.status === "ready" && outdated(r));
  return [
    ...pending.map((r) => problem("pending", r, `Transcribing the take at ${at(r)}. The captions keep the original words until it is done.`)),
    // Where an outdated replacement goes is as out of date as its words, so it is not held against the others.
    ...misplaced(replacements.filter((r) => !outdated(r))),
    ...failed.map((r) => problem("failed", r, `The take at ${at(r)} could not be transcribed. The captions keep the original words until a retry succeeds.`)),
    ...stale.map((r) => problem("stale", r, `The take at ${at(r)} was transcribed for another version of this edit, so its words are not used. Retry the transcription.`)),
  ];
}

const problem = (kind: CaptionProblem["kind"], { id }: Replacement, message: string): CaptionProblem => ({ kind, replacementId: id, message });
/** How messages name a replacement: by where its passage is in the recording. */
const at = ({ original }: Replacement) => formatTime(original.start);

/** Replacements without a usable range, and ones that share audio with another: which take plays there is not decided. */
function misplaced(replacements: readonly Replacement[]): CaptionProblem[] {
  const problems: CaptionProblem[] = [];
  const placeable: Replacement[] = [];
  for (const r of replacements) {
    const part = invalidPart(r);
    if (part) problems.push(problem("invalid-interval", r, `A replacement cannot be placed: ${part} has no valid start and end.`));
    else placeable.push(r);
  }
  let furthest: Replacement | undefined;
  for (const r of placeable.sort(byStart)) {
    if (furthest && r.original.start < furthest.original.end - EPSILON) {
      problems.push(problem("overlap", r, `The replacement at ${at(r)} overlaps the one at ${at(furthest)}. Change or remove one of them.`));
    }
    if (!furthest || r.original.end > furthest.original.end) furthest = r;
  }
  return problems;
}

const isSpan = ({ start, end }: Span) => Number.isFinite(start) && Number.isFinite(end) && start <= end;

/** Which part of a replacement is not a usable range, if any. A take has nothing to check before its words are in. */
function invalidPart({ original, trim, takeWords, status }: Replacement): string | undefined {
  if (!isSpan(original) || original.start < 0 || original.end - original.start <= EPSILON) return "the passage it replaces";
  if (status !== "ready") return undefined;
  if (!isSpan(trim) || trim.start < 0) return "the take's trim";
  if (!takeWords.every(isSpan)) return "a word of the take";
  return undefined;
}
