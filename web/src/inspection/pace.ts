// Inspection of a transcript's timed words for possible retakes: sustained pace changes
// and nearby repeated phrases. Pure logic, no React, no DOM. Unit tested in pace.test.ts.
//
// Both checks run on the kept words (deleted words are cut from the audio, so they take
// no part) that have usable timestamps: finite start and end, end >= start. Kept words
// without one are left out and each check says so in `unavailable` — a check that could
// not see every word is never reported as clean.
//
// Pace: the speech rate is words per minute of *speech time* — word durations plus each
// gap between words capped at PAUSE_GAP_SECONDS — so a long pause on its own never reads
// as slow speech, while deliberately slow reading with long gaps between words still
// reads slow. The rate of a sliding window of PACE_WINDOW_WORDS consecutive words is
// compared with the transcript's own baseline (the median window rate): a window above
// FAST_FACTOR x baseline flags fast, below SLOW_FACTOR x baseline flags slow, and
// overlapping flagged windows of one direction merge into a single finding. Fewer than
// MIN_PACE_WORDS usable words means no baseline, and the check is marked unavailable.
//
// Repeated phrase: words are normalized (lowercase, punctuation stripped) and searched
// for a phrase of REPEAT_MIN_PHRASE_WORDS or more words appearing twice, the second span
// starting at most REPEAT_MAX_GAP_SECONDS after the first ends. A match whose spans
// overlap a deleted word in time is dropped (what is deleted is already handled), and
// contained or overlapping matches flag once, longest phrase first. Fewer than
// MIN_REPEAT_WORDS usable words cannot hold two such spans, and the check is marked
// unavailable.

/** A timed word as inspection sees it: times may be missing, and deleted words are cut. */
export interface InspectionWord {
  text: string;
  start: number | null;
  end: number | null;
  deleted?: boolean;
}

export interface FindingSpan {
  startSeconds: number;
  endSeconds: number;
  text: string;
}

export interface FindingEvidence {
  wordsPerMinute?: number;
  baselineWordsPerMinute?: number;
  direction?: "fast" | "slow";
  phrase?: string;
}

/** One suspicious stretch: a pace change, or a repeated phrase with both its spans. */
export interface Finding {
  category: "pace" | "repeated-phrase";
  interval: { startSeconds: number; endSeconds: number };
  spans: FindingSpan[];
  evidence: FindingEvidence;
}

/** A check that could not run, or ran without seeing every word. */
export interface UnavailableCheck {
  check: "pace" | "repeated-phrase";
  reason: string;
}

export interface PaceAndRepeatsResult {
  /** "unavailable": no check could run; "partial": a check could not run or words were left out; "ok": otherwise. */
  status: "ok" | "partial" | "unavailable";
  findings: Finding[];
  unavailable: UnavailableCheck[];
}

/** Gaps between words count as speech time only up to this many seconds; the rest is a pause. */
export const PAUSE_GAP_SECONDS = 1;
/** Words per pace window; the window slides one word at a time. */
export const PACE_WINDOW_WORDS = 10;
/** Usable words needed for a pace baseline: two windows, so no window is judged only by itself. */
export const MIN_PACE_WORDS = 2 * PACE_WINDOW_WORDS;
/** A window faster than this x the baseline flags as fast. */
export const FAST_FACTOR = 1.5;
/** A window slower than this x the baseline flags as slow. */
export const SLOW_FACTOR = 0.65;
/** Shortest repeated phrase that flags, in words. */
export const REPEAT_MIN_PHRASE_WORDS = 3;
/** The second span must start within this many seconds of the first ending. */
export const REPEAT_MAX_GAP_SECONDS = 30;
/** Usable words needed to hold two non-overlapping repeated phrases. */
export const MIN_REPEAT_WORDS = 2 * REPEAT_MIN_PHRASE_WORDS;

interface TimedWord {
  text: string;
  start: number;
  end: number;
}

function finite(n: number | null): n is number {
  return typeof n === "number" && Number.isFinite(n);
}

/** Lowercase with punctuation stripped: "Gear," and "gear" normalize alike. */
function normalize(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * Speech seconds over words[from..to] (inclusive): word durations plus each gap,
 * capped at PAUSE_GAP_SECONDS so a long pause is not read as slow speech.
 */
function speechSeconds(words: readonly TimedWord[], from: number, to: number): number {
  let seconds = 0;
  for (let i = from; i <= to; i++) {
    const w = words[i]!;
    seconds += w.end - w.start;
    if (i > from) {
      const gap = w.start - words[i - 1]!.end;
      seconds += Math.min(Math.max(gap, 0), PAUSE_GAP_SECONDS);
    }
  }
  return seconds;
}

/** The rate of every window of PACE_WINDOW_WORDS consecutive words; null where no speech time. */
function windowRates(words: readonly TimedWord[]): (number | null)[] {
  const rates: (number | null)[] = [];
  for (let s = 0; s + PACE_WINDOW_WORDS <= words.length; s++) {
    const seconds = speechSeconds(words, s, s + PACE_WINDOW_WORDS - 1);
    rates.push(seconds > 0 ? (PACE_WINDOW_WORDS / seconds) * 60 : null);
  }
  return rates;
}

function paceFindings(words: readonly TimedWord[], rates: readonly (number | null)[], baseline: number): Finding[] {
  const findings: Finding[] = [];
  let group: { direction: "fast" | "slow"; from: number; to: number } | null = null;
  const flush = () => {
    if (!group) return;
    const first = words[group.from]!;
    const last = words[group.to]!;
    const count = group.to - group.from + 1;
    const seconds = speechSeconds(words, group.from, group.to);
    findings.push({
      category: "pace",
      interval: { startSeconds: first.start, endSeconds: last.end },
      spans: [
        {
          startSeconds: first.start,
          endSeconds: last.end,
          text: words.slice(group.from, group.to + 1).map((w) => w.text).join(" "),
        },
      ],
      evidence: {
        wordsPerMinute: seconds > 0 ? round1((count / seconds) * 60) : undefined,
        baselineWordsPerMinute: round1(baseline),
        direction: group.direction,
      },
    });
    group = null;
  };
  for (let s = 0; s < rates.length; s++) {
    const rate = rates[s]!;
    const direction =
      rate === null ? null : rate > FAST_FACTOR * baseline ? "fast" : rate < SLOW_FACTOR * baseline ? "slow" : null;
    if (direction === null) { flush(); continue; }
    // Merge while the windows' word ranges overlap or touch and the direction is the same.
    if (group && group.direction === direction && s <= group.to + 1) {
      group.to = s + PACE_WINDOW_WORDS - 1;
    } else {
      flush();
      group = { direction, from: s, to: s + PACE_WINDOW_WORDS - 1 };
    }
  }
  flush();
  return findings;
}

interface SeqWord extends TimedWord {
  token: string;
}

interface Candidate {
  i: number;
  j: number;
  len: number;
}

function rangesOverlap(aFrom: number, aTo: number, bFrom: number, bTo: number): boolean {
  return aFrom <= bTo && bFrom <= aTo;
}

/** A deleted word overlapping either span in time means the match is already handled. */
function touchesDeleted(aStart: number, aEnd: number, bStart: number, bEnd: number, deleted: readonly TimedWord[]): boolean {
  return deleted.some(
    (d) => (d.start < aEnd && d.end > aStart) || (d.start < bEnd && d.end > bStart),
  );
}

function repeatFindings(seq: readonly SeqWord[], deleted: readonly TimedWord[]): Finding[] {
  const m = seq.length;
  const candidates: Candidate[] = [];
  for (let i = 0; i < m; i++) {
    for (let j = i + REPEAT_MIN_PHRASE_WORDS; j < m; j++) {
      // Longest common run from i and j, with the spans not overlapping (len <= j - i).
      let len = 0;
      while (i + len < j && j + len < m && seq[i + len]!.token === seq[j + len]!.token) len++;
      if (len < REPEAT_MIN_PHRASE_WORDS) continue;
      const aStart = seq[i]!.start;
      const aEnd = seq[i + len - 1]!.end;
      const bStart = seq[j]!.start;
      const bEnd = seq[j + len - 1]!.end;
      const gap = bStart - aEnd;
      if (gap < 0 || gap > REPEAT_MAX_GAP_SECONDS) continue;
      if (touchesDeleted(aStart, aEnd, bStart, bEnd, deleted)) continue;
      candidates.push({ i, j, len });
    }
  }
  // Drop candidates contained in a longer one, then accept non-overlapping ones, longest
  // phrase first at each start, so a repeated passage flags once with both spans.
  const maximal = candidates.filter(
    (c) =>
      !candidates.some(
        (o) => o !== c && o.i <= c.i && o.i + o.len >= c.i + c.len && o.j <= c.j && o.j + o.len >= c.j + c.len,
      ),
  );
  maximal.sort((x, y) => x.i - y.i || y.len - x.len || x.j - y.j);
  const accepted: Candidate[] = [];
  for (const c of maximal) {
    const overlaps = accepted.some(
      (a) =>
        rangesOverlap(c.i, c.i + c.len - 1, a.i, a.i + a.len - 1) ||
        rangesOverlap(c.i, c.i + c.len - 1, a.j, a.j + a.len - 1) ||
        rangesOverlap(c.j, c.j + c.len - 1, a.i, a.i + a.len - 1) ||
        rangesOverlap(c.j, c.j + c.len - 1, a.j, a.j + a.len - 1),
    );
    if (!overlaps) accepted.push(c);
  }
  return accepted.map((c) => {
    const aWords = seq.slice(c.i, c.i + c.len);
    const bWords = seq.slice(c.j, c.j + c.len);
    const span = (ws: readonly SeqWord[]) => ({
      startSeconds: ws[0]!.start,
      endSeconds: ws[ws.length - 1]!.end,
      text: ws.map((w) => w.text).join(" "),
    });
    const spanA = span(aWords);
    const spanB = span(bWords);
    return {
      category: "repeated-phrase" as const,
      interval: { startSeconds: spanA.startSeconds, endSeconds: spanB.endSeconds },
      spans: [spanA, spanB],
      evidence: { phrase: aWords.map((w) => w.token).join(" ") },
    };
  });
}

/**
 * Inspects timed words for sustained pace changes and nearby repeated phrases, both
 * possible retakes. Synchronous and pure. Checks that cannot run (no words, no usable
 * timestamps, too short a transcript) are listed in `unavailable` rather than reported
 * as clean; `status` is "unavailable" when no check could run, "partial" when some
 * could not or some words were left out, and "ok" otherwise.
 */
export function detectPaceAndRepeats(words: readonly InspectionWord[]): PaceAndRepeatsResult {
  const unavailable: UnavailableCheck[] = [];
  const findings: Finding[] = [];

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

  // Kept words with usable timestamps, in time order. Deleted words are cut from the
  // audio and take no part in either check; kept words without usable timestamps are
  // left out and counted, so the checks can say they did not see every word.
  const kept: TimedWord[] = [];
  const deletedTimed: TimedWord[] = [];
  let skipped = 0;
  for (const w of words) {
    const usable =
      finite(w.start) && finite(w.end) && w.end >= w.start
        ? { start: w.start, end: w.end }
        : null;
    if (w.deleted) {
      if (usable) deletedTimed.push({ text: w.text, ...usable });
      continue;
    }
    if (!usable) { skipped++; continue; }
    kept.push({ text: w.text, ...usable });
  }
  kept.sort((a, b) => a.start - b.start);

  if (kept.length === 0) {
    const reason =
      skipped === words.length
        ? "every word has missing or non-finite timestamps"
        : skipped > 0
          ? "no kept words have usable timestamps"
          : "every word is deleted";
    return {
      status: "unavailable",
      findings: [],
      unavailable: [
        { check: "pace", reason },
        { check: "repeated-phrase", reason },
      ],
    };
  }

  const skippedNote = (check: UnavailableCheck["check"]): UnavailableCheck => ({
    check,
    reason: `${skipped} ${skipped === 1 ? "word was" : "words were"} left out for missing or non-finite timestamps`,
  });

  // ---- Pace ----
  let paceRan = false;
  if (kept.length < MIN_PACE_WORDS) {
    unavailable.push({
      check: "pace",
      reason: `only ${kept.length} usable words; a pace baseline needs at least ${MIN_PACE_WORDS}`,
    });
  } else {
    const rates = windowRates(kept);
    const valid = rates.filter((r): r is number => r !== null);
    if (valid.length === 0) {
      unavailable.push({ check: "pace", reason: "no measurable speech time in any window" });
    } else {
      paceRan = true;
      findings.push(...paceFindings(kept, rates, median(valid)));
      if (skipped > 0) unavailable.push(skippedNote("pace"));
    }
  }

  // ---- Repeated phrases ----
  // Punctuation-only words carry no phrase content and stay out of the match sequence.
  const seq: SeqWord[] = [];
  for (const w of kept) {
    const token = normalize(w.text);
    if (token) seq.push({ ...w, token });
  }
  let repeatsRan = false;
  if (seq.length < MIN_REPEAT_WORDS) {
    unavailable.push({
      check: "repeated-phrase",
      reason: `only ${seq.length} usable words; a repeated phrase of ${REPEAT_MIN_PHRASE_WORDS} words needs at least ${MIN_REPEAT_WORDS}`,
    });
  } else {
    repeatsRan = true;
    findings.push(...repeatFindings(seq, deletedTimed));
    if (skipped > 0) unavailable.push(skippedNote("repeated-phrase"));
  }

  const ran = (paceRan ? 1 : 0) + (repeatsRan ? 1 : 0);
  const status = ran === 0 ? "unavailable" : unavailable.length > 0 ? "partial" : "ok";
  findings.sort((a, b) => a.interval.startSeconds - b.interval.startSeconds);
  return { status, findings, unavailable };
}
