// Cut-list rules the export needs on the server side.
//
// These are copies of functions in web/src/transcript/cuts.ts (toEditedTime, activeInserts, the
// deletedFromCuts rule, editsDigest). The API and the web app are separate packages and these are a
// few lines each, so they are duplicated rather than shared; keep the two copies in step. Both sides
// test them.
//
// An insert is silence added at a point of the original audio, before the word starting there. One
// strictly inside a cut is dropped (it would sit in removed audio); one at a cut's edge is kept.

import { replacementKeys, type Replacement } from "./renderPlan.js";

export interface Cut { start: number; end: number }
export interface Insert { at: number; duration: number }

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
 * The fingerprint of cuts, inserts and re-recorded passages (which take, its trim, gain and fades). Without the
 * last, or the last two, it is what it was before they existed, so exports made then still match.
 */
export function editsDigest(cuts: readonly Cut[], inserts: readonly Insert[], replacements: readonly Replacement[] = []): string {
  let text = JSON.stringify(cuts.map((cut) => [cut.start, cut.end]));
  if (inserts.length) text += JSON.stringify(inserts.map((insert) => [insert.at, insert.duration]));
  if (replacements.length) text += JSON.stringify(replacementKeys(replacements));
  let hash = 0x811c9dc5; // FNV-1a, 32 bit
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(16).padStart(8, "0");
}
