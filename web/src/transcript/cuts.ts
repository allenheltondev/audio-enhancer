// Pure edit logic: no React, no DOM. Unit tested in cuts.test.ts.
//
// What gets saved is a cut list and an insert list. Cuts are ranges of the original audio (seconds)
// that were removed, sorted and non-overlapping; inserts are silences added at a point of the
// original audio. Which words look deleted and which pauses look shortened are derived from them,
// never stored separately.
//
// Pauses: a gap of PAUSE_MIN or more between two words is a pause. Shortening one is a cut lying
// inside the gap, centered, so what is left of the silence is split evenly before and after it (the
// tail of the word before and the breath before the next word both survive). Deleting the word
// before a pause already cuts the pause (a deleted run is cut up to the next kept word), so a pause
// edit there is dropped, never counted twice.
//
// Manual cuts (made on the timeline) are any range of the original audio: a cough, a breath, half a
// word. They are saved in the same cut list. On load each cut is recognized by its shape
// (classifyCuts): exactly what a deleted run of words makes is read as deleted words, exactly the
// centered cut of a shortened pause is read as that pause edit, and anything else is a manual cut.
// Overlapping cuts merge into one manual cut; words wholly inside any cut show as deleted.
// Restoring a word takes its span out of a manual cut, so it plays again and the rest stays cut.
//
// Inserts: an added pause sits at the start of the word it comes before. An insert strictly inside
// a cut is dropped (it would sit in removed audio); one at a cut's edge is kept and plays there.
import type { Cut, Edits, Insert, Replacement, Word } from "../api/types";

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

/**
 * The fingerprint of cuts, inserts and replacements (each with its selected take, trim, level and fades). Without
 * replacements it is that of the cuts and inserts, and with no inserts either it equals cutsDigest, so older exports
 * still match.
 */
export function editsDigest(cuts: readonly Cut[], inserts: readonly Insert[], replacements: readonly Replacement[] = []): string {
  let text = JSON.stringify(cuts.map((cut) => [cut.start, cut.end]));
  if (inserts.length) text += JSON.stringify(inserts.map((insert) => [insert.at, insert.duration]));
  if (replacements.length) {
    text += JSON.stringify([...replacements].sort((a, b) => a.original.start - b.original.start).map((r) => [
      r.id, r.takeId, r.original.start, r.original.end, r.trim.start, r.trim.end, r.gainDb ?? 0, r.fadeInSeconds ?? 0, r.fadeOutSeconds ?? 0,
    ]));
  }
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

/** The shortest cut the timeline makes or keeps (seconds). */
export const MIN_CUT = 0.01;

/** What the editor works with. Turned into cuts and inserts to save, and back again to load. */
export interface EditState {
  /** Indices of words deleted from the transcript (each run is cut to the next kept word). */
  deleted: ReadonlySet<number>;
  /** Shortened pauses: index of the word before the gap -> seconds of silence kept. */
  pauses: ReadonlyMap<number, number>;
  /** Added pauses: index of the word they come before -> seconds of silence. */
  inserts: ReadonlyMap<number, number>;
  /**
   * Cuts made on the timeline: any range of the original audio, which need not line up with words
   * or pauses (a cough, a breath, half a word). Sorted, non-overlapping, at least MIN_CUT long,
   * rounded to milliseconds.
   */
  manual: readonly Cut[];
}

export const EMPTY_STATE: EditState = { deleted: new Set(), pauses: new Map(), inserts: new Map(), manual: [] };

const ms = (x: number) => Math.round(x * 1000) / 1000;
/** Two saved times that mean the same point: both went through millisecond rounding. */
const near = (a: number, b: number) => Math.abs(a - b) <= 0.0015;

/** The cut that shortens the gap [start, end) to `keep` seconds: centered, rounded to milliseconds. */
export function pauseCut(start: number, end: number, keep: number): Cut | undefined {
  const cut = { start: ms(start + keep / 2), end: ms(end - keep / 2) };
  return cut.end > cut.start ? cut : undefined;
}

/**
 * Sorts ranges and merges the ones that overlap. Ranges that only touch stay separate (so each can
 * still be recognized on load), unless `touching` is set.
 */
export function mergeCuts(cuts: readonly Cut[], touching = false): Cut[] {
  const sorted = [...cuts].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Cut[] = [];
  for (const { start, end } of sorted) {
    if (!(end > start)) continue;
    const previous = merged[merged.length - 1];
    if (previous && (start < previous.end - EPSILON || (touching && start <= previous.end + EPSILON))) {
      if (end > previous.end) merged[merged.length - 1] = { start: previous.start, end };
    } else if (previous && start < previous.end) {
      // Overlapping by less than the rounding slack: butt it against the one before.
      if (end > previous.end) merged.push({ start: previous.end, end });
    } else {
      merged.push({ start, end });
    }
  }
  return merged;
}

/**
 * Drops what cannot apply: a pause edit whose gap is not there or not longer than what it keeps, or
 * whose word before is deleted (that cuts the whole pause); an insert before a word that is not there;
 * a manual cut shorter than MIN_CUT. Manual cuts are rounded and merged (touching ones too).
 */
function cleanState(words: readonly Word[], state: EditState): EditState {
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
  const manual = mergeCuts(state.manual.map((cut) => ({ start: Math.max(0, ms(cut.start)), end: ms(cut.end) })), true)
    .filter((cut) => cut.end - cut.start >= MIN_CUT - EPSILON);
  return { deleted, pauses, inserts, manual };
}

/**
 * The canonical form of a state: what saving and loading it gives back. Overlapping cuts merge (a
 * word deletion or pause edit that overlaps a manual cut becomes part of that manual cut), and a
 * manual cut that is exactly what a word deletion or pause edit would make is read as that. Every
 * state in the undo history is canonical, so a reload never changes what the editor shows.
 */
export function normalizeState(words: readonly Word[], state: EditState): EditState {
  return stateFromEdits(words, editsFromState(words, state));
}

/** The cuts and inserts to save for an editing state. Cuts are sorted and do not overlap. */
export function editsFromState(words: readonly Word[], state: EditState): Edits {
  const { deleted, pauses, inserts, manual } = cleanState(words, state);
  const cuts = cutsFromDeleted(words, deleted);
  for (const [i, keep] of pauses) {
    const cut = pauseCut(words[i]!.end, words[i + 1]!.start, keep);
    if (cut) cuts.push(cut);
  }
  cuts.push(...manual);
  return {
    cuts: mergeCuts(cuts),
    inserts: [...inserts].sort(([a], [b]) => a - b).map(([j, duration]) => ({ at: words[j]!.start, duration })),
  };
}

/** A saved cut and what made it: deleted words first..last, the pause after word `after`, or a manual range. */
export type CutInfo = Cut & (
  | { kind: "words"; first: number; last: number }
  | { kind: "pause"; after: number; keep: number }
  | { kind: "manual" });

/**
 * What each saved cut is. One that runs exactly from a word's start to the start of the word after
 * the last word it contains (or that word's end, at the end of the transcript) is a deleted run of
 * words; one with no word in it that is exactly the centered cut a shortened pause makes is that pause
 * edit; anything else is a manual cut. Cuts must be sorted and non-overlapping.
 */
export function classifyCuts(words: readonly Word[], cuts: readonly Cut[]): CutInfo[] {
  const shortened = new Set<number>();
  return cuts.map((cut): CutInfo => {
    const first = firstWordStartingFrom(words, cut.start - EPSILON);
    const last = lastWordEndingBy(words, cut.end + EPSILON);
    if (first <= last && first < words.length) {
      const end = last + 1 < words.length ? words[last + 1]!.start : words[last]!.end;
      if (near(cut.start, words[first]!.start) && near(cut.end, end)) return { ...cut, kind: "words", first, last };
    } else {
      const i = lastWordEndingBy(words, cut.start + EPSILON);
      const next = words[i + 1];
      if (i >= 0 && next && cut.end <= next.start + EPSILON && !shortened.has(i)) {
        const gap = next.start - words[i]!.end;
        const keep = ms(gap - (cut.end - cut.start));
        const expected = gap >= PAUSE_MIN - EPSILON && keep >= PAUSE_KEEP_MIN - EPSILON ? pauseCut(words[i]!.end, next.start, keep) : undefined;
        if (expected && near(expected.start, cut.start) && near(expected.end, cut.end)) {
          shortened.add(i);
          return { ...cut, kind: "pause", after: i, keep };
        }
      }
    }
    return { ...cut, kind: "manual" };
  });
}

/**
 * The editing state for saved cuts and inserts: the inverse of editsFromState, for loading (see
 * classifyCuts). An insert belongs to the first word starting at or after it.
 */
export function stateFromEdits(words: readonly Word[], edits: { cuts: readonly Cut[]; inserts?: readonly Insert[] }): EditState {
  const deleted = new Set<number>();
  const pauses = new Map<number, number>();
  const manual: Cut[] = [];
  for (const info of classifyCuts(words, mergeCuts(edits.cuts))) {
    if (info.kind === "words") for (let i = info.first; i <= info.last; i++) deleted.add(i);
    else if (info.kind === "pause") pauses.set(info.after, info.keep);
    else manual.push({ start: info.start, end: info.end });
  }
  const inserts = new Map<number, number>();
  for (const insert of edits.inserts ?? []) {
    const j = firstWordStartingFrom(words, insert.at - EPSILON);
    if (j >= 1 && j < words.length) inserts.set(j, (inserts.get(j) ?? 0) + insert.duration);
  }
  return cleanState(words, { deleted, pauses, inserts, manual });
}

/** The same edits on a new version of the transcript (after proofreading or a revert), carried over by time. */
export function remapState(from: readonly Word[], to: readonly Word[], state: EditState): EditState {
  return stateFromEdits(to, editsFromState(from, state));
}

export function sameState(a: EditState, b: EditState): boolean {
  const sameMap = (x: ReadonlyMap<number, number>, y: ReadonlyMap<number, number>) =>
    x.size === y.size && [...x].every(([k, v]) => y.get(k) === v);
  return a.deleted.size === b.deleted.size && [...a.deleted].every((i) => b.deleted.has(i))
    && sameMap(a.pauses, b.pauses) && sameMap(a.inserts, b.inserts)
    && a.manual.length === b.manual.length && a.manual.every((cut, k) => cut.start === b.manual[k]!.start && cut.end === b.manual[k]!.end);
}

// ---------------------------------------------------------------------------------------------
// Timeline edits: cutting any range, moving a cut's edges, removing a cut, restoring words.

/** `cuts` with `range` taken out of them; pieces shorter than MIN_CUT are dropped. */
export function subtractRange(cuts: readonly Cut[], range: Cut): Cut[] {
  const out: Cut[] = [];
  for (const cut of cuts) {
    if (cut.end <= range.start || cut.start >= range.end) { out.push(cut); continue; }
    if (range.start - cut.start >= MIN_CUT - EPSILON) out.push({ start: cut.start, end: range.start });
    if (cut.end - range.end >= MIN_CUT - EPSILON) out.push({ start: range.end, end: cut.end });
  }
  return out;
}

/** Cuts `range` (any range of the original audio), merging with cuts it overlaps. */
export function addCut(state: EditState, range: Cut): EditState {
  return { ...state, manual: [...state.manual, { start: Math.min(range.start, range.end), end: Math.max(range.start, range.end) }] };
}

/**
 * Restores words. A deleted word comes off the deletion list; a word inside a manual cut gets its own
 * span taken out of the cut, so the whole word plays again and the rest of the cut stays. Nothing the
 * user restores stays cut.
 */
export function restoreWords(words: readonly Word[], state: EditState, indices: readonly number[]): EditState {
  const deleted = new Set(state.deleted);
  let manual = [...state.manual];
  for (const i of indices) {
    deleted.delete(i);
    const word = words[i];
    if (word) manual = subtractRange(manual, { start: word.start, end: word.end });
  }
  return { ...state, deleted, manual };
}

/** The saved cut of a (canonical) state that overlaps `cut` the most (or contains its start), with what made it. */
export function findCut(words: readonly Word[], state: EditState, cut: Cut): CutInfo | undefined {
  const infos = classifyCuts(words, editsFromState(words, state).cuts);
  let best: CutInfo | undefined;
  let overlap = 0;
  for (const info of infos) {
    const o = Math.min(info.end, cut.end) - Math.max(info.start, cut.start);
    if (o > overlap) { best = info; overlap = o; }
  }
  return best ?? infos.find((info) => cut.start >= info.start - EPSILON && cut.start <= info.end + EPSILON);
}

/** Removes a cut, whatever made it: deleted words come back, a shortened pause is restored, a manual cut goes. */
export function removeCut(words: readonly Word[], state: EditState, cut: Cut): EditState {
  const info = findCut(words, state, cut);
  if (!info) return state;
  if (info.kind === "words") {
    const deleted = new Set(state.deleted);
    for (let i = info.first; i <= info.last; i++) deleted.delete(i);
    return { ...state, deleted };
  }
  if (info.kind === "pause") {
    const pauses = new Map(state.pauses);
    pauses.delete(info.after);
    return { ...state, pauses };
  }
  return { ...state, manual: state.manual.filter((m) => !(near(m.start, info.start) && near(m.end, info.end))) };
}

/**
 * Moves a cut's edges. The cut becomes a manual cut over `range` (merging with any it now overlaps):
 * words wholly inside it show as deleted, the others play. `range` must already be clamped to the
 * audio and at least MIN_CUT long.
 */
export function setCutRange(words: readonly Word[], state: EditState, cut: Cut, range: Cut): EditState {
  return addCut(removeCut(words, state, cut), range);
}

/** Words whose whole span is cut (deleted, or inside a manual cut) and words only partly cut. */
export function cutWords(words: readonly Word[], cuts: readonly Cut[]): { deleted: Set<number>; partly: Set<number> } {
  const deleted = deletedFromCuts(words, cuts);
  const partly = new Set<number>();
  for (const cut of cuts) {
    for (let i = Math.max(0, lastWordEndingBy(words, cut.start)); i < words.length && words[i]!.start < cut.end - EPSILON; i++) {
      const word = words[i]!;
      if (!deleted.has(i) && word.end > cut.start + EPSILON && word.start < cut.end - EPSILON) partly.add(i);
    }
  }
  return { deleted, partly };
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
