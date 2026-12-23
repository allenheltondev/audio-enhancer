/**
 * Pace and repeated-phrase inspection (issue #28, part of #17).
 *
 * Given the timed words of a transcript, this module looks for two things a
 * retake would fix:
 *
 *   - pace: a sustained stretch of speech that is much faster or slower than
 *     the transcript's own baseline pace, and
 *   - repeated phrase: the same normalized phrase (>= 3 words, compared case-
 *     and punctuation-insensitively) said twice within a short gap, which
 *     usually means a false start or a stumble.
 *
 * Both checks run on the "usable" words only: words that are not deleted, have
 * finite timestamps and contain at least one letter or digit. Excluded words
 * are reported through `unavailable` (except deleted words, which are a normal
 * part of transcripts and are simply skipped) and they break phrase runs, so a
 * repeated phrase can never span a cut, a deleted word or an untimed word.
 *
 * Pace method (window and thresholds, per the issue's reference bounds):
 * the baseline is the words-per-minute of all usable words, where a word's
 * contribution is its own duration plus the gap before it capped at
 * PACE_GAP_CAP_SECONDS. Capping the gaps is what keeps a long pause from
 * reading as slow speech: a pause adds at most half a second no matter how
 * long it actually was. Windows of PACE_WINDOW_WORDS words, stepped by
 * PACE_STEP_WORDS words, are compared against that baseline and flagged when
 * they exceed PACE_FAST_FACTOR x baseline ("fast") or fall below
 * PACE_SLOW_FACTOR x baseline ("slow"); consecutive flagged windows in the
 * same direction merge into one finding.
 *
 * Repeated-phrase method: every trigram of consecutive usable words anchors a
 * candidate pair; each pair is extended to the longest common run on both
 * sides, filtered by the MAX_REPEAT_GAP_SECONDS gap rule (measured from the
 * end of the first occurrence to the start of the second), then de-duplicated
 * so each repetition is reported once with both spans, longest first.
 */

/** A single timed word as the inspection consumes it. */
export interface InspectionWord {
  text: string;
  start: number | null;
  end: number | null;
  deleted?: boolean;
}

/** One occurrence of a finding, with its own timing and surface text. */
export interface FindingSpan {
  startSeconds: number;
  endSeconds: number;
  text: string;
}

/** Supporting numbers for a finding; which keys appear depends on the category. */
export interface FindingEvidence {
  wordsPerMinute?: number;
  baselineWordsPerMinute?: number;
  direction?: "fast" | "slow";
  phrase?: string;
}

/** A single inspection finding. */
export interface Finding {
  category: "pace" | "repeated-phrase";
  interval: { startSeconds: number; endSeconds: number };
  spans: FindingSpan[];
  evidence: FindingEvidence;
}

/** A check that could not run (or only partly ran) and why. */
export interface UnavailableCheck {
  check: string;
  reason: string;
}

/** The result of {@link detectPaceAndRepeats}. */
export interface InspectionResult {
  status: "ok" | "partial" | "unavailable";
  findings: Finding[];
  unavailable: UnavailableCheck[];
}

/** A word that passed the usable filter, with its normalized key attached. */
interface UsableWord {
  text: string;
  start: number;
  end: number;
  key: string;
  /** True when an excluded word (or the transcript start) precedes this word. */
  startsRun: boolean;
}

/** Minimum words in a repeated phrase; shorter repetition is not flagged. */
export const MIN_PHRASE_WORDS = 3;

/** Largest gap between two occurrences of a phrase that still counts as a repeat. */
export const MAX_REPEAT_GAP_SECONDS = 30;

/** Words per pace window. */
export const PACE_WINDOW_WORDS = 20;

/** How far each pace window is stepped from the previous one. */
export const PACE_STEP_WORDS = 5;

/** A window faster than this multiple of the baseline flags as "fast". */
export const PACE_FAST_FACTOR = 1.5;

/** A window slower than this multiple of the baseline flags as "slow". */
export const PACE_SLOW_FACTOR = 0.65;

/**
 * Longest gap (seconds) that counts toward speaking time. Matches the app's
 * PAUSE_MIN: anything longer is a pause, not slow speech, so it is capped
 * instead of stretching the window's duration.
 */
export const PACE_GAP_CAP_SECONDS = 0.5;

/** Matches words the way the script tokeniser does: letters/numbers with inner apostrophes. */
const TOKEN_RE = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu;

/** Normalizes a word to a comparison key: lowercase tokens, apostrophes dropped. */
function keyOf(text: string): string {
  const tokens = text.toLowerCase().match(TOKEN_RE) ?? [];
  return tokens.map((t) => t.replace(/['’]/g, "")).join(" ");
}

/** Type guard for finite timestamps. */
function isTimed(
  word: InspectionWord,
): word is InspectionWord & { start: number; end: number } {
  return (
    typeof word.start === "number" &&
    Number.isFinite(word.start) &&
    typeof word.end === "number" &&
    Number.isFinite(word.end)
  );
}

/** Rounds to one decimal place for stable evidence values. */
function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * Builds the usable word stream: not deleted, finitely timed, and with a
 * non-empty normalized key. Words dropped for missing/non-finite timestamps
 * or for having no letters or digits are counted so callers can report them.
 */
function usableWords(words: readonly InspectionWord[]): {
  usable: UsableWord[];
  untimed: number;
  contentless: number;
} {
  const usable: UsableWord[] = [];
  let untimed = 0;
  let contentless = 0;
  let previousUsable = false;
  for (const word of words) {
    if (word.deleted) {
      previousUsable = false;
      continue;
    }
    if (!isTimed(word)) {
      untimed += 1;
      previousUsable = false;
      continue;
    }
    const key = keyOf(word.text);
    if (key === "") {
      contentless += 1;
      previousUsable = false;
      continue;
    }
    usable.push({
      text: word.text,
      start: word.start,
      end: word.end,
      key,
      startsRun: !previousUsable,
    });
    previousUsable = true;
  }
  return { usable, untimed, contentless };
}

/**
 * Whether the repeat check has enough material to run: at least one run of
 * MIN_PHRASE_WORDS * 2 consecutive usable words (two occurrences can sit in
 * one run), or two separate runs of MIN_PHRASE_WORDS (one occurrence each).
 * A run is broken by any excluded word, so a phrase never spans one.
 */
function canRepeat(usable: readonly UsableWord[]): boolean {
  if (usable.length < MIN_PHRASE_WORDS * 2) return false;
  const runs: number[] = [];
  let run = 0;
  for (const word of usable) {
    if (word.startsRun && run > 0) {
      runs.push(run);
      run = 0;
    }
    run += 1;
  }
  if (run > 0) runs.push(run);
  return (
    runs.some((r) => r >= MIN_PHRASE_WORDS * 2) ||
    runs.filter((r) => r >= MIN_PHRASE_WORDS).length >= 2
  );
}

/** Whether usable words a and b are neighbours in the original stream. */
function isAdjacent(usable: readonly UsableWord[], a: number, b: number): boolean {
  return b === a + 1 && !usable[b]!.startsRun;
}

/**
 * Finds repeated phrases. Each trigram of consecutive usable words anchors a
 * candidate pair; the pair is extended to the longest common run, filtered by
 * the gap rule, then de-duplicated so overlapping candidates collapse into one
 * finding per repetition (a phrase said three times reports once).
 */
function repeatFindings(usable: readonly UsableWord[]): Finding[] {
  const m = usable.length;
  if (m < MIN_PHRASE_WORDS * 2) return [];

  // Map each trigram key to the positions where it starts. Trigrams that
  // would span an excluded word are skipped.
  const trigramPositions = new Map<string, number[]>();
  for (let i = 0; i + MIN_PHRASE_WORDS <= m; i += 1) {
    if (usable[i + 1]!.startsRun || usable[i + 2]!.startsRun) continue;
    const key = [usable[i]!.key, usable[i + 1]!.key, usable[i + 2]!.key].join("\u0001");
    const positions = trigramPositions.get(key);
    if (positions) positions.push(i);
    else trigramPositions.set(key, [i]);
  }

  interface Candidate {
    first: number;
    second: number;
    length: number;
  }
  const candidates: Candidate[] = [];

  for (const positions of trigramPositions.values()) {
    for (let a = 0; a < positions.length; a += 1) {
      for (let b = a + 1; b < positions.length; b += 1) {
        const i = positions[a]!;
        const j = positions[b]!;
        if (i + MIN_PHRASE_WORDS > j) continue; // occurrences may not overlap
        // Extend right while both sides stay adjacent and equal.
        let length = MIN_PHRASE_WORDS;
        while (
          i + length < j &&
          j + length < m &&
          usable[i + length]!.key === usable[j + length]!.key &&
          isAdjacent(usable, i + length - 1, i + length) &&
          isAdjacent(usable, j + length - 1, j + length)
        ) {
          length += 1;
        }
        const gap = usable[j]!.start - usable[i + length - 1]!.end;
        if (gap < 0 || gap > MAX_REPEAT_GAP_SECONDS) continue;
        candidates.push({ first: i, second: j, length });
      }
    }
  }

  // Earliest first, longest first; greedy de-dup drops any candidate that
  // shares words with an already-kept finding, so each repetition is
  // reported once even when a phrase occurs three or more times.
  candidates.sort(
    (x, y) => x.first - y.first || y.length - x.length || x.second - y.second,
  );
  const overlaps = (aStart: number, aEnd: number, bStart: number, bEnd: number): boolean =>
    aStart < bEnd && bStart < aEnd;
  const kept: Candidate[] = [];
  for (const candidate of candidates) {
    const cFirst: [number, number] = [candidate.first, candidate.first + candidate.length];
    const cSecond: [number, number] = [candidate.second, candidate.second + candidate.length];
    const clash = kept.some((k) => {
      const kFirst: [number, number] = [k.first, k.first + k.length];
      const kSecond: [number, number] = [k.second, k.second + k.length];
      return (
        overlaps(cFirst[0], cFirst[1], kFirst[0], kFirst[1]) ||
        overlaps(cFirst[0], cFirst[1], kSecond[0], kSecond[1]) ||
        overlaps(cSecond[0], cSecond[1], kFirst[0], kFirst[1]) ||
        overlaps(cSecond[0], cSecond[1], kSecond[0], kSecond[1])
      );
    });
    if (!clash) kept.push(candidate);
  }

  return kept.map((candidate) => {
    const firstWords = usable.slice(candidate.first, candidate.first + candidate.length);
    const secondWords = usable.slice(candidate.second, candidate.second + candidate.length);
    const firstLast = firstWords[firstWords.length - 1]!;
    const secondLast = secondWords[secondWords.length - 1]!;
    return {
      category: "repeated-phrase" as const,
      interval: {
        startSeconds: firstWords[0]!.start,
        endSeconds: secondLast.end,
      },
      spans: [
        {
          startSeconds: firstWords[0]!.start,
          endSeconds: firstLast.end,
          text: firstWords.map((w) => w.text).join(" "),
        },
        {
          startSeconds: secondWords[0]!.start,
          endSeconds: secondLast.end,
          text: secondWords.map((w) => w.text).join(" "),
        },
      ],
      evidence: { phrase: firstWords.map((w) => w.key).join(" ") },
    };
  });
}

/**
 * Finds sustained pace deviations. See the module header for the method:
 * prefix sums over word durations and capped gaps give each window's speaking
 * time, which is compared against the baseline over all usable words.
 */
function paceFindings(usable: readonly UsableWord[]): Finding[] {
  const m = usable.length;
  if (m < PACE_WINDOW_WORDS) return [];

  // prefDur[i] = total duration of words [0, i); prefGap[i] = total capped
  // gap before words [0, i).
  const prefDur = new Array<number>(m + 1).fill(0);
  const prefGap = new Array<number>(m + 1).fill(0);
  for (let i = 0; i < m; i += 1) {
    const word = usable[i]!;
    prefDur[i + 1] = prefDur[i]! + Math.max(0, word.end - word.start);
    const gap =
      i === 0
        ? 0
        : Math.min(Math.max(0, word.start - usable[i - 1]!.end), PACE_GAP_CAP_SECONDS);
    prefGap[i + 1] = prefGap[i]! + gap;
  }

  /** Speaking time (seconds) of words [a, b], inclusive. */
  function speakingTime(a: number, b: number): number {
    return prefDur[b + 1]! - prefDur[a]! + (prefGap[b + 1]! - prefGap[a + 1]!);
  }

  /** Words per minute over words [a, b]; null when there is no measurable time. */
  function wpm(a: number, b: number): number | null {
    const time = speakingTime(a, b);
    if (time <= 0) return null;
    return ((b - a + 1) / time) * 60;
  }

  const baseline = wpm(0, m - 1);
  if (baseline === null || baseline <= 0) return [];

  const flagged: { start: number; direction: "fast" | "slow" }[] = [];
  for (let s = 0; s + PACE_WINDOW_WORDS <= m; s += PACE_STEP_WORDS) {
    const value = wpm(s, s + PACE_WINDOW_WORDS - 1);
    if (value === null) continue;
    if (value > baseline * PACE_FAST_FACTOR) {
      flagged.push({ start: s, direction: "fast" });
    } else if (value < baseline * PACE_SLOW_FACTOR) {
      flagged.push({ start: s, direction: "slow" });
    }
  }

  // Merge consecutive flagged windows in the same direction into one finding.
  interface Run {
    start: number;
    end: number;
    lastStart: number;
    direction: "fast" | "slow";
  }
  const runs: Run[] = [];
  let current: Run | null = null;
  for (const window of flagged) {
    if (
      current &&
      current.direction === window.direction &&
      window.start - current.lastStart <= PACE_STEP_WORDS
    ) {
      current.end = window.start + PACE_WINDOW_WORDS - 1;
      current.lastStart = window.start;
    } else {
      if (current) runs.push(current);
      current = {
        start: window.start,
        end: window.start + PACE_WINDOW_WORDS - 1,
        lastStart: window.start,
        direction: window.direction,
      };
    }
  }
  if (current) runs.push(current);

  const findings: Finding[] = [];
  for (const run of runs) {
    const time = speakingTime(run.start, run.end);
    if (time <= 0) continue;
    const value = ((run.end - run.start + 1) / time) * 60;
    const first = usable[run.start]!;
    const last = usable[run.end]!;
    findings.push({
      category: "pace",
      interval: { startSeconds: first.start, endSeconds: last.end },
      spans: [
        {
          startSeconds: first.start,
          endSeconds: last.end,
          text: usable
            .slice(run.start, run.end + 1)
            .map((w) => w.text)
            .join(" "),
        },
      ],
      evidence: {
        wordsPerMinute: round1(value),
        baselineWordsPerMinute: round1(baseline),
        direction: run.direction,
      },
    });
  }
  return findings;
}

/** Whether any usable word contributes measurable speaking time. */
function hasMeasurableTime(usable: readonly UsableWord[]): boolean {
  for (let i = 0; i < usable.length; i += 1) {
    const word = usable[i]!;
    if (word.end - word.start > 0) return true;
    if (i > 0 && word.start - usable[i - 1]!.end > 0) return true;
  }
  return false;
}

/**
 * Inspects timed transcript words for sustained pace changes and nearby
 * repeated phrases. Synchronous and pure.
 *
 * Words are expected in transcript order. Deleted words, words with missing or
 * non-finite timestamps, and words with no letters or digits are excluded from
 * both checks and break phrase runs so a repeated phrase never spans them;
 * the excluded words are reported in `unavailable` (deleted words excepted).
 *
 * Status is "unavailable" when neither check could run, "partial" when at
 * least one check ran but something was excluded or a check lacked material,
 * and "ok" when both checks ran on the full input.
 */
export function detectPaceAndRepeats(
  words: readonly InspectionWord[],
): InspectionResult {
  const unavailable: UnavailableCheck[] = [];
  const { usable, untimed, contentless } = usableWords(words);

  if (untimed > 0) {
    unavailable.push({
      check: "timestamps",
      reason: `${untimed} of ${words.length} words have missing or non-finite timestamps and were excluded from both checks`,
    });
  }
  if (contentless > 0) {
    unavailable.push({
      check: "word-content",
      reason: `${contentless} of ${words.length} words contain no letters or digits to compare and were excluded from both checks`,
    });
  }

  const noUsableReason =
    words.length === 0
      ? "the transcript is empty"
      : "no usable words remain after excluding deleted, untimed, or content-less words";

  const findings: Finding[] = [];
  let paceRan = false;
  let repeatRan = false;

  // Repeated phrases.
  if (usable.length === 0) {
    unavailable.push({ check: "repeated-phrase", reason: noUsableReason });
  } else if (!canRepeat(usable)) {
    unavailable.push({
      check: "repeated-phrase",
      reason: `too short or too fragmented: need ${MIN_PHRASE_WORDS * 2} consecutive usable words, or two runs of ${MIN_PHRASE_WORDS}, to compare`,
    });
  } else {
    repeatRan = true;
    findings.push(...repeatFindings(usable));
  }

  // Pace.
  if (usable.length === 0) {
    unavailable.push({ check: "pace", reason: noUsableReason });
  } else if (usable.length < PACE_WINDOW_WORDS) {
    unavailable.push({
      check: "pace",
      reason: `too short: ${usable.length} usable words, need at least ${PACE_WINDOW_WORDS} for a pace window`,
    });
  } else if (!hasMeasurableTime(usable)) {
    unavailable.push({
      check: "pace",
      reason: "no measurable speaking time (all word durations and capped gaps are zero)",
    });
  } else {
    paceRan = true;
    findings.push(...paceFindings(usable));
  }

  findings.sort((a, b) => a.interval.startSeconds - b.interval.startSeconds);

  const status: InspectionResult["status"] =
    !paceRan && !repeatRan
      ? "unavailable"
      : unavailable.length > 0
        ? "partial"
        : "ok";

  return { status, findings, unavailable };
}
