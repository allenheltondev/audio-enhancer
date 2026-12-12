// Suggested edits, as the editor lists them: the model's suggestions (stored by time) placed on the
// words on screen, plus runs of off-script words when a post is linked.
import type { Suggestion, Word } from "../api/types";

export type SuggestionKind = Suggestion["kind"] | "off_script";

export interface SuggestedEdit {
  /** Stable across reloads and new words: the kind and the times. */
  id: string;
  kind: SuggestionKind;
  reason: string;
  /** Word indices, inclusive. */
  first: number;
  last: number;
}

export const KIND_LABEL: Record<SuggestionKind, string> = {
  false_start: "False start", retake: "Retake", stumble: "Stumble", aside: "Aside", filler: "Filler", off_script: "Not in the post",
};

const SLACK = 0.02;
const idOf = (kind: string, words: readonly Word[], first: number, last: number) => `${kind}:${words[first]!.start.toFixed(2)}:${words[last]!.end.toFixed(2)}`;

/** The suggestions as word ranges, in order. One with no words left under it is dropped; off-script runs that a model suggestion already touches are left to it. */
export function placeSuggestions(words: readonly Word[], suggestions: readonly Suggestion[], offScript: readonly number[] = []): SuggestedEdit[] {
  const placed: SuggestedEdit[] = [];
  const taken = new Set<number>();
  for (const s of suggestions) {
    if (!(s.kind in KIND_LABEL) || !(s.end > s.start)) continue;
    let first = -1;
    let last = -1;
    for (let i = 0; i < words.length; i++) {
      const word = words[i]!;
      if (word.start > s.end) break;
      if (word.start >= s.start - SLACK && word.end <= s.end + SLACK) { if (first < 0) first = i; last = i; }
    }
    if (first < 0 || taken.has(first) || taken.has(last)) continue;
    for (let i = first; i <= last; i++) taken.add(i);
    placed.push({ id: idOf(s.kind, words, first, last), kind: s.kind, reason: s.reason, first, last });
  }
  for (let n = 0; n < offScript.length; n++) {
    const first = offScript[n]!;
    let last = first;
    while (offScript[n + 1] === last + 1) last = offScript[++n]!;
    if (first < 0 || last >= words.length) continue;
    let overlaps = false;
    for (let i = first; i <= last; i++) if (taken.has(i)) overlaps = true;
    if (!overlaps) placed.push({ id: idOf("off_script", words, first, last), kind: "off_script", reason: "Not in the linked blog post", first, last });
  }
  return placed.sort((a, b) => a.first - b.first);
}

export const wordsOf = (edit: SuggestedEdit) => Array.from({ length: edit.last - edit.first + 1 }, (_, k) => edit.first + k);

/** Whether every word of the suggestion is already deleted. */
export const isCut = (edit: SuggestedEdit, deleted: ReadonlySet<number>) => wordsOf(edit).every((i) => deleted.has(i));

/** The suggestion's words as text, shortened in the middle when long. */
export function quote(words: readonly Word[], edit: SuggestedEdit, max = 14): string {
  const texts = words.slice(edit.first, edit.last + 1).map((w) => w.text);
  if (texts.length <= max) return texts.join(" ");
  const half = Math.floor(max / 2);
  return `${texts.slice(0, half).join(" ")} … ${texts.slice(-half).join(" ")}`;
}
