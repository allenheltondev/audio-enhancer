// Cut-list rules the export needs on the server side.
//
// These are copies of functions in web/src/transcript/cuts.ts (toEditedTime, activeInserts, the
// deletedFromCuts rule, editsDigest). The API and the web app are separate packages and these are a
// few lines each, so they are duplicated rather than shared; keep the two copies in step. Both sides
// test them.
//
// An insert is silence added at a point of the original audio, before the word starting there. One
// strictly inside a cut is dropped (it would sit in removed audio); one at a cut's edge is kept.
//
// A replacement (punch and roll) is a passage of the original audio that part of a take plays in place of.

export interface Cut { start: number; end: number }
export interface Insert { at: number; duration: number }

export interface Replacement {
  id: string;
  /** The selected take. Missing while there is none. */
  takeId?: string;
  /** The passage, in seconds of the original audio. */
  original: { start: number; end: number };
  /** The part of the take that plays, in seconds of the take. It need not be as long as the passage: what follows moves. */
  trim: { start: number; end: number };
  /** Level change of the take in dB. Missing means 0. */
  gainDb?: number;
  /** Fades at the take's ends, in seconds. Missing means 0. */
  fadeInSeconds?: number;
  fadeOutSeconds?: number;
}

/** Slack for times that went through rounding (the API and transcript keep milliseconds). */
export const EPSILON = 0.0005;

/** The inserts that play: those not strictly inside a cut. Both lists must be sorted. */
export function activeInserts(cuts: readonly Cut[], inserts: readonly Insert[]): Insert[] {
  let c = 0;
  return inserts.filter((insert) => {
    while (c < cuts.length && cuts[c]!.end <= insert.at + EPSILON) c++;
    const cut = cuts[c];
    return !(cut && insert.at > cut.start + EPSILON && insert.at < cut.end - EPSILON);
  });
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
 * Original time -> time once every replaced passage is as long as the part of the take that plays there. Cuts and
 * inserts moved with it apply as usual, so this comes before toEditedTime. Inside a passage time runs at the take's
 * pace: the start, middle and end of the passage are the start, middle and end of the take.
 */
export function toReplacedTime(replacements: readonly Pick<Replacement, "original" | "trim">[], time: number): number {
  let shift = 0;
  for (const { original, trim } of replacements) {
    const passage = original.end - original.start;
    const passed = Math.min(Math.max(time - original.start, 0), passage);
    shift += passed * ((trim.end - trim.start) / passage - 1);
  }
  return time + shift;
}

/** Which of the (start-sorted) spans lie wholly inside a cut: the editor shows those words as deleted. */
export function deletedFromCuts(spans: readonly { start: number; end: number }[], cuts: readonly Cut[]): Set<number> {
  const deleted = new Set<number>();
  let c = 0;
  spans.forEach((span, i) => {
    while (c < cuts.length && cuts[c]!.end + EPSILON < span.end) c++;
    const cut = cuts[c];
    if (cut && span.start >= cut.start - EPSILON && span.end <= cut.end + EPSILON) deleted.add(i);
  });
  return deleted;
}

/** A short fingerprint of a cut list, so the web app can tell whether an export matches its current edits. */
export function cutsDigest(cuts: readonly Cut[]): string {
  return editsDigest(cuts, []);
}

/**
 * The fingerprint of cuts, inserts and replacements (each with its selected take, trim, level and fades). Without
 * replacements it is that of the cuts and inserts, and with no inserts either it equals cutsDigest, so exports made
 * before those existed still match.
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
