// Pure caption sync for punch-and-roll replacement takes: no React, no DOM. Unit tested in
// captionSync.test.ts.
//
// A replacement re-records one passage of the source audio. `original` is the passage's interval
// in source seconds, `trim` selects the part of the take to splice in (take-relative seconds) and
// `takeWords` are the take's transcribed words, also take-relative. Syncing moves the captions
// onto the edited timeline: words wholly inside a passage give way to the take's words, clipped
// to `trim` and placed at the passage's start; a word straddling a passage boundary keeps only
// its part outside it; every later word shifts by the cumulative (trim length - original length)
// delta, and inserted pauses shift the words at or after their point. Two replacements compose
// because each delta accumulates into the next. A ready take with no words left after trimming
// deletes the passage: nothing is captioned there and the delta still follows the trim.
//
// Captions are all-or-nothing. A pending or failed transcription, a revision that no longer
// matches the transcript, or overlapping or invalid intervals refuses the whole sync: the result
// carries the untouched originals with captionsReady false, so partial or stale captions never
// render. `originalWords` always preserves the originals so a revert can put them back, and the
// inputs are never mutated.
//
// Refusals are collected in a fixed order of severity, which is also the order of `problems`:
// invalid intervals, overlapping passages, pending transcriptions, failed ones, stale revisions.
// The first problem's kind decides the status.
import type { Insert, Word } from "../api/types";

/** Slack for times that went through rounding (the API and transcript keep milliseconds). */
const EPSILON = 0.0005;

/** One transcribed word of a replacement take, in the take's own timeline (seconds). */
export interface TakeWord {
  text: string;
  start: number;
  end: number;
}

/** A punch-and-roll replacement: one re-recorded passage and the take that replaces it. */
export interface Replacement {
  id: string;
  /** The passage being replaced, in source seconds. */
  original: { start: number; end: number };
  /** The part of the take to splice in, in take-relative seconds. May be empty (start == end). */
  trim: { start: number; end: number };
  /** The take's transcribed words, take-relative. */
  takeWords: TakeWord[];
  status: "ready" | "pending" | "failed";
  /** The transcript revision the replacement was made against. */
  revision?: number;
}

/** What the sync knows about the rest of the edit. */
export interface SyncOptions {
  /** The revision the given words come from; a replacement made against another revision is stale. */
  currentRevision?: number;
  /** Pauses added to the source timeline; each shifts the words at or after `at` by `duration`. */
  inserts?: Insert[];
}

/** A caption word after syncing: an original word or a take word, tagged with where it came from. */
export interface CaptionWord extends Word {
  /** Absent only when the sync was refused and `words` are the untouched originals. */
  source?: "original" | "replacement";
  /** Present on take words: the replacement they belong to. */
  replacementId?: string;
}

export type SyncStatus = "ready" | "pending" | "failed" | "stale";

/** Why a sync was refused. */
export interface SyncProblem {
  kind: "invalid-interval" | "overlap" | "pending" | "failed" | "stale";
  replacementId?: string;
  message: string;
}

/** The result of syncing captions to replacement takes. */
export interface SyncResult {
  status: SyncStatus;
  /** True only when the captions reflect every replacement; false means keep showing the originals. */
  captionsReady: boolean;
  words: CaptionWord[];
  /** The untouched originals, always, so a revert can put them back. */
  originalWords: Word[];
  problems: SyncProblem[];
}

/** Where a span stands relative to an interval. */
type Relation = "outside" | "inside" | "straddles-start" | "straddles-end" | "spans";

function relate(span: { start: number; end: number }, start: number, end: number): Relation {
  if (span.end <= start + EPSILON || span.start >= end - EPSILON) return "outside";
  if (span.start >= start - EPSILON && span.end <= end + EPSILON) return "inside";
  const before = span.start < start - EPSILON;
  const after = span.end > end + EPSILON;
  if (before && after) return "spans";
  return before ? "straddles-start" : "straddles-end";
}

/** The problems that refuse a sync, worst first; empty when the replacements can be synced. */
function findProblems(replacements: readonly Replacement[], options: SyncOptions): SyncProblem[] {
  const problems: SyncProblem[] = [];
  const valid: Replacement[] = [];
  for (const replacement of replacements) {
    const { original, trim } = replacement;
    if (!Number.isFinite(original.start) || !Number.isFinite(original.end) || original.start >= original.end) {
      problems.push({
        kind: "invalid-interval",
        replacementId: replacement.id,
        message: `Replacement "${replacement.id}" has an invalid original interval [${original.start}, ${original.end}]: its start must be before its end.`,
      });
    } else if (!Number.isFinite(trim.start) || !Number.isFinite(trim.end) || trim.start > trim.end) {
      problems.push({
        kind: "invalid-interval",
        replacementId: replacement.id,
        message: `Replacement "${replacement.id}" has an invalid trim interval [${trim.start}, ${trim.end}]: its start must not be after its end.`,
      });
    } else {
      valid.push(replacement);
    }
  }
  // Overlapping passages, among the replacements whose interval is valid. Touching ones are fine.
  const byStart = [...valid].sort((a, b) => a.original.start - b.original.start);
  let farthest: Replacement | undefined;
  for (const replacement of byStart) {
    if (farthest && replacement.original.start < farthest.original.end - EPSILON) {
      problems.push({
        kind: "overlap",
        replacementId: replacement.id,
        message: `Replacements "${farthest.id}" and "${replacement.id}" overlap in the source timeline ([${farthest.original.start}, ${farthest.original.end}] and [${replacement.original.start}, ${replacement.original.end}]).`,
      });
    }
    if (!farthest || replacement.original.end > farthest.original.end) farthest = replacement;
  }
  for (const replacement of replacements) {
    if (replacement.status === "pending") {
      problems.push({
        kind: "pending",
        replacementId: replacement.id,
        message: `Replacement "${replacement.id}" is still transcribing; the captions stay on the original words until it finishes.`,
      });
    }
  }
  for (const replacement of replacements) {
    if (replacement.status === "failed") {
      problems.push({
        kind: "failed",
        replacementId: replacement.id,
        message: `Transcription for replacement "${replacement.id}" failed; retry it to sync the passage's captions.`,
      });
    }
  }
  if (options.currentRevision !== undefined) {
    for (const replacement of replacements) {
      if (replacement.revision !== undefined && replacement.revision !== options.currentRevision) {
        problems.push({
          kind: "stale",
          replacementId: replacement.id,
          message: `Replacement "${replacement.id}" was made against transcript revision ${replacement.revision}, not the current revision ${options.currentRevision}; fetch it again before syncing.`,
        });
      }
    }
  }
  return problems;
}

/**
 * Syncs captions to a set of punch-and-roll replacement takes.
 *
 * Ready replacements splice their take's words (clipped to `trim`, placed at the passage's
 * start) into the caption timeline and shift everything after by the cumulative delta; inserts
 * shift the words at or after their point. Any pending or failed transcription, stale revision,
 * or overlapping/invalid interval refuses the whole sync instead: `words` come back as the
 * untouched originals and `captionsReady` is false. The inputs are never mutated.
 */
export function syncReplacementCaptions(
  words: readonly Word[],
  replacements: readonly Replacement[],
  options: SyncOptions = {},
): SyncResult {
  const originalWords = words.map((word) => ({ ...word }));
  const problems = findProblems(replacements, options);
  if (problems.length > 0) {
    const kind = problems[0]!.kind;
    return {
      status: kind === "pending" ? "pending" : kind === "stale" ? "stale" : "failed",
      captionsReady: false,
      words: originalWords.map((word) => ({ ...word })),
      originalWords,
      problems,
    };
  }

  // No problems: every replacement is ready, with a valid, non-overlapping interval.
  const ready = [...replacements].sort((a, b) => a.original.start - b.original.start);
  const inserts = [...(options.inserts ?? [])].sort((a, b) => a.at - b.at);
  const delta = (replacement: Replacement) =>
    replacement.trim.end - replacement.trim.start - (replacement.original.end - replacement.original.start);

  /** How far the edited timeline has moved by source time `time`: finished passages plus pauses. */
  const shiftAt = (time: number, exclude?: Replacement): number => {
    let shift = 0;
    for (const replacement of ready) {
      if (replacement !== exclude && replacement.original.end <= time + EPSILON) shift += delta(replacement);
    }
    for (const insert of inserts) {
      if (insert.at > time + EPSILON) break;
      shift += insert.duration;
    }
    return shift;
  };

  const synced: CaptionWord[] = [];
  for (const word of words) {
    let host: Replacement | undefined;
    let relation: Relation = "outside";
    for (const replacement of ready) {
      const found = relate(word, replacement.original.start, replacement.original.end);
      if (found !== "outside") { host = replacement; relation = found; break; }
    }
    if (!host) {
      const shift = shiftAt(word.start);
      synced.push({ ...word, start: word.start + shift, end: word.end + shift, source: "original" });
      continue;
    }
    if (relation === "inside") continue; // the take's words replace it
    // Straddling a boundary: keep only the part outside the passage.
    let start = word.start;
    let end = word.end;
    if (relation === "straddles-start") end = host.original.start;
    else if (relation === "straddles-end") start = host.original.end;
    else if (host.original.start - word.start >= word.end - host.original.end) end = host.original.start;
    else start = host.original.end;
    const shift = shiftAt(start);
    synced.push({ ...word, start: start + shift, end: end + shift, source: "original" });
  }

  for (const replacement of ready) {
    // The take is spliced in at the passage's start, so the whole take moves with that point.
    const base = replacement.original.start + shiftAt(replacement.original.start, replacement);
    for (const take of replacement.takeWords) {
      const relation = relate(take, replacement.trim.start, replacement.trim.end);
      if (relation === "outside") continue;
      let start = take.start;
      let end = take.end;
      if (relation === "straddles-start" || relation === "spans") start = replacement.trim.start;
      if (relation === "straddles-end" || relation === "spans") end = replacement.trim.end;
      if (end <= start) continue; // clipped to nothing
      synced.push({
        text: take.text,
        start: base + (start - replacement.trim.start),
        end: base + (end - replacement.trim.start),
        source: "replacement",
        replacementId: replacement.id,
      });
    }
  }

  // Caption order follows time; the sort is stable, so touching words keep their emission order.
  synced.sort((a, b) => a.start - b.start);
  return { status: "ready", captionsReady: true, words: synced, originalWords, problems: [] };
}
