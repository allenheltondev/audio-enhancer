// Cut-list rules the export needs on the server side.
//
// These are copies of functions in web/src/transcript/cuts.ts (toEditedTime, the deletedFromCuts
// rule, cutsDigest). The API and the web app are separate packages and these are a few lines each,
// so they are duplicated rather than shared; keep the two copies in step. Both sides test them.

export interface Cut { start: number; end: number }

/** Slack for times that went through rounding (the API and transcript keep milliseconds). */
const EPSILON = 0.0005;

/** Original time -> time in the edited audio. A time inside a cut maps to where the cut was. */
export function toEditedTime(cuts: readonly Cut[], time: number): number {
  let removed = 0;
  for (const cut of cuts) {
    if (cut.start >= time) break;
    removed += Math.min(cut.end, time) - cut.start;
  }
  return time - removed;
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
  const text = JSON.stringify(cuts.map((cut) => [cut.start, cut.end]));
  let hash = 0x811c9dc5; // FNV-1a, 32 bit
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(16).padStart(8, "0");
}
