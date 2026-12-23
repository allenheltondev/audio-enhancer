// Audio inspection from timed words alone: sustained pace changes and nearby
// repeated phrases, each flagged as a possible retake. Pure logic, no React,
// no DOM. Unit tested in pace.test.ts.
//
// Words marked deleted are left out of every check (they are cut from the
// audio), and so are words whose start or end is missing, non-finite or
// reversed; the latter are reported in `unavailable` so a partial transcript
// is never silently clean.
//
// Repeated phrases: each word is reduced to a normalized token (lowercase
// letters and digits, apostrophes and other punctuation dropped, as in
// api/src/script.ts). A run of MIN_PHRASE_WORDS or more equal tokens appearing
// twice, with the second run starting at most REPEAT_MAX_GAP_SECONDS after the
// first ends, flags one finding holding both spans. Runs are extended as far
// as they keep matching (and kept disjoint), so a repeated passage flags once,
// not once per n-gram; repetitions of one or two words, repetitions involving
// deleted words and repetitions further apart never flag. When a phrase occurs
// more than twice, each nearby pair of occurrences flags once.
//
// Pace: speaking time is word durations plus the gaps between consecutive
// words that are shorter than PAUSE_GAP_SECONDS; longer gaps are pauses and
// count for nothing, so a long pause on its own never reads as slow speech.
// The baseline is the median words-per-minute of every window of
// PACE_WINDOW_WORDS consecutive words (the median, so one anomalous segment
// does not move it). A window above FAST_RATIO x baseline flags fast, below
// SLOW_RATIO x baseline flags slow; adjacent windows flagging the same
// direction merge into one finding whose own rate must still cross the
// threshold. Fewer than MIN_PACE_WORDS usable words, or timestamps that leave
// no measurable speaking time, mark the pace check unavailable.

export interface TimedWord {
  text: string;
  start: number | null;
  end: number | null;
  deleted?: boolean;
}

export interface Finding {
  category: "pace" | "repeated-phrase";
  interval: { startSeconds: number; endSeconds: number };
  spans: { startSeconds: number; endSeconds: number; text: string }[];
  evidence: {
    wordsPerMinute?: number;
    baselineWordsPerMinute?: number;
    direction?: "fast" | "slow";
    phrase?: string;
  };
}

export interface UnavailableCheck {
  check: string;
  reason: string;
}

export interface PaceAndRepeatsResult {
  status: "ok" | "partial" | "unavailable";
  findings: Finding[];
  unavailable: UnavailableCheck[];
}

/** The fewest words a repeated phrase can have; shorter repetitions never flag. */
export const MIN_PHRASE_WORDS = 3;

/** The most the second span may start after the first span ends, in seconds. */
export const REPEAT_MAX_GAP_SECONDS = 30;

/** Slop for word timestamps that overlap slightly: a second span starting this much before the first ends still counts as nearby. */
const OVERLAP_TOLERANCE_SECONDS = 0.5;

/** The longest repeated phrase tracked, in words; longer matches are reported capped at this length. */
const MAX_PHRASE_WORDS = 40;

/** Words in one pace window; a pace change must sustain a window to flag. */
export const PACE_WINDOW_WORDS = 10;

/** Fewer usable words than this leaves the pace check unavailable (two windows are needed for a baseline and a segment). */
export const MIN_PACE_WORDS = 20;

/** A gap between words of at least this many seconds is a pause: it adds nothing to speaking time. */
export const PAUSE_GAP_SECONDS = 1;

/** A window faster than this multiple of the baseline flags fast. */
export const FAST_RATIO = 1.5;

/** A window slower than this multiple of the baseline flags slow. */
export const SLOW_RATIO = 0.65;

/** A window with less speaking time than this is degenerate timestamps, not speech: it is skipped. */
const MIN_WINDOW_SECONDS = 1;

const TOKEN = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu;

/** A word reduced for comparison: lowercase letters and digits, apostrophes dropped ("Not," and "not" match). */
const normalizeToken = (text: string): string =>
  [...text.matchAll(TOKEN)]
    .map((m) => m[0].toLowerCase().replace(/['’]/g, ""))
    .join("");

interface UsableWord {
  text: string;
  start: number;
  end: number;
  /** Normalized token, for display. */
  norm: string;
  /** Token used for matching; words with no letters or digits get a unique sentinel so they never match. */
  token: string;
}

export function detectPaceAndRepeats(
  words: readonly TimedWord[],
): PaceAndRepeatsResult {
  const unavailable: UnavailableCheck[] = [];
  if (words.length === 0) {
    return {
      status: "unavailable",
      findings: [],
      unavailable: [
        { check: "pace", reason: "no words to inspect" },
        { check: "repeated-phrase", reason: "no words to inspect" },
      ],
    };
  }

  const usable: UsableWord[] = [];
  let badTimestamps = 0;
  for (const word of words) {
    if (word.deleted) continue;
    const { start, end } = word;
    if (
      start === null ||
      end === null ||
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      end < start
    ) {
      badTimestamps++;
      continue;
    }
    const norm = normalizeToken(word.text);
    usable.push({
      text: word.text,
      start,
      end,
      norm,
      // A word with no letters or digits can never match another word.
      token: norm === "" ? `\u0000${usable.length}` : norm,
    });
  }
  usable.sort((a, b) => a.start - b.start);
  if (badTimestamps > 0) {
    unavailable.push({
      check: "timestamps",
      reason: `${badTimestamps} of ${words.length} words have a missing, non-finite or reversed start/end and were left out of every check`,
    });
  }

  const findings: Finding[] = [];
  let paceRan = false;
  let repeatsRan = false;

  if (usable.length >= 2 * MIN_PHRASE_WORDS) {
    repeatsRan = true;
    findings.push(...findRepeatedPhrases(usable));
  } else {
    unavailable.push({
      check: "repeated-phrase",
      reason: `only ${usable.length} usable words; finding a repeated phrase needs at least ${2 * MIN_PHRASE_WORDS}`,
    });
  }

  if (usable.length >= MIN_PACE_WORDS) {
    const pace = findPaceFindings(usable);
    if (pace) {
      paceRan = true;
      findings.push(...pace);
    } else {
      unavailable.push({
        check: "pace",
        reason: "the usable words' timestamps leave no measurable speaking time",
      });
    }
  } else {
    unavailable.push({
      check: "pace",
      reason: `only ${usable.length} usable words; a pace baseline needs at least ${MIN_PACE_WORDS}`,
    });
  }

  findings.sort((a, b) => a.interval.startSeconds - b.interval.startSeconds);
  const status =
    !paceRan && !repeatsRan
      ? "unavailable"
      : unavailable.length > 0
        ? "partial"
        : "ok";
  return { status, findings, unavailable };
}

interface RepeatCandidate {
  i: number;
  j: number;
  len: number;
}

function findRepeatedPhrases(words: readonly UsableWord[]): Finding[] {
  const n = words.length;
  const tokens = words.map((w) => w.token);

  // Every MIN_PHRASE_WORDS-gram and the positions it starts at; only n-grams
  // seen at least twice can seed a repetition.
  const positions = new Map<string, number[]>();
  for (let i = 0; i + MIN_PHRASE_WORDS <= n; i++) {
    const key = `${tokens[i]} ${tokens[i + 1]} ${tokens[i + 2]}`;
    const list = positions.get(key);
    if (list) list.push(i);
    else positions.set(key, [i]);
  }

  // Extend each seed pair as far as it keeps matching, forward and backward,
  // keeping the two occurrences disjoint; seeds of the same passage collapse
  // to one candidate.
  const candidates = new Map<string, RepeatCandidate>();
  for (const starts of positions.values()) {
    for (let a = 0; a < starts.length; a++) {
      for (let b = a + 1; b < starts.length; b++) {
        const i0 = starts[a]!;
        const j0 = starts[b]!;
        if (j0 < i0 + MIN_PHRASE_WORDS) continue; // overlapping occurrences are one reading, not a retake
        let i = i0;
        let j = j0;
        let len = MIN_PHRASE_WORDS;
        while (
          len < MAX_PHRASE_WORDS &&
          i + len < j &&
          j + len < n &&
          tokens[i + len] === tokens[j + len]
        ) {
          len++;
        }
        while (
          i > 0 &&
          len < MAX_PHRASE_WORDS &&
          j - i > len &&
          tokens[i - 1] === tokens[j - 1]
        ) {
          i--;
          j--;
          len++;
        }
        const key = `${i},${j},${len}`;
        if (!candidates.has(key)) candidates.set(key, { i, j, len });
      }
    }
  }

  const inTime = [...candidates.values()].filter((c) => {
    const gap = words[c.j]!.start - words[c.i + c.len - 1]!.end;
    return gap <= REPEAT_MAX_GAP_SECONDS && gap >= -OVERLAP_TOLERANCE_SECONDS;
  });
  // Keep only maximal matches: one contained in another's two spans is the
  // same repetition.
  const maximal = inTime.filter(
    (c) =>
      !inTime.some(
        (o) =>
          o !== c &&
          o.i <= c.i &&
          o.j <= c.j &&
          o.i + o.len >= c.i + c.len &&
          o.j + o.len >= c.j + c.len,
      ),
  );
  return maximal.map((c) => repeatFinding(words, c));
}

function repeatFinding(
  words: readonly UsableWord[],
  c: RepeatCandidate,
): Finding {
  const first = words.slice(c.i, c.i + c.len);
  const second = words.slice(c.j, c.j + c.len);
  const span = (spanWords: readonly UsableWord[]) => ({
    startSeconds: spanWords[0]!.start,
    endSeconds: spanWords[spanWords.length - 1]!.end,
    text: spanWords.map((w) => w.text).join(" "),
  });
  return {
    category: "repeated-phrase",
    interval: {
      startSeconds: first[0]!.start,
      endSeconds: second[second.length - 1]!.end,
    },
    spans: [span(first), span(second)],
    evidence: { phrase: first.map((w) => w.norm).join(" ") },
  };
}

function findPaceFindings(words: readonly UsableWord[]): Finding[] | null {
  const n = words.length;
  const window = PACE_WINDOW_WORDS;

  // Prefix sums so any word range's speaking time is O(1): durations, plus
  // the gaps between consecutive words that are shorter than
  // PAUSE_GAP_SECONDS (longer gaps are pauses and count for nothing).
  const durationPrefix = new Array<number>(n + 1).fill(0);
  const gapPrefix = new Array<number>(n).fill(0);
  for (let i = 0; i < n; i++) {
    durationPrefix[i + 1] =
      durationPrefix[i]! + (words[i]!.end - words[i]!.start);
    if (i > 0) {
      const gap = Math.max(0, words[i]!.start - words[i - 1]!.end);
      gapPrefix[i] = gapPrefix[i - 1]! + (gap < PAUSE_GAP_SECONDS ? gap : 0);
    }
  }
  const speakingTime = (from: number, to: number): number =>
    durationPrefix[to + 1]! -
    durationPrefix[from]! +
    gapPrefix[to]! -
    gapPrefix[from]!;

  const rates: { start: number; wpm: number }[] = [];
  for (let s = 0; s + window <= n; s++) {
    const seconds = speakingTime(s, s + window - 1);
    if (seconds < MIN_WINDOW_SECONDS) continue; // degenerate timestamps, not speech
    rates.push({ start: s, wpm: (60 * window) / seconds });
  }
  if (rates.length === 0) return null;
  const baseline = median(rates.map((r) => r.wpm));

  // Windows past the thresholds, in order; adjacent ones flagging the same
  // direction merge into one finding.
  interface Flagged {
    start: number;
    wpm: number;
    direction: "fast" | "slow";
  }
  const flagged: Flagged[] = [];
  for (const r of rates) {
    const direction =
      r.wpm > FAST_RATIO * baseline
        ? "fast"
        : r.wpm < SLOW_RATIO * baseline
          ? "slow"
          : null;
    if (direction) flagged.push({ ...r, direction });
  }

  const findings: Finding[] = [];
  let group: Flagged[] = [];
  const closeGroup = () => {
    if (group.length === 0) return;
    const from = group[0]!.start;
    const to = group[group.length - 1]!.start + window - 1;
    const seconds = speakingTime(from, to);
    const wpm = (60 * (to - from + 1)) / seconds;
    const direction = group[0]!.direction;
    const crosses =
      direction === "fast"
        ? wpm > FAST_RATIO * baseline
        : wpm < SLOW_RATIO * baseline;
    if (crosses) {
      findings.push(paceFinding(words, from, to, wpm, baseline, direction));
    } else {
      // The merged stretch no longer crosses the threshold: report the
      // windows themselves.
      for (const f of group) {
        findings.push(
          paceFinding(
            words,
            f.start,
            f.start + window - 1,
            f.wpm,
            baseline,
            f.direction,
          ),
        );
      }
    }
    group = [];
  };
  for (const f of flagged) {
    const prev = group[group.length - 1];
    if (
      prev &&
      (f.direction !== prev.direction || f.start !== prev.start + 1)
    ) {
      closeGroup();
    }
    group.push(f);
  }
  closeGroup();
  return findings;
}

function paceFinding(
  words: readonly UsableWord[],
  from: number,
  to: number,
  wpm: number,
  baseline: number,
  direction: "fast" | "slow",
): Finding {
  const startSeconds = words[from]!.start;
  const endSeconds = words[to]!.end;
  return {
    category: "pace",
    interval: { startSeconds, endSeconds },
    spans: [
      {
        startSeconds,
        endSeconds,
        text: words
          .slice(from, to + 1)
          .map((w) => w.text)
          .join(" "),
      },
    ],
    evidence: {
      wordsPerMinute: wpm,
      baselineWordsPerMinute: baseline,
      direction,
    },
  };
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}
