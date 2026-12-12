// Pure edit logic: no React, no DOM. Unit tested in cuts.test.ts.
//
// What gets saved is a cut list and an insert list. Cuts are ranges of the original audio (seconds)
// that were removed, sorted and non-overlapping; inserts are silences added at a point of the
// original audio. Which words look deleted and which pauses look shortened are derived from them,
// never stored separately.
//
// Pauses: a gap of PAUSE_MIN or more between two words is a pause. Shortening one is a cut lying
// inside the gap, centred, so what is left of the silence is split evenly before and after it (the
// tail of the word before and the breath before the next word both survive). A cut that contains no
// word is therefore always a pause edit. Deleting the word before a pause already cuts the pause (a
// deleted run is cut up to the next kept word), so a pause edit there is dropped, never counted twice.
//
// Inserts: an added pause sits at the start of the word it comes before. An insert strictly inside
// a cut is dropped (it would sit in removed audio); one at a cut's edge is kept and plays there.
import type { Cut, Edits, Insert, Word } from "../api/types";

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

/** The inserts that play: those not strictly inside a cut. Both lists must be sorted. */
export function activeInserts(cuts: readonly Cut[], inserts: readonly Insert[]): Insert[] {
  let c = 0;
  return inserts.filter((insert) => {
    while (c < cuts.length && cuts[c]!.end <= insert.at + EPSILON) c++;
    const cut = cuts[c];
    return !(cut && insert.at > cut.start + EPSILON && insert.at < cut.end - EPSILON);
  });
}

/** How long the audio is once the cuts are removed and the inserted silences added. */
export function editedDuration(cuts: readonly Cut[], duration: number, inserts: readonly Insert[] = []): number {
  return toEditedTime(cuts, duration, inserts);
}

/**
 * Original time -> time in the edited audio. A time inside a cut maps to where the cut was. An insert
 * at or before `time` adds its length, so a word starting where silence was added starts after it.
 */
export function toEditedTime(cuts: readonly Cut[], time: number, inserts: readonly Insert[] = []): number {
  let removed = 0;
  for (const cut of cuts) {
    if (cut.start >= time) break;
    removed += Math.min(cut.end, time) - cut.start;
  }
  let added = 0;
  for (const insert of inserts.length ? activeInserts(cuts, inserts) : inserts) {
    if (insert.at > time + EPSILON) break;
    added += insert.duration;
  }
  return time - removed + added;
}

/**
 * Edited time -> original time. A point where a cut was maps to just after the cut; a point inside
 * an inserted silence maps to where it was inserted.
 */
export function toOriginalTime(cuts: readonly Cut[], edited: number, inserts: readonly Insert[] = []): number {
  type Event = { at: number; duration?: number; end?: number };
  const events: Event[] = [
    ...activeInserts(cuts, inserts).map((insert) => ({ at: insert.at, duration: insert.duration })),
    ...cuts.map((cut) => ({ at: cut.start, end: cut.end })),
  ];
  events.sort((a, b) => a.at - b.at || (a.duration !== undefined ? -1 : 1)); // an insert at a cut's start plays first
  let time = 0; // original time reached
  let done = 0; // edited time it corresponds to
  for (const event of events) {
    if (edited < done + (event.at - time)) break;
    done += event.at - time;
    time = event.at;
    if (event.duration !== undefined) {
      if (edited <= done + event.duration) return time;
      done += event.duration;
    } else {
      time = Math.max(time, event.end!);
    }
  }
  return time + (edited - done);
}

/**
 * A short fingerprint of a cut list. The API stores the one an export rendered, so comparing tells
 * whether the export still matches the edits. api/src/edits.ts has a copy; keep the two the same.
 */
export function cutsDigest(cuts: readonly Cut[]): string {
  return editsDigest(cuts, []);
}

/** The fingerprint of cuts and inserts. With no inserts it equals cutsDigest, so older exports still match. */
export function editsDigest(cuts: readonly Cut[], inserts: readonly Insert[]): string {
  let text = JSON.stringify(cuts.map((cut) => [cut.start, cut.end]));
  if (inserts.length) text += JSON.stringify(inserts.map((insert) => [insert.at, insert.duration]));
  let hash = 0x811c9dc5; // FNV-1a, 32 bit
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(16).padStart(8, "0");
}

// ---------------------------------------------------------------------------------------------
// Pauses, added pauses and the editing state.

/** A silence at least this long between two words is shown as a pause. */
export const PAUSE_MIN = 0.5;
/** What Delete on a pause leaves of it. */
export const PAUSE_SHORT = 0.3;
/** The shortest a pause can be set to. */
export const PAUSE_KEEP_MIN = 0.1;
/** "Shorten long pauses" trims pauses longer than LONG_PAUSE to LONG_PAUSE_TARGET. */
export const LONG_PAUSE = 1.0;
export const LONG_PAUSE_TARGET = 0.6;
/** Added pauses: default length and bounds (seconds). The API checks the same bounds. */
export const INSERT_DEFAULT = 0.5;
export const INSERT_MIN = 0.1;
export const INSERT_MAX = 5;

export interface Pause {
  /** Index of the word before the gap. */
  after: number;
  /** The gap: from the end of word `after` to the start of the next word. */
  start: number;
  end: number;
}

/** The gaps of at least `min` seconds between consecutive words. */
export function findPauses(words: readonly Word[], min = PAUSE_MIN): Pause[] {
  const pauses: Pause[] = [];
  for (let i = 0; i + 1 < words.length; i++) {
    const start = words[i]!.end;
    const end = words[i + 1]!.start;
    if (end - start >= min - EPSILON) pauses.push({ after: i, start, end });
  }
  return pauses;
}

/** What the editor works with. Turned into cuts and inserts to save, and back again to load. */
export interface EditState {
  /** Indices of deleted words. */
  deleted: ReadonlySet<number>;
  /** Shortened pauses: index of the word before the gap -> seconds of silence kept. */
  pauses: ReadonlyMap<number, number>;
  /** Added pauses: index of the word they come before -> seconds of silence. */
  inserts: ReadonlyMap<number, number>;
}

export const EMPTY_STATE: EditState = { deleted: new Set(), pauses: new Map(), inserts: new Map() };

const ms = (x: number) => Math.round(x * 1000) / 1000;

/** The cut that shortens the gap [start, end) to `keep` seconds: centred, rounded to milliseconds. */
export function pauseCut(start: number, end: number, keep: number): Cut | undefined {
  const cut = { start: ms(start + keep / 2), end: ms(end - keep / 2) };
  return cut.end > cut.start ? cut : undefined;
}

/**
 * Drops what cannot apply: a pause edit whose gap is not there or not longer than what it keeps, or
 * whose word before is deleted (that cuts the whole pause); an insert before a word that is not there.
 */
export function normalizeState(words: readonly Word[], state: EditState): EditState {
  const deleted = new Set([...state.deleted].filter((i) => i >= 0 && i < words.length));
  const pauses = new Map<number, number>();
  for (const [i, keep] of state.pauses) {
    if (i < 0 || i + 1 >= words.length || deleted.has(i)) continue;
    const kept = Math.max(PAUSE_KEEP_MIN, ms(keep));
    if (words[i + 1]!.start - words[i]!.end - kept > 2 * EPSILON) pauses.set(i, kept);
  }
  const inserts = new Map<number, number>();
  for (const [j, duration] of state.inserts) {
    if (j >= 1 && j < words.length) inserts.set(j, Math.min(INSERT_MAX, Math.max(INSERT_MIN, ms(duration))));
  }
  return { deleted, pauses, inserts };
}

/** The cuts and inserts to save for an editing state. */
export function editsFromState(words: readonly Word[], state: EditState): Edits {
  const { deleted, pauses, inserts } = normalizeState(words, state);
  const cuts = cutsFromDeleted(words, deleted);
  for (const [i, keep] of pauses) {
    const cut = pauseCut(words[i]!.end, words[i + 1]!.start, keep);
    if (cut) cuts.push(cut);
  }
  cuts.sort((a, b) => a.start - b.start);
  return {
    cuts,
    inserts: [...inserts].sort(([a], [b]) => a - b).map(([j, duration]) => ({ at: words[j]!.start, duration })),
  };
}

/**
 * The editing state for saved cuts and inserts: the inverse of editsFromState, for loading. A cut
 * lying inside the gap between two words (it contains no word) is a shortened pause; an insert
 * belongs to the first word starting at or after it.
 */
export function stateFromEdits(words: readonly Word[], edits: { cuts: readonly Cut[]; inserts?: readonly Insert[] }): EditState {
  const deleted = deletedFromCuts(words, edits.cuts);
  const removed = new Map<number, number>(); // word before the gap -> seconds cut from inside the gap
  for (const cut of edits.cuts) {
    const i = lastWordEndingBy(words, cut.start + EPSILON);
    const next = words[i + 1];
    if (i < 0 || !next || cut.end > next.start + EPSILON || deleted.has(i)) continue;
    removed.set(i, (removed.get(i) ?? 0) + (cut.end - cut.start));
  }
  const pauses = new Map<number, number>();
  for (const [i, cut] of removed) pauses.set(i, ms(words[i + 1]!.start - words[i]!.end - cut));
  const inserts = new Map<number, number>();
  for (const insert of edits.inserts ?? []) {
    const j = firstWordStartingFrom(words, insert.at - EPSILON);
    if (j >= 1 && j < words.length) inserts.set(j, (inserts.get(j) ?? 0) + insert.duration);
  }
  return normalizeState(words, { deleted, pauses, inserts });
}

/** The same edits on a new version of the transcript (after proofreading or a revert), carried over by time. */
export function remapState(from: readonly Word[], to: readonly Word[], state: EditState): EditState {
  return stateFromEdits(to, editsFromState(from, state));
}

export function sameState(a: EditState, b: EditState): boolean {
  const sameMap = (x: ReadonlyMap<number, number>, y: ReadonlyMap<number, number>) =>
    x.size === y.size && [...x].every(([k, v]) => y.get(k) === v);
  return a.deleted.size === b.deleted.size && [...a.deleted].every((i) => b.deleted.has(i))
    && sameMap(a.pauses, b.pauses) && sameMap(a.inserts, b.inserts);
}

/** The pauses (by word before) longer than `longer` that shortening to `target` would change. */
export function longPauses(words: readonly Word[], state: EditState, longer = LONG_PAUSE, target = LONG_PAUSE_TARGET): number[] {
  return findPauses(words, longer)
    .filter((p) => p.end - p.start > longer + EPSILON && !state.deleted.has(p.after)
      && (state.pauses.get(p.after) ?? Infinity) > target + EPSILON)
    .map((p) => p.after);
}

/** The last word that ends at or before `time`, or -1. Words do not overlap, so their ends are sorted too. */
function lastWordEndingBy(words: readonly Word[], time: number): number {
  let low = 0;
  let high = words.length - 1;
  let found = -1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (words[mid]!.end <= time) { found = mid; low = mid + 1; } else high = mid - 1;
  }
  return found;
}

/** The first word that starts at or after `time` (words.length if none). */
function firstWordStartingFrom(words: readonly Word[], time: number): number {
  let low = 0;
  let high = words.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (words[mid]!.start < time) low = mid + 1; else high = mid;
  }
  return low;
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
