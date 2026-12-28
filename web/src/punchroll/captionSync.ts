// Captions for a recording with replaced passages (punch and roll). Pure: no React, no DOM. Unit
// tested in captionSync.test.ts.
//
// A replacement takes a stretch out of the original recording and plays part of a new take (its trim)
// in its place. The transcript's words and the added pauses are timed on the original, a take's words
// on the take; what comes out is timed on the edited audio. Everything after a replacement moves by how
// much longer or shorter it is than what it replaced, and replacements and pauses add up.
//
// It is all or nothing. While any take's words are missing, failed or from an earlier version of the
// edit, or the replacements do not fit together, the original words come back as they were and
// `captionsReady` is false, so captions are never half old and half new.
import type { Insert, Word } from "../api/types";
import { EPSILON, activeInserts, ms } from "../transcript/cuts";
import { formatTime } from "../transcript/timeline";

/** A stretch of audio, in seconds. */
export interface Span {
  start: number;
  end: number;
}

export interface CaptionReplacement {
  id: string;
  /** The stretch of the original recording that is replaced. */
  original: Span;
  /** The part of the take that plays there, in seconds of the take. An empty one only deletes the passage. */
  trim: Span;
  /** The take's words, in seconds of the take. Read only when `status` is ready. */
  takeWords: readonly Pick<Word, "text" | "start" | "end">[];
  /** Where the take's transcription stands. */
  status: "ready" | "pending" | "failed";
  /** Why the transcription failed, when that is known. */
  error?: string;
  /** The version of the edit these words were transcribed for. */
  revision?: number | string;
}

export interface CaptionSyncOptions {
  /** The edit's version now. A replacement transcribed for any other one arrived too late to be used. */
  currentRevision?: number | string;
  /** Added pauses, at seconds of the original recording. */
  inserts?: readonly Insert[];
}

/** A word of the captions: one of the original recording's, or one of the take that replaced it. */
export interface SyncedWord extends Word {
  source: "original" | "replacement";
  /** On a replacement's words: which one. */
  replacementId?: string;
}

export interface CaptionProblem {
  kind: "pending" | "failed" | "stale" | "invalid-interval" | "overlap";
  replacementId: string;
  /** What to tell the user. */
  message: string;
}

export interface CaptionSync {
  status: "ready" | "pending" | "failed" | "stale";
  /** Whether `words` are the edited audio's captions. If not they are the original's, and no caption file may be made of them. */
  captionsReady: boolean;
  words: SyncedWord[];
  /** The transcript as it was given, for reverting. */
  originalWords: Word[];
  /** Why the captions are not ready, what the status is about first. Empty when they are. */
  problems: CaptionProblem[];
}

const STATUS: Record<CaptionProblem["kind"], CaptionSync["status"]> = {
  pending: "pending", failed: "failed", stale: "stale", "invalid-interval": "failed", overlap: "failed",
};

/** The words of the edited audio, or the original ones and the reason while they cannot be told. Words must be sorted by start time. */
export function syncReplacementCaptions(words: readonly Word[], replacements: readonly CaptionReplacement[],
  { currentRevision, inserts = [] }: CaptionSyncOptions = {}): CaptionSync {
  const originalWords = words.map((word) => ({ ...word }));
  const missing = transcriptProblems(replacements, currentRevision);
  const problems = missing.length ? missing : spanProblems(replacements);
  if (problems.length) {
    return {
      status: STATUS[problems[0]!.kind], captionsReady: false,
      words: words.map((word) => ({ ...word, source: "original" })), originalWords, problems,
    };
  }
  return { status: "ready", captionsReady: true, words: placeWords(words, replacements, inserts), originalWords, problems };
}

const length = ({ start, end }: Span) => end - start;
/** A time of the edited audio without what floating point adds to it: in whole milliseconds, never before the start. */
const tidy = (time: number) => Math.max(0, ms(time));
const inOrder = (replacements: readonly CaptionReplacement[]) => [...replacements].sort((a, b) => a.original.start - b.original.start);

/** The takes that have no words to use, with what decides the status first: something to wait for, then something to retry. */
function transcriptProblems(replacements: readonly CaptionReplacement[], currentRevision: CaptionSyncOptions["currentRevision"]): CaptionProblem[] {
  const problems = replacements.flatMap((r): CaptionProblem[] => {
    const problem = (kind: CaptionProblem["kind"], message: string) => [{ kind, replacementId: r.id, message }];
    const at = formatTime(r.original.start);
    if (r.status === "pending") return problem("pending", `The replacement at ${at} is still being transcribed. Captions wait for its words.`);
    if (r.status === "failed") {
      const why = r.error ? ` (${r.error.replace(/\.$/, "")})` : "";
      return problem("failed", `The replacement at ${at} could not be transcribed${why}. Captions need its words, so retry the transcription.`);
    }
    if (currentRevision !== undefined && r.revision !== undefined && r.revision !== currentRevision) {
      return problem("stale", `The words of the replacement at ${at} are from an earlier version of this edit. Captions wait for the current ones.`);
    }
    return [];
  });
  const order: CaptionProblem["kind"][] = ["pending", "failed", "stale"];
  return problems.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
}

/** Replacements that cannot be played: ones that are not a stretch of audio, or else ones that want the same audio. */
function spanProblems(replacements: readonly CaptionReplacement[]): CaptionProblem[] {
  const isSpan = ({ start, end }: Span) => start >= 0 && end >= start && Number.isFinite(end);
  const invalid = replacements.filter(({ original, trim }) => !isSpan(original) || !isSpan(trim) || length(original) === 0);
  if (invalid.length) {
    return invalid.map(({ id, original }) => ({
      kind: "invalid-interval", replacementId: id,
      message: `The replacement at ${formatTime(original.start)} has no valid start and end, so captions cannot be timed.`,
    }));
  }
  const problems: CaptionProblem[] = [];
  let last: CaptionReplacement | undefined; // the one that reaches furthest so far
  for (const r of inOrder(replacements)) {
    if (last && r.original.start < last.original.end - EPSILON) {
      problems.push({
        kind: "overlap", replacementId: r.id,
        message: `The replacements at ${formatTime(last.original.start)} and ${formatTime(r.original.start)} overlap, so captions cannot be timed. Revert one of them.`,
      });
    }
    if (!last || r.original.end > last.original.end) last = r;
  }
  return problems;
}

/** The part of a word inside `span`, or undefined when there is none (or no more of it than rounding leaves over). */
function heardIn(word: Span, span: Span): Span | undefined {
  const part = { start: Math.max(word.start, span.start), end: Math.min(word.end, span.end) };
  return length(part) > EPSILON || length(part) >= length(word) ? part : undefined;
}

/** The words where the edited audio plays them. The replacements must be valid and not overlap. */
function placeWords(words: readonly Word[], replacements: readonly CaptionReplacement[], inserts: readonly Insert[]): SyncedWord[] {
  const ordered = inOrder(replacements);
  // As with cuts: a pause strictly inside a replaced stretch went with its audio, one at its edge still plays.
  const pauses = activeInserts(ordered.map((r) => r.original), [...inserts].sort((a, b) => a.at - b.at));
  /** How long the pauses before what starts at `time` of the original are. One right there plays first. */
  const paused = (time: number) => {
    let total = 0;
    for (const { at, duration } of pauses) {
      if (at > time + EPSILON) break;
      total += duration;
    }
    return total;
  };

  // What is left of the original: the stretch before each replacement and the one after the last. `shift` is
  // how much later than recorded it plays, pauses aside.
  const kept: (Span & { shift: number; words: SyncedWord[] })[] = [{ start: -Infinity, end: Infinity, shift: 0, words: [] }];
  /** What each replacement says: the take after the kept stretch with the same index. */
  const takes = ordered.map(({ id, original, trim, takeWords }) => {
    const before = kept[kept.length - 1]!;
    before.end = original.start;
    kept.push({ start: original.end, end: Infinity, shift: before.shift + length(trim) - length(original), words: [] });
    const by = before.shift + paused(original.start) + original.start - trim.start;
    // A take's speaker labels would come from a transcription of its own, so its words get the voice they replace.
    const speaker = takeWords.length ? (words.find((word) => word.end > original.start + EPSILON) ?? words[words.length - 1])?.speaker : undefined;
    return takeWords.flatMap((word): SyncedWord[] => {
      const heard = heardIn(word, trim);
      return heard ? [{
        text: word.text, start: tidy(heard.start + by), end: tidy(heard.end + by), ...(speaker === undefined ? {} : { speaker }),
        source: "replacement", replacementId: id,
      }] : [];
    });
  });

  let first = 0; // the first kept stretch that is not over when the word starts
  for (const word of words) {
    while (kept[first]!.end <= word.start + EPSILON) first++;
    let placed: SyncedWord | undefined;
    for (let k = first; k < kept.length && kept[k]!.start <= word.end; k++) {
      const heard = heardIn(word, kept[k]!);
      if (heard) {
        const by = kept[k]!.shift + paused(heard.start);
        const end = tidy(heard.end + by);
        if (placed) placed.end = end; // a passage was deleted from the middle of the word: it is still one word
        else kept[k]!.words.push(placed = { ...word, start: tidy(heard.start + by), end, source: "original" });
      }
      if (placed && takes[k]?.length) break; // the word stops where a take speaks
    }
  }
  return kept.flatMap((stretch, k) => [...stretch.words, ...(takes[k] ?? [])]);
}
