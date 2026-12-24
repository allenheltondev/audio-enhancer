/**
 * Pace and repeated-phrase inspection over timed transcript words.
 *
 * Repeated phrases: normalized (lowercase, punctuation stripped) runs of at
 * least MIN_PHRASE_WORDS words whose second occurrence starts no more than
 * MAX_REPEAT_GAP_SECONDS after the first ends. Each pair is reported once, at
 * its maximal length, with both spans.
 *
 * Pace: words are scanned in windows of PACE_WINDOW_WORDS, stepping by
 * PACE_WINDOW_STEP. A window's pace is words per minute over its speaking
 * time, where each gap between words counts for at most MAX_COUNTED_GAP_SECONDS,
 * so long pauses do not read as slow speech. The baseline is the median window
 * pace of the transcript. A run of at least PACE_MIN_WINDOWS consecutive
 * windows above FAST_RATIO x or below SLOW_RATIO x baseline is a finding.
 * Pace needs at least PACE_MIN_WORDS usable words.
 */

export type InspectionWord = {
  text: string;
  start: number | null;
  end: number | null;
  deleted?: boolean;
};

export type Span = { startSeconds: number; endSeconds: number; text: string };

export type Finding = {
  category: "pace" | "repeated-phrase";
  interval: { startSeconds: number; endSeconds: number };
  spans: Span[];
  evidence: {
    wordsPerMinute?: number;
    baselineWordsPerMinute?: number;
    direction?: "fast" | "slow";
    phrase?: string;
  };
};

export type PaceResult = {
  status: "ok" | "partial" | "unavailable";
  findings: Finding[];
  unavailable: { check: string; reason: string }[];
};

export const MIN_PHRASE_WORDS = 3;
export const MAX_REPEAT_GAP_SECONDS = 30;
export const PACE_WINDOW_WORDS = 10;
export const PACE_WINDOW_STEP = 5;
export const PACE_MIN_WINDOWS = 2;
export const PACE_MIN_WORDS = 30;
export const MAX_COUNTED_GAP_SECONDS = 0.4;
export const FAST_RATIO = 1.5;
export const SLOW_RATIO = 0.65;

type Timed = { text: string; norm: string; start: number; end: number };

const normalize = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

const spanOf = (ws: Timed[]): Span => ({
  startSeconds: ws[0]!.start,
  endSeconds: ws[ws.length - 1]!.end,
  text: ws.map((w) => w.text).join(" "),
});

function findRepeats(runs: Timed[][]): Finding[] {
  const findings: Finding[] = [];
  for (const run of runs) {
    const used = new Set<number>();
    for (let i = 0; i < run.length; i++) {
      if (used.has(i) || !run[i]!.norm) continue;
      for (let j = i + MIN_PHRASE_WORDS; j < run.length; j++) {
        if (run[j]!.start - run[i + MIN_PHRASE_WORDS - 1]!.end > MAX_REPEAT_GAP_SECONDS && run[j]!.start - run[i]!.end > MAX_REPEAT_GAP_SECONDS) break;
        if (used.has(j)) continue;
        let len = 0;
        while (j + len < run.length && i + len < j && run[i + len]!.norm === run[j + len]!.norm) len++;
        if (len < MIN_PHRASE_WORDS) continue;
        if (run[j]!.start - run[i + len - 1]!.end > MAX_REPEAT_GAP_SECONDS) continue;
        const a = run.slice(i, i + len);
        const b = run.slice(j, j + len);
        findings.push({
          category: "repeated-phrase",
          interval: { startSeconds: a[0]!.start, endSeconds: b[b.length - 1]!.end },
          spans: [spanOf(a), spanOf(b)],
          evidence: { phrase: a.map((w) => w.norm).join(" ") },
        });
        for (let k = 0; k < len; k++) {
          used.add(i + k);
          used.add(j + k);
        }
        break;
      }
    }
  }
  return findings.sort((x, y) => x.interval.startSeconds - y.interval.startSeconds);
}

function windowPace(ws: Timed[]): number {
  let seconds = 0;
  for (let i = 0; i < ws.length; i++) {
    seconds += ws[i]!.end - ws[i]!.start;
    if (i > 0) seconds += Math.min(Math.max(ws[i]!.start - ws[i - 1]!.end, 0), MAX_COUNTED_GAP_SECONDS);
  }
  return seconds > 0 ? (ws.length / seconds) * 60 : Infinity;
}

function findPace(runs: Timed[][]): Finding[] {
  const wins: { words: Timed[]; wpm: number }[][] = [];
  const all: number[] = [];
  for (const run of runs) {
    const list: { words: Timed[]; wpm: number }[] = [];
    for (let s = 0; s + PACE_WINDOW_WORDS <= run.length; s += PACE_WINDOW_STEP) {
      const words = run.slice(s, s + PACE_WINDOW_WORDS);
      const wpm = windowPace(words);
      if (Number.isFinite(wpm)) {
        list.push({ words, wpm });
        all.push(wpm);
      }
    }
    wins.push(list);
  }
  if (!all.length) return [];
  const baseline = median(all);
  const findings: Finding[] = [];
  for (const list of wins) {
    let i = 0;
    while (i < list.length) {
      const dir = list[i]!.wpm > baseline * FAST_RATIO ? "fast" : list[i]!.wpm < baseline * SLOW_RATIO ? "slow" : null;
      if (!dir) {
        i++;
        continue;
      }
      let j = i;
      while (
        j + 1 < list.length &&
        (dir === "fast" ? list[j + 1]!.wpm > baseline * FAST_RATIO : list[j + 1]!.wpm < baseline * SLOW_RATIO)
      )
        j++;
      if (j - i + 1 >= PACE_MIN_WINDOWS) {
        const seen = new Set<Timed>();
        const words: Timed[] = [];
        for (let k = i; k <= j; k++) for (const w of list[k]!.words) if (!seen.has(w)) (seen.add(w), words.push(w));
        const span = spanOf(words);
        findings.push({
          category: "pace",
          interval: { startSeconds: span.startSeconds, endSeconds: span.endSeconds },
          spans: [span],
          evidence: {
            wordsPerMinute: Math.round(windowPace(words)),
            baselineWordsPerMinute: Math.round(baseline),
            direction: dir,
          },
        });
      }
      i = j + 1;
    }
  }
  return findings;
}

export function detectPaceAndRepeats(words: readonly InspectionWord[]): PaceResult {
  const unavailable: { check: string; reason: string }[] = [];
  const checks = ["pace", "repeated-phrase"];
  if (!words || words.length === 0) {
    return {
      status: "unavailable",
      findings: [],
      unavailable: checks.map((check) => ({ check, reason: "The transcript has no words." })),
    };
  }

  // Deleted words are dropped; words without usable timestamps split the text
  // into runs so phrases and windows never span an unknown stretch.
  const runs: Timed[][] = [];
  let current: Timed[] = [];
  let untimed = 0;
  for (const w of words) {
    if (w.deleted) continue;
    if (!finite(w.start) || !finite(w.end) || w.end < w.start) {
      untimed++;
      if (current.length) runs.push(current);
      current = [];
      continue;
    }
    const norm = normalize(w.text ?? "");
    if (!norm) continue; // punctuation-only token
    current.push({ text: w.text, norm, start: w.start, end: w.end });
  }
  if (current.length) runs.push(current);

  const usable = runs.reduce((n, r) => n + r.length, 0);
  const note = untimed ? ` ${untimed} word(s) have missing or invalid timestamps and were skipped.` : "";
  const findings: Finding[] = [];

  if (usable < MIN_PHRASE_WORDS * 2) {
    unavailable.push({
      check: "repeated-phrase",
      reason: `Too few timed words (${usable}) to look for repeated phrases.${note}`,
    });
  } else {
    findings.push(...findRepeats(runs));
  }
  if (usable < PACE_MIN_WORDS) {
    unavailable.push({
      check: "pace",
      reason: `Too few timed words (${usable}, need ${PACE_MIN_WORDS}) to establish a pace baseline.${note}`,
    });
  } else {
    findings.push(...findPace(runs));
  }
  if (untimed && usable >= PACE_MIN_WORDS && !unavailable.length) {
    unavailable.push({ check: "timestamps", reason: note.trim() });
  }

  findings.sort((a, b) => a.interval.startSeconds - b.interval.startSeconds);
  const status = unavailable.length >= checks.length ? "unavailable" : unavailable.length ? "partial" : "ok";
  return { status, findings, unavailable };
}
