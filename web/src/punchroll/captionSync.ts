// Caption synchronization for punch-and-roll replacements: pure logic, no React, no DOM.
// Unit tested in captionSync.test.ts.
//
// A replacement re-records a passage of the source audio. `original` is the replaced interval in
// source seconds; `trim` is the part of the take to use and `takeWords` are the take's transcribed
// words, both in take-relative seconds. In the rendered timeline the trimmed take is substituted
// for the original interval: the trim's start lands on the interval's start, and everything after
// the interval shifts by the delta (trim length - original length). Replacements compose by summing
// their deltas, and an added pause (insert) shifts the words at or after its source point by its
// duration.
//
// Captions follow that timeline. Words wholly inside a replaced interval are dropped and the take
// words clipped to the trim take their place at the interval start; a word straddling an interval
// boundary survives as the piece outside the interval, keeping its text with clipped times. Output
// words carry `source: "original"` or `source: "replacement"` (plus `replacementId`).
//
// A replacement whose transcription has not finished refuses the whole sync rather than show
// partial or stale captions. The refusals are checked in the order listed here and the first kind
// present decides the status: any pending take gives "pending"; a failed take gives "failed" (its
// problem message says to retry); a take transcribed at a revision other than `currentRevision`
// gives "stale"; overlapping or invalid intervals give "failed" with problems[0].kind "overlap" or
// "invalid-interval". In every refusal `words` are the unchanged originals and `captionsReady` is
// false. `originalWords` always preserves the untouched input words for revert; inputs are never
// mutated.
//
// An interval is invalid when a bound is non-finite or negative or its end is before its start;
// zero-length intervals are allowed (an empty trim deletes the passage, an empty original interval
// inserts the take at a point). Overlap means intersecting by more than rounding slack, so adjacent
// intervals sharing an endpoint are allowed. Words must be sorted by start time.

/** Slack for times that went through rounding (the API and transcript keep milliseconds). */
const EPSILON = 0.0005;

/** One recognized word of the source transcript. Times are source seconds. */
export interface CaptionWord {
  text: string;
  start: number;
  end: number;
  speaker?: string;
}

/** One transcribed word of a take, in take-relative seconds. */
export interface TakeWord {
  text: string;
  start: number;
  end: number;
  speaker?: string;
}

export type ReplacementStatus = "ready" | "pending" | "failed";

/** A re-recorded passage: the source interval it replaces, the take trim and the take's words. */
export interface Replacement {
  id: string;
  /** The replaced passage, in source seconds. */
  original: { start: number; end: number };
  /** The part of the take to use, in take-relative seconds. */
  trim: { start: number; end: number };
  /** The take's transcribed words, in take-relative seconds. */
  takeWords: readonly TakeWord[];
  status: ReplacementStatus;
  /** The transcript revision the take was transcribed against. */
  revision?: number;
}

/** Silence added at a point of the source audio, in source seconds. */
export interface CaptionInsert {
  at: number;
  duration: number;
}

export interface SyncOptions {
  /** The transcript's current revision; a take transcribed at another revision is stale. */
  currentRevision?: number;
  inserts?: readonly CaptionInsert[];
}

export type SyncStatus = "ready" | "pending" | "failed" | "stale";

export type ProblemKind = "pending" | "failed" | "stale" | "invalid-interval" | "overlap";

export interface SyncProblem {
  kind: ProblemKind;
  message: string;
  replacementId?: string;
}

/** An output caption word: a kept original (possibly clipped) or a placed take word. */
export interface SyncedWord extends CaptionWord {
  /** Present on every word of a ready sync; refusals return the unchanged originals without it. */
  source?: "original" | "replacement";
  replacementId?: string;
}

export interface CaptionSyncResult {
  status: SyncStatus;
  /** True only when the captions are fully synced; refusals keep the previous captions. */
  captionsReady: boolean;
  /** The captions to show: the synced words when ready, the unchanged originals otherwise. */
  words: SyncedWord[];
  /** The untouched input words, for reverting a replacement. */
  originalWords: CaptionWord[];
  problems: SyncProblem[];
}

const STATUS_BY_KIND: Record<ProblemKind, SyncStatus> = {
  pending: "pending",
  failed: "failed",
  stale: "stale",
  "invalid-interval": "failed",
  overlap: "failed",
};

interface Interval {
  start: number;
  end: number;
}

interface Prepared {
  rep: Replacement;
  delta: number;
}

const isValidInterval = (iv: Interval): boolean =>
  Number.isFinite(iv.start) && Number.isFinite(iv.end) && iv.start >= 0 && iv.end >= iv.start;

/**
 * The parts of [start, end] lying outside every interval, in order. `intervals` must be sorted by
 * start and hold only positive-length intervals. A word with no part outside is wholly replaced.
 */
function outsidePieces(start: number, end: number, intervals: readonly Interval[]): Interval[] {
  const pieces: Interval[] = [];
  let cursor = start;
  for (const iv of intervals) {
    if (iv.end <= cursor + EPSILON) continue; // ends before what is left of the word
    if (iv.start >= end - EPSILON) break; // starts at or after the word's end
    if (iv.start > cursor + EPSILON) pieces.push({ start: cursor, end: Math.min(iv.start, end) });
    cursor = Math.max(cursor, iv.end);
    if (cursor >= end - EPSILON) break;
  }
  if (cursor < end - EPSILON) pieces.push({ start: cursor, end });
  return pieces;
}

/** Every reason the sync must refuse, in the order the refusals are checked. */
function collectProblems(replacements: readonly Replacement[], options: SyncOptions): SyncProblem[] {
  const problems: SyncProblem[] = [];
  for (const rep of replacements) {
    if (rep.status === "pending") {
      problems.push({
        kind: "pending",
        replacementId: rep.id,
        message: `The take for replacement "${rep.id}" is still being transcribed.`,
      });
    }
  }
  for (const rep of replacements) {
    if (rep.status === "failed") {
      problems.push({
        kind: "failed",
        replacementId: rep.id,
        message: `The transcription for replacement "${rep.id}" failed; retry it to rebuild the captions.`,
      });
    }
  }
  if (options.currentRevision !== undefined) {
    for (const rep of replacements) {
      if (rep.revision !== undefined && rep.revision !== options.currentRevision) {
        problems.push({
          kind: "stale",
          replacementId: rep.id,
          message: `Replacement "${rep.id}" was transcribed at revision ${rep.revision}, but the transcript is now at revision ${options.currentRevision}; transcribe it again.`,
        });
      }
    }
  }
  for (const rep of replacements) {
    if (!isValidInterval(rep.original)) {
      problems.push({
        kind: "invalid-interval",
        replacementId: rep.id,
        message: `Replacement "${rep.id}" has an invalid original interval (${rep.original.start} to ${rep.original.end}).`,
      });
    }
    if (!isValidInterval(rep.trim)) {
      problems.push({
        kind: "invalid-interval",
        replacementId: rep.id,
        message: `Replacement "${rep.id}" has an invalid trim interval (${rep.trim.start} to ${rep.trim.end}).`,
      });
    }
  }
  const valid = replacements.filter((rep) => isValidInterval(rep.original));
  for (let i = 0; i < valid.length; i++) {
    for (let j = i + 1; j < valid.length; j++) {
      const a = valid[i]!.original;
      const b = valid[j]!.original;
      if (Math.min(a.end, b.end) - Math.max(a.start, b.start) > EPSILON) {
        problems.push({
          kind: "overlap",
          replacementId: valid[i]!.id,
          message: `Replacements "${valid[i]!.id}" and "${valid[j]!.id}" overlap in the source audio.`,
        });
      }
    }
  }
  return problems;
}

/**
 * The captions after applying accepted takes to the transcript. `words` are the source transcript
 * (source seconds, sorted by start); each replacement substitutes its take's words, clipped to the
 * trim, for the words inside its original interval and shifts what follows by the length delta.
 */
export function syncReplacementCaptions(
  words: readonly CaptionWord[],
  replacements: readonly Replacement[],
  options: SyncOptions = {},
): CaptionSyncResult {
  const originalWords = words.map((word) => ({ ...word }));
  const problems = collectProblems(replacements, options);
  if (problems.length > 0) {
    return {
      status: STATUS_BY_KIND[problems[0]!.kind],
      captionsReady: false,
      words: words.map((word) => ({ ...word })),
      originalWords,
      problems,
    };
  }

  const prepared: Prepared[] = replacements
    .map((rep) => ({
      rep,
      delta: rep.trim.end - rep.trim.start - (rep.original.end - rep.original.start),
    }))
    .sort((a, b) => a.rep.original.start - b.rep.original.start);
  const inserts = options.inserts ?? [];
  // The replaced intervals, sorted and positive-length: what original words are subtracted from.
  const removed = prepared.map((p) => p.rep.original).filter((iv) => iv.end - iv.start > EPSILON);

  /** How far a word anchored at source time `at` moves: finished replacements' deltas plus inserts. */
  const shiftAt = (at: number, exclude?: Replacement): number => {
    let shift = 0;
    for (const p of prepared) {
      if (p.rep !== exclude && p.rep.original.end <= at + EPSILON) shift += p.delta;
    }
    for (const insert of inserts) {
      if (insert.at <= at + EPSILON) shift += insert.duration;
    }
    return shift;
  };

  const synced: SyncedWord[] = [];
  let next = 0;

  // The take words clipped to the trim, placed at the interval start (after everything before it).
  const placeTakeWords = (p: Prepared) => {
    const { rep } = p;
    const base = rep.original.start + shiftAt(rep.original.start, rep);
    const takeWords = [...rep.takeWords].sort((a, b) => a.start - b.start);
    for (const takeWord of takeWords) {
      const start = Math.max(takeWord.start, rep.trim.start);
      const end = Math.min(takeWord.end, rep.trim.end);
      if (end - start <= EPSILON) continue; // outside the trim, or clipped to nothing
      synced.push({
        ...takeWord,
        start: base + (start - rep.trim.start),
        end: base + (end - rep.trim.start),
        source: "replacement",
        replacementId: rep.id,
      });
    }
  };

  const placeDue = (before: number) => {
    while (next < prepared.length && prepared[next]!.rep.original.start <= before) {
      placeTakeWords(prepared[next]!);
      next++;
    }
  };

  for (const word of words) {
    for (const piece of outsidePieces(word.start, word.end, removed)) {
      placeDue(piece.start);
      const shift = shiftAt(piece.start);
      synced.push({ ...word, start: piece.start + shift, end: piece.end + shift, source: "original" });
    }
  }
  placeDue(Infinity);

  return { status: "ready", captionsReady: true, words: synced, originalWords, problems: [] };
}
