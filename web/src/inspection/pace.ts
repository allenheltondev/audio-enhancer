/**
 * Pace and repeated-phrase inspection over timed transcript words.
 *
 * Pace: the transcript is cut into overlapping windows of PACE_WINDOW_WORDS
 * consecutive words (stepping PACE_STEP_WORDS). A window's pace is its word
 * count divided by its speaking time: word durations plus the gaps between
 * words, with each gap capped at PACE_GAP_CAP_SECONDS so a long pause adds
 * almost nothing and never reads as slow speech. The baseline is the median
 * window pace of the transcript itself. Windows above FAST_RATIO x baseline or
 * below SLOW_RATIO x baseline are flagged, and overlapping flagged windows in
 * the same direction merge into one finding.
 *
 * Repeats: a normalized (lowercase, punctuation stripped) run of at least
 * REPEAT_MIN_WORDS words that occurs again, starting no more than
 * REPEAT_MAX_GAP_SECONDS after the first occurrence ends, is flagged once with
 * both spans. Deleted words are ignored, as if absent from the transcript.
 *
 * Words without finite timestamps are excluded and break phrase runs. The
 * affected check is reported in `unavailable`; the result is never silently clean.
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

export type PaceAndRepeatsResult = {
  status: "ok" | "partial" | "unavailable";
  findings: Finding[];
  unavailable: { check: "pace" | "repeated-phrase"; reason: string }[];
};

export const PACE_WINDOW_WORDS = 15;
export const PACE_STEP_WORDS = 5;
export const PACE_MIN_WORDS = 30;
export const PACE_GAP_CAP_SECONDS = 0.3;
export const FAST_RATIO = 1.5;
export const SLOW_RATIO = 0.65;
export const REPEAT_MIN_WORDS = 3;
export const REPEAT_MAX_GAP_SECONDS = 30;

type Timed = { token: string; text: string; start: number; end: number; run: number };

const normalize = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

export function detectPaceAndRepeats(words: readonly InspectionWord[]): PaceAndRepeatsResult {
  const unavailable: PaceAndRepeatsResult["unavailable"] = [];
  const live = (words ?? []).filter((w) => w && !w.deleted && normalize(String(w.text ?? "")) !== "");

  if (live.length === 0) {
    const reason = "no transcript words to inspect";
    return {
      status: "unavailable",
      findings: [],
      unavailable: [
        { check: "pace", reason },
        { check: "repeated-phrase", reason },
      ],
    };
  }

  // Timed words, numbered by run; an untimed word starts a new run.
  const timed: Timed[] = [];
  let run = 0;
  let untimed = 0;
  for (const w of live) {
    if (finite(w.start) && finite(w.end) && w.end >= w.start) {
      timed.push({ token: normalize(w.text), text: w.text, start: w.start, end: w.end, run });
    } else {
      untimed++;
      run++;
    }
  }
  if (untimed > 0) {
    const reason = `${untimed} of ${live.length} words have missing or invalid timestamps and were skipped`;
    unavailable.push({ check: "pace", reason }, { check: "repeated-phrase", reason });
  }

  const findings: Finding[] = [];

  if (timed.length >= PACE_MIN_WORDS) {
    findings.push(...paceFindings(timed));
  } else if (untimed === 0) {
    unavailable.push({
      check: "pace",
      reason: `transcript too short: ${timed.length} words, need at least ${PACE_MIN_WORDS}`,
    });
  }

  if (timed.length >= REPEAT_MIN_WORDS * 2) {
    findings.push(...repeatFindings(timed));
  } else if (untimed === 0) {
    unavailable.push({
      check: "repeated-phrase",
      reason: `transcript too short: ${timed.length} words, need at least ${REPEAT_MIN_WORDS * 2}`,
    });
  }

  findings.sort((a, b) => a.interval.startSeconds - b.interval.startSeconds);

  const bothDown = unavailable.some((u) => u.check === "pace") && unavailable.some((u) => u.check === "repeated-phrase");
  const status = timed.length === 0 || (bothDown && findings.length === 0 && timed.length < REPEAT_MIN_WORDS * 2)
    ? "unavailable"
    : unavailable.length > 0
      ? "partial"
      : "ok";
  return { status, findings, unavailable };
}

function windowPace(ws: Timed[]): number | undefined {
  let speaking = 0;
  let prevEnd: number | undefined;
  for (const w of ws) {
    speaking += w.end - w.start;
    if (prevEnd !== undefined) speaking += Math.min(Math.max(w.start - prevEnd, 0), PACE_GAP_CAP_SECONDS);
    prevEnd = w.end;
  }
  if (speaking <= 0) return undefined;
  return (ws.length / speaking) * 60;
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}

function paceFindings(timed: Timed[]): Finding[] {
  type Win = { from: number; to: number; wpm: number };
  const wins: Win[] = [];
  for (let from = 0; from + PACE_WINDOW_WORDS <= timed.length; from += PACE_STEP_WORDS) {
    const wpm = windowPace(timed.slice(from, from + PACE_WINDOW_WORDS));
    if (wpm !== undefined) wins.push({ from, to: from + PACE_WINDOW_WORDS, wpm });
  }
  if (wins.length < 2) return [];
  const baseline = median(wins.map((w) => w.wpm));
  if (!(baseline > 0)) return [];

  const out: Finding[] = [];
  let cur: { dir: "fast" | "slow"; from: number; to: number; rates: number[] } | undefined;
  const flush = () => {
    if (!cur) return;
    const seg = timed.slice(cur.from, cur.to);
    const start = (seg[0] as Timed).start;
    const end = (seg[seg.length - 1] as Timed).end;
    out.push({
      category: "pace",
      interval: { startSeconds: start, endSeconds: end },
      spans: [{ startSeconds: start, endSeconds: end, text: seg.map((w) => w.text).join(" ") }],
      evidence: {
        wordsPerMinute: Math.round(windowPace(seg) ?? median(cur.rates)),
        baselineWordsPerMinute: Math.round(baseline),
        direction: cur.dir,
      },
    });
    cur = undefined;
  };
  for (const w of wins) {
    const ratio = w.wpm / baseline;
    const dir = ratio > FAST_RATIO ? "fast" : ratio < SLOW_RATIO ? "slow" : undefined;
    if (dir && cur && cur.dir === dir && w.from <= cur.to) {
      cur.to = w.to;
      cur.rates.push(w.wpm);
    } else {
      flush();
      if (dir) cur = { dir, from: w.from, to: w.to, rates: [w.wpm] };
    }
  }
  flush();
  return out;
}

function repeatFindings(timed: Timed[]): Finding[] {
  const n = timed.length;
  const at = (k: number): Timed => timed[k] as Timed;
  const out: Finding[] = [];
  const usedFirst = new Set<number>();

  for (let i = 0; i < n; i++) {
    for (let j = i + REPEAT_MIN_WORDS; j < n; j++) {
      if (at(j).start - at(i).end > REPEAT_MAX_GAP_SECONDS) break;
      if (at(i).token !== at(j).token) continue;
      // Only start at the beginning of a maximal match.
      if (i > 0 && j > 0 && at(i - 1).run === at(i).run && at(j - 1).run === at(j).run && at(i - 1).token === at(j - 1).token) {
        continue;
      }
      let len = 0;
      while (
        j + len < n &&
        i + len < j &&
        at(i + len).token === at(j + len).token &&
        at(i + len).run === at(i).run &&
        at(j + len).run === at(j).run
      ) {
        len++;
      }
      if (len < REPEAT_MIN_WORDS || usedFirst.has(i)) continue;
      const a = timed.slice(i, i + len);
      const b = timed.slice(j, j + len);
      if ((b[0] as Timed).start - (a[a.length - 1] as Timed).end > REPEAT_MAX_GAP_SECONDS) continue;
      usedFirst.add(i);
      const span = (ws: Timed[]): Span => ({
        startSeconds: (ws[0] as Timed).start,
        endSeconds: (ws[ws.length - 1] as Timed).end,
        text: ws.map((w) => w.text).join(" "),
      });
      out.push({
        category: "repeated-phrase",
        interval: { startSeconds: (a[0] as Timed).start, endSeconds: (b[b.length - 1] as Timed).end },
        spans: [span(a), span(b)],
        evidence: { phrase: a.map((w) => w.token).join(" ") },
      });
    }
  }
  return out;
}
