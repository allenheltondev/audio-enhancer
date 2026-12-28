// SubRip (.srt) captions for an edited track, built from the transcript's words.
//
// Words the edit removed are dropped (the same rule the editor uses to show them as deleted), and the
// rest are timed on the edited timeline, which is what the exported audio plays (added pauses included).
//
// An export with takes in it is timed by the plan its audio was rendered from. What was said in a part a
// take replaced is not in the audio any more, so those words go too. Nothing transcribes takes, so what is
// said in one is missing from the captions, which is better than showing words it may not say.

import { activeInserts, deletedFromCuts, toEditedTime, type Cut, type Insert } from "./edits.js";
import { outputSpan, type RenderPlan } from "./renderPlan.js";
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

/** The cues of the words an edit keeps. */
export function cuesFor(words: readonly Word[], cuts: readonly Cut[], inserts: readonly Insert[] = []): Cue[] {
  const deleted = deletedFromCuts(words, cuts);
  const added = activeInserts(cuts, inserts);
  return group(words.filter((_, i) => !deleted.has(i)).map((word) => ({
    text: word.text, start: toEditedTime(cuts, word.start, added), end: toEditedTime(cuts, word.end, added), speaker: word.speaker,
  })));
}

/** The cues of the words that still play in a plan. */
export function cuesForPlan(words: readonly Word[], plan: Pick<RenderPlan, "segments">): Cue[] {
  return group(words.flatMap((word) => {
    const span = outputSpan(plan, word.start, word.end);
    return span ? [{ text: word.text, ...span, speaker: word.speaker }] : [];
  }));
}

/** Groups kept words into cues: a new cue on a speaker change, a long pause, after a sentence, or when one is full. */
function group(kept: readonly Timed[]): Cue[] {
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
export function buildSrt(words: readonly Word[], cuts: readonly Cut[], inserts: readonly Insert[] = []): string {
  return srt(cuesFor(words, cuts, inserts));
}

/** The .srt text of a plan's audio. */
export function buildPlanSrt(words: readonly Word[], plan: Pick<RenderPlan, "segments">): string {
  return srt(cuesForPlan(words, plan));
}

const srt = (cues: readonly Cue[]) =>
  cues.map((cue, i) => `${i + 1}\n${srtTime(cue.start)} --> ${srtTime(cue.end)}\n${cue.lines.join("\n")}\n`).join("\n");
