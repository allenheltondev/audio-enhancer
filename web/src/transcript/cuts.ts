// Pure cut-list logic: no React, no DOM. Unit tested in cuts.test.ts.
//
// A cut list is what gets saved: ranges of the original audio (seconds) that were removed, sorted
// and non-overlapping. Which words look deleted is derived from it, never stored separately.
import type { Cut, Word } from "../api/types";

/** Slack for times that went through rounding (the API and transcript keep milliseconds). */
const EPSILON = 0.0005;

/**
 * The cut list for a set of deleted words. A run of deleted words is cut from its first word's
 * start to the next kept word's start, so the pause before the next word goes too; a run at the
 * end of the transcript is cut to its last word's end. Words must be sorted by start time.
 */
export function cutsFromDeleted(words: readonly Word[], deleted: ReadonlySet<number>): Cut[] {
  const cuts: Cut[] = [];
  let i = 0;
  while (i < words.length) {
    if (!deleted.has(i)) { i++; continue; }
    const first = i;
    while (i < words.length && deleted.has(i)) i++;
    const start = words[first]!.start;
    const end = i < words.length ? words[i]!.start : words[i - 1]!.end;
    if (end > start) cuts.push({ start, end });
  }
  return cuts;
}

/** The words whose whole time span lies inside a cut: the inverse of cutsFromDeleted, for loading. */
export function deletedFromCuts(words: readonly Word[], cuts: readonly Cut[]): Set<number> {
  const deleted = new Set<number>();
  let c = 0;
  words.forEach((word, i) => {
    while (c < cuts.length && cuts[c]!.end + EPSILON < word.end) c++;
    const cut = cuts[c];
    if (cut && word.start >= cut.start - EPSILON && word.end <= cut.end + EPSILON) deleted.add(i);
  });
  return deleted;
}

/**
 * The same deletions on a new version of the transcript (after proofreading or a revert), carried
 * over by time: word indices change when proofreading merges words, times do not. A merged word is
 * deleted if all of the words it was made from were deleted.
 */
export function remapDeleted(from: readonly Word[], to: readonly Word[], deleted: ReadonlySet<number>): Set<number> {
  return deletedFromCuts(to, cutsFromDeleted(from, deleted));
}

/** Where playback should be at `time`: `time` itself, or the end of the cut it falls in. */
export function nextPlayableTime(cuts: readonly Cut[], time: number): number {
  for (const cut of cuts) {
    if (cut.start > time) break;
    if (time < cut.end) time = cut.end; // keep going: a following cut may start right here
  }
  return time;
}

/** The cut, if any, that `time` is inside of or about to reach within `lookahead` seconds. */
export function cutAt(cuts: readonly Cut[], time: number, lookahead = 0): Cut | undefined {
  return cuts.find((cut) => time >= cut.start - lookahead && time < cut.end);
}

/** How long the audio is once the cuts are removed. */
export function editedDuration(cuts: readonly Cut[], duration: number): number {
  return toEditedTime(cuts, duration);
}

/** Original time -> time in the edited audio. A time inside a cut maps to where the cut was. */
export function toEditedTime(cuts: readonly Cut[], time: number): number {
  let removed = 0;
  for (const cut of cuts) {
    if (cut.start >= time) break;
    removed += Math.min(cut.end, time) - cut.start;
  }
  return time - removed;
}

/** Edited time -> original time. A point where a cut was maps to just after the cut. */
export function toOriginalTime(cuts: readonly Cut[], edited: number): number {
  let time = edited;
  for (const cut of cuts) {
    if (cut.start > time) break;
    time += cut.end - cut.start;
  }
  return time;
}

/**
 * A short fingerprint of a cut list. The API stores the one an export rendered, so comparing tells
 * whether the export still matches the edits. api/src/edits.ts has a copy; keep the two the same.
 */
export function cutsDigest(cuts: readonly Cut[]): string {
  const text = JSON.stringify(cuts.map((cut) => [cut.start, cut.end]));
  let hash = 0x811c9dc5; // FNV-1a, 32 bit
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** Hesitation sounds that are safe to remove. Deliberately short: no "like", "so" or "you know". */
export const FILLERS = new Set(["um", "uh", "er", "ah", "hmm", "mm"]);

/** Indices of standalone filler words, ignoring case and attached punctuation ("Um," counts). */
export function findFillers(words: readonly Word[]): number[] {
  const found: number[] = [];
  words.forEach((word, i) => {
    if (FILLERS.has(word.text.toLowerCase().replace(/^[^\p{L}]+|[^\p{L}]+$/gu, ""))) found.push(i);
  });
  return found;
}
