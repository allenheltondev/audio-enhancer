/**
 * Pace and repeated-phrase inspection over timed transcript words.
 *
 * Pace: kept (non-deleted) words are grouped into consecutive chunks of
 * CHUNK_WORDS words. A chunk's pace is words per minute of *speaking* time:
 * word durations plus the gaps between words, with each gap capped at
 * MAX_GAP_SECONDS so a long pause does not read as slow speech. The baseline
 * is the median chunk pace of the transcript. A segment is flagged when at
 * least MIN_SUSTAINED_CHUNKS consecutive chunks are above FAST_RATIO x or
 * below SLOW_RATIO x the baseline. Needs MIN_PACE_WORDS timed words.
 *
 * Repeated phrases: after case/punctuation normalization, a phrase of at
 * least MIN_PHRASE_WORDS words that recurs with the second span starting at
 * most MAX_REPEAT_GAP_SECONDS after the first ends is flagged once, with both
 * spans. Deleted words are ignored (they are not in the edited audio).
 */

export interface InspectionWord {
  text: string;
  start: number | null;
  end: number | null;
  deleted?: boolean;
}

export interface Span {
  startSeconds: number;
  endSeconds: number;
  text: string;
}

export interface Finding {
  category: "pace" | "repeated-phrase";
  interval: { startSeconds: number; endSeconds: number };
  spans: Span[];
  evidence: {
    wordsPerMinute?: number;
    baselineWordsPerMinute?: number;
    direction?: "fast" | "slow";
    phrase?: string;
  };
}

export interface PaceAndRepeatsResult {
  status: "ok" | "partial" | "unavailable";
  findings: Finding[];
  unavailable: { check: string; reason: string }[];
}

export const CHUNK_WORDS = 10;
export const MIN_SUSTAINED_CHUNKS = 2;
export const MIN_PACE_WORDS = CHUNK_WORDS * 3;
export const FAST_RATIO = 1.5;
export const SLOW_RATIO = 0.65;
export const MAX_GAP_SECONDS = 0.35;
export const MIN_PHRASE_WORDS = 3;
export const MAX_REPEAT_GAP_SECONDS = 30;

interface Timed {
  text: string;
  norm: string;
  start: number;
  end: number;
}

const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

const normalize = (text: string): string =>
  text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

const round = (n: number) => Math.round(n * 10) / 10;

const median = (values: number[]): number => {
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

export function detectPaceAndRepeats(words: readonly InspectionWord[]): PaceAndRepeatsResult {
  const unavailable: { check: string; reason: string }[] = [];
  const kept = (words ?? []).filter((w) => !w.deleted);

  if (kept.length === 0) {
    const reason = words && words.length ? "no non-deleted words" : "no words provided";
    return {
      status: "unavailable",
      findings: [],
      unavailable: [
        { check: "pace", reason },
        { check: "repeated-phrase", reason },
      ],
    };
  }

  // Sequence of words with usable timing; null marks an untimed word (a break).
  const seq: (Timed | null)[] = [];
  let untimed = 0;
  for (const w of kept) {
    const norm = normalize(String(w.text ?? ""));
    if (!norm) continue; // punctuation-only token
    if (finite(w.start) && finite(w.end) && w.end >= w.start) {
      seq.push({ text: w.text, norm, start: w.start, end: w.end });
    } else {
      untimed++;
      seq.push(null);
    }
  }
  const timedCount = seq.length - untimed;
  if (untimed > 0) {
    const reason = `${untimed} word(s) have missing or non-finite timestamps`;
    unavailable.push({ check: "timestamps", reason });
  }

  const findings: Finding[] = [];
  const runs: Timed[][] = [];
  let cur: Timed[] = [];
  for (const t of seq) {
    if (t) cur.push(t);
    else if (cur.length) (runs.push(cur), (cur = []));
  }
  if (cur.length) runs.push(cur);

  // Repeated phrases
  if (timedCount < MIN_PHRASE_WORDS * 2) {
    unavailable.push({
      check: "repeated-phrase",
      reason: `transcript too short (${timedCount} timed words, need ${MIN_PHRASE_WORDS * 2})`,
    });
  } else {
    for (const run of runs) findings.push(...findRepeats(run));
  }

  // Pace
  if (timedCount < MIN_PACE_WORDS) {
    unavailable.push({
      check: "pace",
      reason: `transcript too short (${timedCount} timed words, need ${MIN_PACE_WORDS})`,
    });
  } else {
    findings.push(...findPace(runs));
  }

  findings.sort((a, b) => a.interval.startSeconds - b.interval.startSeconds);

  const checksUnavailable = unavailable.filter((u) => u.check !== "timestamps").length;
  const allTimingLost = timedCount === 0;
  let status: PaceAndRepeatsResult["status"] = "ok";
  if (allTimingLost || checksUnavailable >= 2) status = "unavailable";
  else if (unavailable.length > 0) status = "partial";
  return { status, findings, unavailable };
}

function span(ws: Timed[]): Span {
  return {
    startSeconds: ws[0]!.start,
    endSeconds: ws[ws.length - 1]!.end,
    text: ws.map((w) => w.text).join(" "),
  };
}

function findRepeats(run: Timed[]): Finding[] {
  const out: Finding[] = [];
  const used = new Array(run.length).fill(false);
  for (let i = 0; i < run.length; i++) {
    if (used[i]) continue;
    let bestLen = 0;
    let bestJ = -1;
    for (let j = i + MIN_PHRASE_WORDS; j < run.length; j++) {
      if (used[j]) continue;
      let len = 0;
      while (
        j + len < run.length &&
        i + len < j &&
        !used[i + len] &&
        !used[j + len] &&
        run[i + len]!.norm === run[j + len]!.norm
      ) len++;
      if (len < MIN_PHRASE_WORDS) continue;
      if (run[j]!.start - run[i + len - 1]!.end > MAX_REPEAT_GAP_SECONDS) continue;
      if (len > bestLen) (bestLen = len, (bestJ = j));
    }
    if (bestLen === 0) continue;
    const a = run.slice(i, i + bestLen);
    const b = run.slice(bestJ, bestJ + bestLen);
    for (let k = 0; k < bestLen; k++) (used[i + k] = true, (used[bestJ + k] = true));
    out.push({
      category: "repeated-phrase",
      interval: { startSeconds: a[0]!.start, endSeconds: b[b.length - 1]!.end },
      spans: [span(a), span(b)],
      evidence: { phrase: a.map((w) => w.norm).join(" ") },
    });
    i += bestLen - 1;
  }
  return out;
}

interface Chunk {
  words: Timed[];
  wpm: number;
}

function findPace(runs: Timed[][]): Finding[] {
  const chunks: Chunk[] = [];
  for (const run of runs) {
    for (let i = 0; i + CHUNK_WORDS <= run.length; i += CHUNK_WORDS) {
      const ws = run.slice(i, i + CHUNK_WORDS);
      let speaking = 0;
      for (let k = 0; k < ws.length; k++) {
        speaking += ws[k]!.end - ws[k]!.start;
        if (k > 0) speaking += Math.min(Math.max(ws[k]!.start - ws[k - 1]!.end, 0), MAX_GAP_SECONDS);
      }
      if (speaking <= 0) continue;
      chunks.push({ words: ws, wpm: (ws.length / speaking) * 60 });
    }
  }
  if (chunks.length < MIN_SUSTAINED_CHUNKS + 1) return [];
  const baseline = median(chunks.map((c) => c.wpm));
  if (!(baseline > 0)) return [];

  const dir = (c: Chunk): "fast" | "slow" | null =>
    c.wpm > baseline * FAST_RATIO ? "fast" : c.wpm < baseline * SLOW_RATIO ? "slow" : null;

  const out: Finding[] = [];
  let i = 0;
  while (i < chunks.length) {
    const d = dir(chunks[i]!);
    if (!d) { i++; continue; }
    let j = i;
    while (j + 1 < chunks.length && dir(chunks[j + 1]!) === d) j++;
    if (j - i + 1 >= MIN_SUSTAINED_CHUNKS) {
      const ws = chunks.slice(i, j + 1).flatMap((c) => c.words);
      const wpm = chunks.slice(i, j + 1).reduce((s, c) => s + c.wpm, 0) / (j - i + 1);
      const s = span(ws);
      out.push({
        category: "pace",
        interval: { startSeconds: s.startSeconds, endSeconds: s.endSeconds },
        spans: [s],
        evidence: { wordsPerMinute: round(wpm), baselineWordsPerMinute: round(baseline), direction: d },
      });
    }
    i = j + 1;
  }
  return out;
}
