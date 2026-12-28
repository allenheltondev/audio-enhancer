// SubRip (.srt) captions for an edited track, built from the transcript's words.
//
// Words the edit removed are dropped (the same rule the editor uses to show them as deleted), and the
// rest are timed on the edited timeline, which is what the exported audio plays (added pauses included).
//
// The words of a passage a take replaces stay, spread over the take in proportion: nothing transcribes takes, and a
// take usually reads the same words again. What follows moves by however much longer or shorter the take is.

import { activeInserts, deletedFromCuts, toEditedTime, toReplacedTime, type Cut, type Insert, type Replacement } from "./edits.js";
import type { Word } from "./transcript.js";

const MAX_LINE = 42;
const MAX_CUE_SECONDS = 7;
/** A silence at least this long (on the edited timeline) starts a new cue. */
const PAUSE_SECONDS = 1;
/** Very short cues are held a little longer when the next one does not start right away. */
const MIN_CUE_SECONDS = 0.7;

interface Timed { text: string; start: number; end: number; speaker?: string }
interface Cue { start: number; end: number; lines: string[] }

/** Splits words into one or two lines of at most MAX_LINE characters, as evenly as possible. */
export function wrap(texts: readonly string[]): string[] | undefined {
  const one = texts.join(" ");
  if (one.length <= MAX_LINE) return [one];
  let best: string[] | undefined;
  for (let i = 1; i < texts.length; i++) {
    const lines = [texts.slice(0, i).join(" "), texts.slice(i).join(" ")];
    if (lines.some((line) => line.length > MAX_LINE)) continue;
    const longest = Math.max(lines[0]!.length, lines[1]!.length);
    if (!best || longest < Math.max(best[0]!.length, best[1]!.length)) best = lines;
  }
  return best;
}

const endsSentence = (text: string) => /[.?!…]["'”’)\]]*$/.test(text);

/** Replaced passages with the part of a take that plays there, in order, as renderFile returns them. */
type Replaced = readonly Pick<Replacement, "original" | "trim">[];

/** Groups kept words into cues: a new cue on a speaker change, a long pause, after a sentence, or when one is full. */
export function cuesFor(words: readonly Word[], cuts: readonly Cut[], inserts: readonly Insert[] = [], replaced: Replaced = []): Cue[] {
  if (replaced.length) {
    // The takes first: with everything moved to where they put it, the rest is an edit like any other.
    const at = (time: number) => toReplacedTime(replaced, time);
    return cuesFor(words.map((word) => ({ ...word, start: at(word.start), end: at(word.end) })),
      cuts.map((cut) => ({ start: at(cut.start), end: at(cut.end) })),
      activeInserts(replaced.map((r) => r.original), inserts).map((insert) => ({ ...insert, at: at(insert.at) })));
  }
  const deleted = deletedFromCuts(words, cuts);
  const added = activeInserts(cuts, inserts);
  const kept: Timed[] = words.filter((_, i) => !deleted.has(i)).map((word) => ({
    text: word.text, start: toEditedTime(cuts, word.start, added), end: toEditedTime(cuts, word.end, added), speaker: word.speaker,
  }));

  const groups: Timed[][] = [];
  let current: Timed[] = [];
  for (const word of kept) {
    const first = current[0];
    const last = current[current.length - 1];
    if (first && last && (word.speaker !== last.speaker || word.start - last.end >= PAUSE_SECONDS || endsSentence(last.text)
      || word.end - first.start > MAX_CUE_SECONDS || !wrap([...current, word].map((w) => w.text)))) {
      groups.push(current);
      current = [];
    }
    current.push(word);
  }
  if (current.length) groups.push(current);

  return groups.map((group, i) => {
    const start = group[0]!.start;
    const next = groups[i + 1]?.[0]?.start ?? Infinity;
    const end = Math.max(group[group.length - 1]!.end, Math.min(start + MIN_CUE_SECONDS, next));
    const texts = group.map((w) => w.text);
    return { start, end, lines: wrap(texts) ?? [texts.join(" ")] };
  });
}

/** 3725.5 -> "01:02:05,500" */
export function srtTime(seconds: number): string {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  return `${pad(Math.floor(ms / 3_600_000))}:${pad(Math.floor(ms / 60_000) % 60)}:${pad(Math.floor(ms / 1000) % 60)},${pad(ms % 1000, 3)}`;
}

/** The .srt text, or "" when no words are left after the edit. */
export function buildSrt(words: readonly Word[], cuts: readonly Cut[], inserts: readonly Insert[] = [], replaced: Replaced = []): string {
  return cuesFor(words, cuts, inserts, replaced)
    .map((cue, i) => `${i + 1}\n${srtTime(cue.start)} --> ${srtTime(cue.end)}\n${cue.lines.join("\n")}\n`)
    .join("\n");
}
