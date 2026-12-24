// Inspection of timed transcript words for two things worth a retake: stretches read unusually fast
// or slow, and phrases said again shortly afterwards. Pure: no React, no DOM, no model call.
// Unit tested in pace.test.ts. Words are in time order; times are seconds of the original audio.
//
// Deleted words and punctuation on its own are not words here. A word without usable timestamps
// (missing, not finite, or ending before it starts) is left out, and the result says so.
//
// Repeated phrases: PHRASE_MIN or more words, compared without case and punctuation and with
// hesitations (FILLERS) left out, the later one starting at most REPEAT_WITHIN s after the earlier one
// ends. Saying one or two words over and over ("very, very, very", "thank you, thank you, ...") is not
// a repeated phrase. Deliberate repetition of a longer phrase reads like a retake and is flagged.
//
// Pace: words per minute of speaking time. A pause (PAUSE_MIN or more, as in the editor), or a gap where
// deleted or untimed words were, counts as the transcript's typical gap between words, so pauses make a
// stretch neither slower nor faster. The baseline is the median pace of the transcript's blocks of
// BLOCK_WORDS words. A window of WINDOW_WORDS words above FAST_RATIO or below SLOW_RATIO times the
// baseline is unusual; the finding is the part of the overlapping unusual windows that carries the
// change, if it is at least SUSTAINED_WORDS long and still beyond the threshold. Shorter bursts are
// not flagged, and a transcript under PACE_MIN_WORDS has too little to compare.
import { FILLERS, PAUSE_MIN } from "../transcript/cuts";

export const PHRASE_MIN = 3;
export const REPEAT_WITHIN = 30;
export const WINDOW_WORDS = 20;
export const SUSTAINED_WORDS = 10;
export const BLOCK_WORDS = 10;
export const PACE_MIN_WORDS = 40;
export const FAST_RATIO = 1.5;
export const SLOW_RATIO = 0.65;

/** A longer repeat is reported in pieces; this keeps the search bounded. */
const PHRASE_MAX = 200;
/** Slack for times that went through rounding. */
const EPSILON = 0.0005;

export interface InspectionWord {
  text: string;
  start: number | null;
  end: number | null;
  deleted?: boolean;
}

export type Check = "pace" | "repeated-phrase";

export interface Interval {
  startSeconds: number;
  endSeconds: number;
}

export interface Span extends Interval {
  text: string;
}

export interface Finding {
  category: Check;
  interval: Interval;
  /** Pace: the one stretch. Repeated phrase: every time it was said, in order (two or more). */
  spans: Span[];
  evidence: {
    wordsPerMinute?: number;
    baselineWordsPerMinute?: number;
    direction?: "fast" | "slow";
    phrase?: string;
  };
}

export interface Inspection {
  /** "partial": something was not checked (see unavailable). "unavailable": nothing was. */
  status: "ok" | "partial" | "unavailable";
  findings: Finding[];
  unavailable: { check: Check; reason: string }[];
}

/** A word that can be checked. */
interface Token {
  text: string;
  /** The text without case and punctuation. */
  key: string;
  start: number;
  end: number;
  /** Deleted words were between the previous token and this one. */
  afterDeleted: boolean;
  /** Untimed words were between the previous token and this one. */
  afterUntimed: boolean;
}

export function detectPaceAndRepeats(words: readonly InspectionWord[]): Inspection {
  const { tokens, untimed } = tokenize(words);
  const spoken = tokens.filter((t) => !FILLERS.has(t.key));
  const findings: Finding[] = [];
  const unavailable: Inspection["unavailable"] = [];
  let ran = 0;

  const skipped = untimed ? `${untimed} ${untimed === 1 ? "word has" : "words have"} no usable timestamps and could not be checked` : "";
  const report = (check: Check, problem: string) => {
    if (!problem) ran++;
    const reason = [problem, skipped].filter(Boolean).join("; ");
    if (reason) unavailable.push({ check, reason });
  };

  const baseline = tokens.length >= PACE_MIN_WORDS ? paceBaseline(tokens) : undefined;
  if (baseline) findings.push(...paceFindings(tokens, baseline));
  report("pace", baseline ? ""
    : tokens.length < PACE_MIN_WORDS ? `too short: pace needs at least ${PACE_MIN_WORDS} timed words, there are ${tokens.length}`
    : "the timestamps give no speaking time to compare");

  const enough = spoken.length >= 2 * PHRASE_MIN;
  if (enough) findings.push(...repeatFindings(spoken));
  report("repeated-phrase", enough ? "" : `too short: a repeat needs at least ${2 * PHRASE_MIN} timed words, there are ${spoken.length}`);

  findings.sort((a, b) => a.interval.startSeconds - b.interval.startSeconds);
  return { status: !ran ? "unavailable" : unavailable.length ? "partial" : "ok", findings, unavailable };
}

function tokenize(words: readonly InspectionWord[]): { tokens: Token[]; untimed: number } {
  const tokens: Token[] = [];
  let untimed = 0;
  let afterDeleted = false;
  let afterUntimed = false;
  for (const { text, start, end, deleted } of words) {
    const key = text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, "");
    if (!key) continue;
    if (deleted) { afterDeleted = true; continue; }
    if (typeof start !== "number" || typeof end !== "number" || !Number.isFinite(start) || !Number.isFinite(end) || end < start) {
      untimed++;
      afterUntimed = true;
      continue;
    }
    tokens.push({ text, key, start, end, afterDeleted, afterUntimed });
    afterDeleted = afterUntimed = false;
  }
  return { tokens, untimed };
}

const spanOf = (tokens: readonly Token[]): Span => ({
  startSeconds: tokens[0]!.start,
  endSeconds: tokens[tokens.length - 1]!.end,
  text: tokens.map((t) => t.text).join(" "),
});

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >>> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);
const round = (x: number) => Math.round(x * 10) / 10;

interface Baseline {
  /** Speaking time of each token: its own length and the gap after it. */
  seconds: number[];
  /** Typical speaking time per word. */
  perWord: number;
}

function paceBaseline(tokens: readonly Token[]): Baseline | undefined {
  /** The gap after token i, unless it is a pause or something was dropped there. */
  const gaps = tokens.map((token, i) => {
    const next = tokens[i + 1];
    if (!next || next.afterDeleted || next.afterUntimed) return undefined;
    const gap = next.start - token.end;
    return gap >= PAUSE_MIN - EPSILON ? undefined : Math.max(0, gap);
  });
  const short = gaps.filter((gap) => gap !== undefined);
  const typical = short.length ? median(short) : 0;
  const seconds = tokens.map((token, i) => token.end - token.start + (gaps[i] ?? typical));

  const blocks: number[] = [];
  for (let i = 0; i + BLOCK_WORDS <= seconds.length; i += BLOCK_WORDS) {
    // The last block takes the leftover words.
    const block = seconds.slice(i, i + 2 * BLOCK_WORDS > seconds.length ? seconds.length : i + BLOCK_WORDS);
    blocks.push(sum(block) / block.length);
  }
  const perWord = median(blocks);
  return perWord > 0 ? { seconds, perWord } : undefined;
}

function paceFindings(tokens: readonly Token[], { seconds, perWord }: Baseline): Finding[] {
  const baseline = 60 / perWord;
  const found: Finding[] = [];
  for (const direction of ["fast", "slow"] as const) {
    const fast = direction === "fast";
    const beyond = (ratio: number) => (fast ? ratio > FAST_RATIO + 1e-9 : ratio < SLOW_RATIO - 1e-9);
    const ratio = (count: number, time: number) => (perWord * count) / Math.max(time, 0.01 * count);

    // Overlapping unusual windows, joined into regions [from, to).
    const regions: { from: number; to: number }[] = [];
    for (let i = 0; i + WINDOW_WORDS <= tokens.length; i++) {
      if (!beyond(ratio(WINDOW_WORDS, sum(seconds.slice(i, i + WINDOW_WORDS))))) continue;
      const last = regions[regions.length - 1];
      if (last && i <= last.to) last.to = i + WINDOW_WORDS;
      else regions.push({ from: i, to: i + WINDOW_WORDS });
    }

    // A window reaches into the normal speech around the change. Keep the run of words that is, in
    // total, furthest past halfway between the baseline and the threshold (a maximum-sum subarray).
    const halfway = perWord / ((1 + (fast ? FAST_RATIO : SLOW_RATIO)) / 2);
    for (const { from, to } of regions) {
      let best = { from, to: from, score: 0 };
      let start = from;
      let score = 0;
      for (let i = from; i < to; i++) {
        if (score <= 0) { start = i; score = 0; }
        score += fast ? halfway - seconds[i]! : seconds[i]! - halfway;
        if (score > best.score) best = { from: start, to: i + 1, score };
      }
      const count = best.to - best.from;
      const pace = ratio(count, sum(seconds.slice(best.from, best.to)));
      if (count < SUSTAINED_WORDS || !beyond(pace)) continue;
      const span = spanOf(tokens.slice(best.from, best.to));
      found.push({
        category: "pace",
        interval: { startSeconds: span.startSeconds, endSeconds: span.endSeconds },
        spans: [span],
        evidence: { wordsPerMinute: round(pace * baseline), baselineWordsPerMinute: round(baseline), direction },
      });
    }
  }
  return found;
}

/**
 * Whether keys[from, from + length) is only one or two words said over and over. Three words like
 * "step by step" are a phrase, unless the alternation carries on beside them ("you thank you" in
 * "thank you thank you").
 */
function isShortRepetition(keys: readonly string[], from: number, length: number): boolean {
  const cycles = (period: number) => keys.slice(from + period, from + length).every((key, i) => key === keys[from + i]);
  if (cycles(1)) return true;
  return cycles(2) && (length > PHRASE_MIN || keys[from - 1] === keys[from + 1] || keys[from + length] === keys[from + length - 2]);
}

function repeatFindings(tokens: readonly Token[]): Finding[] {
  const keys = tokens.map((t) => t.key);
  const gramAt = (i: number) => keys.slice(i, i + PHRASE_MIN).join(" ");
  /** Where each run of PHRASE_MIN words starts, for starts far enough back not to overlap. */
  const starts = new Map<string, number[]>();
  let indexed = 0;
  /** One entry per phrase: where each take starts and how many words it has. */
  const repeats: { length: number; takes: { from: number; length: number }[] }[] = [];

  for (let j = PHRASE_MIN; j + PHRASE_MIN <= tokens.length; j++) {
    for (; indexed + PHRASE_MIN <= j; indexed++) {
      const gram = gramAt(indexed);
      const list = starts.get(gram);
      if (list) list.push(indexed); else starts.set(gram, [indexed]);
    }
    const earlier = starts.get(gramAt(j)) ?? [];
    const earliestEnd = tokens[j]!.start - REPEAT_WITHIN - EPSILON;
    let best = { from: 0, length: 0 };
    // Latest first, so that of equally long matches the nearest one wins.
    for (let k = earlier.length - 1; k >= 0; k--) {
      const i = earlier[k]!;
      if (tokens[Math.min(i + PHRASE_MAX, j) - 1]!.end < earliestEnd) break;
      let length = 0;
      // The two do not overlap, and neither runs across words that could not be checked.
      while (length < PHRASE_MAX && i + length < j && j + length < tokens.length && keys[i + length] === keys[j + length]
        && (length === 0 || (!tokens[i + length]!.afterUntimed && !tokens[j + length]!.afterUntimed))) length++;
      if (length < PHRASE_MIN || length <= best.length || tokens[i + length - 1]!.end < earliestEnd) continue;
      if (isShortRepetition(keys, i, length) || isShortRepetition(keys, j, length)) continue;
      best = { from: i, length };
    }
    if (!best.length) continue;

    // A third take of a phrase joins the finding that has the second.
    const repeat = repeats.find((r) => r.takes[r.takes.length - 1]!.from === best.from);
    const take = { from: j, length: best.length };
    if (repeat) {
      const previous = repeat.takes[repeat.takes.length - 1]!;
      previous.length = Math.max(previous.length, best.length);
      repeat.length = Math.min(repeat.length, best.length);
      repeat.takes.push(take);
    } else {
      repeats.push({ length: best.length, takes: [{ ...best }, take] });
    }
    j += best.length - 1;
  }

  return repeats.map(({ length, takes }) => {
    const spans = takes.map((take) => spanOf(tokens.slice(take.from, take.from + take.length)));
    return {
      category: "repeated-phrase",
      interval: { startSeconds: spans[0]!.startSeconds, endSeconds: spans[spans.length - 1]!.endSeconds },
      spans,
      evidence: { phrase: keys.slice(takes[0]!.from, takes[0]!.from + length).join(" ") },
    };
  });
}
