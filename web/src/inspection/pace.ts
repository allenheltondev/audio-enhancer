// Audio inspection: sustained pace changes and nearby repeated phrases in a timed transcript, each a
// possible retake. Pure: no React, no DOM, no model. Unit tested in pace.test.ts.
//
// Words are taken in transcript order, without the deleted ones and without those that have no
// letters or digits (stray punctuation).
//
// Repeated phrase: at least MIN_PHRASE_WORDS words, the same once case and punctuation are ignored,
// said again with the second time starting at most REPEAT_WITHIN seconds (of the original audio,
// pauses included) after the first ends. The longest such phrase is reported once with both spans; a
// third take pairs with the second. A phrase that is only one or two words over and over ("no no
// no") does not count.
//
// Pace: words per minute of speaking time. A word takes from its start to the next word's start,
// except across a pause over LONG_PAUSE, a deleted word or an untimed one, where it takes its own
// length plus the transcript's usual gap. Each word gets the pace of the WINDOW seconds of speaking
// time around it, and the baseline is the median of those (weighted by time). Where a window is over
// FAST or under SLOW times the baseline, the stretch that stands out most (past CORE_FAST or
// CORE_SLOW word by word) is reported if it lasts MIN_SUSTAINED seconds and is, as a whole, still
// over FAST or under SLOW. A transcript with under MIN_PACE_WORDS words or MIN_PACE_SECONDS of
// speaking time is too short to have a baseline.
//
// The window is long because word lengths vary a lot: over a few seconds, steady speech often looks
// fast or slow. So a change has to fill much of a window to count (at double pace, over 6 s).

export interface TimedWord {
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

export interface Finding {
  category: Check;
  interval: Interval;
  /** Pace: the one stretch. Repeated phrase: the first time and the second. */
  spans: (Interval & { text: string })[];
  evidence: {
    wordsPerMinute?: number;
    baselineWordsPerMinute?: number;
    direction?: "fast" | "slow";
    /** Lower case, without punctuation. */
    phrase?: string;
  };
}

export interface PaceInspection {
  /** unavailable: neither check ran. partial: one did not, or some words had to be left out. */
  status: "ok" | "partial" | "unavailable";
  findings: Finding[];
  unavailable: { check: Check; reason: string }[];
}

export const MIN_PHRASE_WORDS = 3;
export const REPEAT_WITHIN = 30;
export const LONG_PAUSE = 1;
export const WINDOW = 12;
export const FAST = 1.5;
export const SLOW = 0.65;
const CORE_FAST = 1.25;
const CORE_SLOW = 0.8;
export const MIN_SUSTAINED = 6;
export const MIN_PACE_WORDS = 20;
export const MIN_PACE_SECONDS = 2 * WINDOW;

interface Token {
  text: string;
  /** The text as compared: lower case letters and digits only. */
  key: string;
  timed: boolean;
  start: number;
  end: number;
  /** A deleted word lies between the token before and this one. */
  afterCut: boolean;
}

export function detectPaceAndRepeats(words: readonly TimedWord[]): PaceInspection {
  const tokens = tokensOf(words);
  const timed = tokens.filter((t) => t.timed).length;
  const findings: Finding[] = [];
  const unavailable: PaceInspection["unavailable"] = [];
  const none = !tokens.length ? "no words to check" : !timed ? "no word has usable timestamps" : undefined;
  const missing = tokens.length - timed;
  const leftOut = missing ? `${missing} of ${tokens.length} words have no usable timestamps` : undefined;
  let ran = 0;
  const run = (check: Check, problem: string | undefined, find: () => Finding[]) => {
    if (!problem) { ran++; findings.push(...find()); }
    const reason = none ?? ([problem, leftOut].filter(Boolean).join("; ") || undefined);
    if (reason) unavailable.push({ check, reason });
  };

  const speech = speechOf(tokens);
  const seconds = speech.at[speech.at.length - 1]!;
  run("pace",
    none ?? (timed < MIN_PACE_WORDS || seconds < MIN_PACE_SECONDS
      ? `too short: a baseline needs ${MIN_PACE_WORDS} timed words and ${MIN_PACE_SECONDS} s of speech`
      : undefined),
    () => findPace(speech));
  run("repeated-phrase",
    none ?? (timed < 2 * MIN_PHRASE_WORDS ? `too short: a repeat needs ${2 * MIN_PHRASE_WORDS} timed words` : undefined),
    () => findRepeats(tokens));

  findings.sort((a, b) => a.interval.startSeconds - b.interval.startSeconds);
  return { status: !ran ? "unavailable" : unavailable.length ? "partial" : "ok", findings, unavailable };
}

function tokensOf(words: readonly TimedWord[]): Token[] {
  const tokens: Token[] = [];
  let afterCut = false;
  for (const { text, start, end, deleted } of words) {
    if (deleted) { afterCut = true; continue; }
    const key = text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, "");
    if (!key) continue;
    const timed = Number.isFinite(start) && Number.isFinite(end) && end! >= start!;
    tokens.push({ text, key, timed, start: timed ? start! : NaN, end: timed ? end! : NaN, afterCut });
    afterCut = false;
  }
  return tokens;
}

function spanOf(tokens: readonly Token[]): Interval & { text: string } {
  return { startSeconds: tokens[0]!.start, endSeconds: tokens[tokens.length - 1]!.end, text: tokens.map((t) => t.text).join(" ") };
}

// ---------------------------------------------------------------------------------------------
// Repeated phrases.

function findRepeats(tokens: readonly Token[]): Finding[] {
  const findings: Finding[] = [];
  const seen = new Map<string, number[]>(); // the first words of a phrase -> where they have started
  let taken = 0; // the end of the last second span reported
  for (let j = 0; j + MIN_PHRASE_WORDS <= tokens.length; j++) {
    const opening = tokens.slice(j, j + MIN_PHRASE_WORDS).map((t) => t.key).join(" ");
    let starts = seen.get(opening);
    if (!starts) seen.set(opening, (starts = []));
    if (j >= taken) {
      let best: { i: number; from: number; to: number } | undefined;
      // Latest first, so of equally long matches the nearest one is kept.
      for (let n = starts.length - 1; n >= 0; n--) {
        const i = starts[n]!;
        let from = 0;
        let to = 0;
        while (i + to < j && j + to < tokens.length && tokens[i + to]!.key === tokens[j + to]!.key) to++;
        // Both spans must start and end on a word whose time is known.
        const usable = (k: number) => tokens[i + k]!.timed && tokens[j + k]!.timed;
        while (from < to && !usable(from)) from++;
        while (to > from && !usable(to - 1)) to--;
        if (to - from < MIN_PHRASE_WORDS || (best && to - from <= best.to - best.from)) continue;
        if (tokens[j + from]!.start - tokens[i + to - 1]!.end > REPEAT_WITHIN) continue;
        if (tokens.slice(i + from + 2, i + to).every((t, k) => t.key === tokens[i + from + k]!.key)) continue;
        best = { i, from, to };
      }
      if (best) {
        const first = tokens.slice(best.i + best.from, best.i + best.to);
        const spans = [spanOf(first), spanOf(tokens.slice(j + best.from, j + best.to))];
        findings.push({
          category: "repeated-phrase",
          interval: { startSeconds: spans[0]!.startSeconds, endSeconds: spans[1]!.endSeconds },
          spans,
          evidence: { phrase: first.map((t) => t.key).join(" ") },
        });
        taken = j + best.to;
      }
    }
    starts.push(j);
  }
  return findings;
}

// ---------------------------------------------------------------------------------------------
// Pace.

interface Speech {
  words: Token[];
  /** Speaking time each word takes. */
  cost: number[];
  /** Speaking time before each word; one longer than words, ending with the total. */
  at: number[];
}

/** The timed words on a clock that only runs while speaking. */
function speechOf(tokens: readonly Token[]): Speech {
  const words: Token[] = [];
  const joined: boolean[] = []; // whether the gap after words[k] can be measured
  tokens.forEach((token, i) => {
    if (!token.timed) return;
    const next = tokens[i + 1];
    words.push(token);
    joined.push(!!next && next.timed && !next.afterCut && next.start - token.end <= LONG_PAUSE);
  });
  const gaps = words.flatMap((w, k) => (joined[k] ? [Math.max(0, words[k + 1]!.start - w.end)] : [])).sort((a, b) => a - b);
  const usualGap = gaps[gaps.length >> 1] ?? 0;
  const cost = words.map((w, k) => (joined[k] ? Math.max(0, words[k + 1]!.start - w.start) : w.end - w.start + usualGap));
  const at = [0];
  for (const c of cost) at.push(at[at.length - 1]! + c);
  return { words, cost, at };
}

function findPace({ words, cost, at }: Speech): Finding[] {
  const n = words.length;
  const total = at[n]!;
  const wpm = (from: number, to: number) => (60 * (to - from)) / (at[to]! - at[from]!);

  // The window of each word: the words whose middle is within WINDOW / 2 of its own, shifted inward
  // at both ends of the recording so every window is as long.
  const middle = (k: number) => at[k]! + cost[k]! / 2;
  const windows: { from: number; to: number; pace: number }[] = [];
  let from = 0;
  let to = 0;
  for (let k = 0; k < n; k++) {
    const center = Math.min(Math.max(middle(k), WINDOW / 2), total - WINDOW / 2);
    while (from < n && middle(from) < center - WINDOW / 2) from++;
    while (to < n && middle(to) <= center + WINDOW / 2) to++;
    windows.push({ from, to, pace: wpm(from, to) });
  }

  let passed = 0;
  let baseline = 0;
  for (const k of [...windows.keys()].sort((a, b) => windows[a]!.pace - windows[b]!.pace)) {
    passed += cost[k]!;
    if (passed >= total / 2) { baseline = windows[k]!.pace; break; }
  }

  const findings: Finding[] = [];
  for (const direction of ["fast", "slow"] as const) {
    const beyond = (pace: number) => (direction === "fast" ? pace > FAST * baseline : pace < SLOW * baseline);
    /** How far past the core threshold a word is, in seconds. */
    const score = (k: number) => (direction === "fast"
      ? 60 / (CORE_FAST * baseline) - cost[k]!
      : cost[k]! - 60 / (CORE_SLOW * baseline));

    // Reports the stretch of [lo, hi) with the highest total score, then looks on either side of it.
    const search = (lo: number, hi: number) => {
      let best = 0;
      let first = 0;
      let end = 0;
      let sum = 0;
      let since = lo;
      for (let k = lo; k < hi; k++) {
        if (sum <= 0) { sum = 0; since = k; }
        sum += score(k);
        if (sum > best) { best = sum; first = since; end = k + 1; }
      }
      if (!end) return;
      const pace = wpm(first, end);
      if (at[end]! - at[first]! >= MIN_SUSTAINED && beyond(pace)) {
        const span = spanOf(words.slice(first, end));
        findings.push({
          category: "pace",
          interval: { startSeconds: span.startSeconds, endSeconds: span.endSeconds },
          spans: [span],
          evidence: { wordsPerMinute: Math.round(pace * 10) / 10, baselineWordsPerMinute: Math.round(baseline * 10) / 10, direction },
        });
      }
      search(lo, first);
      search(end, hi);
    };

    // Overlapping windows that are beyond the threshold are searched as one.
    let lo = 0;
    let hi = 0;
    for (const window of windows) {
      if (!beyond(window.pace)) continue;
      if (!hi || window.from > hi) { search(lo, hi); lo = window.from; }
      hi = window.to;
    }
    search(lo, hi);
  }
  return findings;
}
