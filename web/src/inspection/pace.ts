// Pace changes and repeated phrases, from timed words: no React, no DOM. Unit tested in pace.test.ts.
//
// Both checks read the transcript as it will be heard: deleted words are left out, and so are tokens
// that are only punctuation. Times are seconds of the original audio.
//
// Pace is the words per minute of a sliding window of PACE_WINDOW words, against the transcript's own
// baseline (the median of all its windows). A window above FAST_RATIO times the baseline, or below
// SLOW_RATIO times it, is flagged; flagged windows that follow one another become one segment, its
// edges trimmed to where the pace really changes. A word takes its own length (at most
// MAX_WORD_SECONDS) plus the silence after it. A silence longer than LONG_PAUSE_SECONDS, or one with
// deleted or untimed words in it, counts as a typical short silence instead, so pausing does not read
// as speaking slowly. Under MIN_PACE_WORDS timed words there is no baseline to speak of.
//
// A repeated phrase is PHRASE_MIN_WORDS or more words said again (ignoring case and punctuation),
// the second time starting at most REPEAT_WITHIN_SECONDS after the first ends. A third take joins the
// finding of the first two. A phrase that is only one word or two words over and over ("no no no")
// does not count.

export const PACE_WINDOW = 20;
export const MIN_PACE_WORDS = 40;
export const FAST_RATIO = 1.5;
export const SLOW_RATIO = 0.65;
export const LONG_PAUSE_SECONDS = 1;
export const MAX_WORD_SECONDS = 2;
export const PHRASE_MIN_WORDS = 3;
export const REPEAT_WITHIN_SECONDS = 30;
/** How finely a flagged segment's edges are trimmed (words). */
const EDGE_WINDOW = 5;
/** How far back, in words, a first take is looked for. Bounds the work on very long transcripts. */
const LOOKBACK_WORDS = 400;

export interface InspectedWord {
  text: string;
  start: number | null;
  end: number | null;
  deleted?: boolean;
}

export type CheckName = "pace" | "repeated-phrase";
export type Direction = "fast" | "slow";

export interface Interval {
  startSeconds: number;
  endSeconds: number;
}

export interface Finding {
  category: CheckName;
  interval: Interval;
  spans: (Interval & { text: string })[];
  evidence: {
    wordsPerMinute?: number;
    baselineWordsPerMinute?: number;
    direction?: Direction;
    phrase?: string;
  };
}

export interface Inspection {
  /** "partial": a check skipped some words or did not run; "unavailable": neither check ran. */
  status: "ok" | "partial" | "unavailable";
  findings: Finding[];
  unavailable: { check: CheckName; reason: string }[];
}

/** A word that is heard: not deleted, and more than punctuation. */
interface Token {
  text: string;
  /** Lowercase letters and digits only. */
  key: string;
  time?: { start: number; end: number };
  /** No deleted or untimed word lies between the token before and this one. */
  follows: boolean;
}

type TimedToken = Token & { time: { start: number; end: number } };

interface CheckResult {
  ran: boolean;
  findings: Finding[];
  /** Why the check did not run, or did not see everything. */
  reason?: string;
}

export function detectPaceAndRepeats(words: readonly InspectedWord[]): Inspection {
  const tokens = heardTokens(words);
  const untimed = tokens.filter((t) => !t.time).length;
  const skipped = untimed ? `${untimed} of ${tokens.length} words have missing or invalid timestamps` : undefined;
  const checks: [CheckName, CheckResult][] = [
    ["pace", checkPace(tokens, skipped)],
    ["repeated-phrase", checkRepeats(tokens, skipped)],
  ];
  const findings = checks.flatMap(([, result]) => result.findings)
    .sort((a, b) => a.interval.startSeconds - b.interval.startSeconds);
  const unavailable = checks.flatMap(([check, { reason }]) => (reason ? [{ check, reason }] : []));
  const status = checks.every(([, result]) => !result.ran) ? "unavailable" : unavailable.length ? "partial" : "ok";
  return { status, findings, unavailable };
}

function heardTokens(words: readonly InspectedWord[]): Token[] {
  const tokens: Token[] = [];
  let follows = true;
  for (const { text, start, end, deleted } of words) {
    const key = text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, "");
    if (!key) continue;
    if (deleted) { follows = false; continue; }
    const timed = typeof start === "number" && typeof end === "number"
      && Number.isFinite(start) && Number.isFinite(end) && end >= start;
    tokens.push({ text, key, time: timed ? { start, end } : undefined, follows });
    follows = timed;
  }
  return tokens;
}

function checkPace(tokens: readonly Token[], skipped: string | undefined): CheckResult {
  const timed = tokens.filter((t): t is TimedToken => t.time !== undefined);
  const cannot = (why: string): CheckResult => ({ ran: false, findings: [], reason: skipped ? `${why}; ${skipped}` : why });
  if (timed.length < MIN_PACE_WORDS) {
    return cannot(`Needs at least ${MIN_PACE_WORDS} words with timestamps, found ${timed.length}`);
  }

  // The silence after each word, where it can be told: not after the last, nor across a removed word.
  const gaps = timed.map((token, i) => {
    const next = timed[i + 1];
    return next?.follows ? Math.max(0, next.time.start - token.time.end) : undefined;
  });
  const short = gaps.filter((gap): gap is number => gap !== undefined && gap <= LONG_PAUSE_SECONDS);
  const typical = short.length ? median(short) : 0;
  // Running total of the time each word takes.
  const total = [0];
  timed.forEach(({ time }, i) => {
    const gap = gaps[i];
    const silence = gap === undefined || gap > LONG_PAUSE_SECONDS ? typical : gap;
    total.push(total[i]! + Math.min(MAX_WORD_SECONDS, time.end - time.start) + silence);
  });
  /** Words per minute of `count` words from `first`; undefined when they cover no time. */
  const pace = (first: number, count: number) => {
    const seconds = total[first + count]! - total[first]!;
    return seconds > 0 ? (count * 60) / seconds : undefined;
  };

  const windows = Array.from({ length: timed.length - PACE_WINDOW + 1 }, (_, i) => pace(i, PACE_WINDOW));
  const known = windows.filter((wpm) => wpm !== undefined);
  if (!known.length) return cannot("The timestamps cover no time");
  const baseline = median(known);
  const directionOf = (wpm: number | undefined): Direction | undefined => {
    if (wpm === undefined) return undefined;
    if (wpm > baseline * FAST_RATIO) return "fast";
    return wpm < baseline * SLOW_RATIO ? "slow" : undefined;
  };

  // Runs of flagged windows, as ranges of words [first, last].
  type Segment = { first: number; last: number; direction: Direction };
  const runs: Segment[] = [];
  let previous: Direction | undefined;
  windows.forEach((wpm, i) => {
    const direction = directionOf(wpm);
    if (direction && direction === previous) runs[runs.length - 1]!.last = i + PACE_WINDOW - 1;
    else if (direction) runs.push({ first: i, last: i + PACE_WINDOW - 1, direction });
    previous = direction;
  });

  const segments: Segment[] = [];
  for (const { direction, ...run } of runs) {
    let { first, last } = run;
    while (last - first >= EDGE_WINDOW && directionOf(pace(first, EDGE_WINDOW)) !== direction) first++;
    while (last - first >= EDGE_WINDOW && directionOf(pace(last - EDGE_WINDOW + 1, EDGE_WINDOW)) !== direction) last--;
    const before = segments[segments.length - 1];
    if (before?.direction === direction && first <= before.last + 1) before.last = Math.max(before.last, last);
    else segments.push({ first, last, direction });
  }

  const findings = segments.map(({ first, last, direction }): Finding => {
    const span = spanOf(timed.slice(first, last + 1) as [TimedToken, ...TimedToken[]]);
    return {
      category: "pace",
      interval: { startSeconds: span.startSeconds, endSeconds: span.endSeconds },
      spans: [span],
      evidence: {
        wordsPerMinute: Math.round(pace(first, last - first + 1)!),
        baselineWordsPerMinute: Math.round(baseline),
        direction,
      },
    };
  });
  return { ran: true, findings, reason: skipped };
}

function checkRepeats(tokens: readonly Token[], skipped: string | undefined): CheckResult {
  const needed = 2 * PHRASE_MIN_WORDS;
  const timed = tokens.filter((t) => t.time).length;
  if (timed < needed) {
    const why = `Needs at least ${needed} words with timestamps, found ${timed}`;
    return { ran: false, findings: [], reason: skipped ? `${why}; ${skipped}` : why };
  }

  const phraseStart = (i: number) => tokens.slice(i, i + PHRASE_MIN_WORDS).map((t) => t.key).join(" ");
  /** Where each run of PHRASE_MIN_WORDS words has been seen, among those before the current word. */
  const seen = new Map<string, number[]>();
  let indexed = 0;
  const found: { phrase: string; lastTake: number; spans: Finding["spans"] }[] = [];

  for (let j = PHRASE_MIN_WORDS; j + PHRASE_MIN_WORDS <= tokens.length; j++) {
    for (; indexed + PHRASE_MIN_WORDS <= j; indexed++) {
      const key = phraseStart(indexed);
      const at = seen.get(key);
      if (at) at.push(indexed);
      else seen.set(key, [indexed]);
    }
    const second = tokens[j]!.time;
    if (!second) continue;

    // The longest earlier take that ends close enough; the nearest one of those.
    let best: { i: number; length: number } | undefined;
    const candidates = seen.get(phraseStart(j)) ?? [];
    for (let c = candidates.length - 1; c >= 0; c--) {
      const i = candidates[c]!;
      if (j - i > LOOKBACK_WORDS) break;
      let length = PHRASE_MIN_WORDS;
      while (i + length < j && tokens[i + length]!.key === tokens[j + length]?.key) length++;
      // Both takes need a time to end at.
      while (length >= PHRASE_MIN_WORDS && !(tokens[i + length - 1]!.time && tokens[j + length - 1]!.time)) length--;
      if (length < PHRASE_MIN_WORDS || length <= (best?.length ?? 0)) continue;
      const first = tokens[i]!.time;
      if (!first || second.start - tokens[i + length - 1]!.time!.end > REPEAT_WITHIN_SECONDS) continue;
      if (isShortRepetition(tokens.slice(i, i + length), tokens.slice(i, j + length))) continue;
      best = { i, length };
    }
    if (!best) continue;

    const { i, length } = best;
    const take = (from: number) => spanOf(tokens.slice(from, from + length) as [TimedToken, ...TimedToken[]]);
    const phrase = tokens.slice(j, j + length).map((t) => t.key).join(" ");
    const earlier = found.find((f) => f.lastTake === i && f.phrase === phrase);
    if (earlier) {
      earlier.spans.push(take(j));
      earlier.lastTake = j;
    } else {
      found.push({ phrase, lastTake: j, spans: [take(i), take(j)] });
    }
    j += length - 1; // parts of this take are not findings of their own
  }

  const findings = found.map(({ phrase, spans }): Finding => ({
    category: "repeated-phrase",
    interval: { startSeconds: spans[0]!.startSeconds, endSeconds: spans[spans.length - 1]!.endSeconds },
    spans,
    evidence: { phrase },
  }));
  return { ran: true, findings, reason: skipped };
}

/**
 * One word, or two words, over and over: stumbling or emphasis rather than a phrase said again.
 * `stretch` runs from the start of the first take to the end of the second.
 */
function isShortRepetition(phrase: readonly Token[], stretch: readonly Token[]): boolean {
  const cycles = (tokens: readonly Token[], size: number) => tokens.every((t, i) => t.key === tokens[i % size]!.key);
  // "step by step" is a phrase; on its own it takes two full rounds to be two words over and over.
  return cycles(phrase, 1) || (phrase.length >= 4 && cycles(phrase, 2)) || cycles(stretch, 2);
}

/** The first and last words must be timed. */
function spanOf(tokens: readonly [TimedToken, ...TimedToken[]]): Finding["spans"][number] {
  return {
    startSeconds: tokens[0].time.start,
    endSeconds: tokens[tokens.length - 1]!.time.end,
    text: tokens.map((t) => t.text).join(" "),
  };
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >>> 1;
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}
