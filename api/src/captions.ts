// SubRip (.srt) captions for an edited track, built from the transcript's words.
//
// Words the edit removed are dropped (the same rule the editor uses to show them as deleted), and the
// rest are timed on the edited timeline, which is what the exported audio plays (added pauses included).
// With re-recorded passages the times come from the export's plan (renderPlan.ts), the one its audio is rendered from.

import { EPSILON, activeInserts, deletedFromCuts, toEditedTime, type Cut, type Insert } from "./edits.js";
import type { PlanSegment, RenderPlan, Replacement, TakeWord } from "./renderPlan.js";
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

/** The cues of the words the edit keeps. */
export function cuesFor(words: readonly Word[], cuts: readonly Cut[], inserts: readonly Insert[] = []): Cue[] {
  const deleted = deletedFromCuts(words, cuts);
  const added = activeInserts(cuts, inserts);
  return groupCues(words.filter((_, i) => !deleted.has(i)).map((word) => ({
    text: word.text, start: toEditedTime(cuts, word.start, added), end: toEditedTime(cuts, word.end, added), speaker: word.speaker,
  })));
}

/** When what is played of a word by these stretches of a plan is heard, from the first of it to the last. Undefined when nothing is. */
function heard(word: TakeWord, stretches: readonly PlanSegment[]): { start: number; end: number } | undefined {
  const parts = stretches.filter((stretch) => {
    const seconds = Math.min(word.end, stretch.sourceEndSeconds) - Math.max(word.start, stretch.sourceStartSeconds);
    return seconds > EPSILON || seconds >= word.end - word.start; // more than rounding leaves of it, or all there is
  });
  const [first, last] = [parts[0], parts.at(-1)];
  return first && last && {
    start: first.outputStartSeconds + Math.max(0, word.start - first.sourceStartSeconds),
    end: last.outputStartSeconds + Math.min(word.end, last.sourceEndSeconds) - last.sourceStartSeconds,
  };
}

/**
 * The cues of an export with re-recorded passages. The words a passage replaces are dropped and the take's own
 * come in where it plays. A take whose words are not known leaves a gap: the old words may no longer be what is said.
 */
export function cuesForPlan(words: readonly Word[], plan: RenderPlan, replacements: readonly Replacement[]): Cue[] {
  const kept: Timed[] = [];
  const keep = (word: TakeWord, speaker: string | undefined, stretches: readonly PlanSegment[]) => {
    const time = heard(word, stretches);
    if (time) kept.push({ text: word.text, ...time, speaker });
  };
  const recording = plan.segments.filter((segment) => segment.kind === "source");
  for (const word of words) keep(word, word.speaker, recording);
  for (const segment of plan.segments) {
    const replacement = segment.kind === "take" ? replacements.find(({ id }) => id === segment.replacementId) : undefined;
    if (!replacement) continue;
    // Whoever was speaking there is taken to say it again.
    const speaker = (words.find((word) => word.end > replacement.original.start) ?? words.at(-1))?.speaker;
    for (const word of replacement.takeWords ?? []) keep(word, speaker, [segment]);
  }
  return groupCues(kept.sort((a, b) => a.start - b.start));
}

/** Groups timed words into cues: a new cue on a speaker change, a long pause, after a sentence, or when one is full. */
function groupCues(kept: readonly Timed[]): Cue[] {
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

const srt = (cues: readonly Cue[]) =>
  cues.map((cue, i) => `${i + 1}\n${srtTime(cue.start)} --> ${srtTime(cue.end)}\n${cue.lines.join("\n")}\n`).join("\n");

/** The .srt text, or "" when no words are left after the edit. */
export function buildSrt(words: readonly Word[], cuts: readonly Cut[], inserts: readonly Insert[] = []): string {
  return srt(cuesFor(words, cuts, inserts));
}

/** The same for an export with re-recorded passages (see cuesForPlan). */
export function buildPlanSrt(words: readonly Word[], plan: RenderPlan, replacements: readonly Replacement[]): string {
  return srt(cuesForPlan(words, plan, replacements));
}
