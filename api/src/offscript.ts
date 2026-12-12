// Off-script audio: which transcript words do not line up with the linked post's spoken text
// (its script, see script.ts). Probable ad-libs, false starts and retakes. No model call.
//
// 1. Both sides become normalized tokens (case, punctuation and apostrophes ignored).
// 2. Anchors: every run of three transcript tokens that occurs at most twice in the script is a
//    likely match (transcript position, script position), as in script.ts.
// 3. The longest chain of anchors that moves forward in both the transcript and the script is the
//    reading path. Where a passage was read more than once its anchors repeat; among equally long
//    chains the one through the latest takes is kept, so every take but the last falls outside it.
//    A stray match far away (an outro that repeats the intro) cannot outvote the reading path.
// 4. Between consecutive anchors of the chain the tokens are matched with an LCS (preferring later
//    transcript tokens at ties, for the same reason) in which a likely mishearing counts as a match
//    (same first letter, four letters or more, at most two edits: "trek" and "trick", "gere" and
//    "gear"), so the work is done in small windows and a
//    60-minute transcript takes milliseconds. Where the two sides of a window are about as long (a
//    stretch read with a few words misheard) every LCS match counts. Where they are not (speech with
//    no counterpart, or a part of the post that was skipped) only runs of NGRAM or more consecutive
//    matches count, so common words ("the", "and a") do not break an ad-lib into unflagged pieces.
//    A window too large to align (more than MAX_CELLS) is left alone rather than guessed at.
// 5. Conservative flagging: a word is off-script only if none of its tokens matched; filler words
//    and words without letters or digits are neutral (they neither flag nor break a run); and only
//    runs of at least MIN_RUN off-script words are flagged, so a misheard word or two inside a
//    matching sentence never is. If too little of the transcript follows the script at all (the
//    wrong post is linked), nothing is flagged.

import { tokenize } from "./script.js";

/** The fewest consecutive off-script words that are flagged. */
export const MIN_RUN = 3;
/** Below this share of matched transcript tokens the recording is not a reading of the post: flag nothing. */
export const MIN_COVERAGE = 0.3;
const NGRAM = 3;
const MAX_OCCURRENCES = 2;
/** A window whose sides differ by at most TIGHT_SLACK tokens and are at most TIGHT_MAX long is a misheard stretch: all matches count. */
const TIGHT_SLACK = 2;
const TIGHT_MAX = 12;
const UNMATCHED = -1;
const SOMEWHERE = -2;

/**
 * Moves each match to the last identical unmatched token before the next match, so where the same
 * word was said twice in a row (a retake starting "the ... the trick is") the later one is the take
 * that counts. The order of matches on both sides is unchanged.
 */
function slideToLaterTakes(tokens: readonly string[], matched: Int32Array) {
  let next = tokens.length; // the next matched token after t
  for (let t = tokens.length - 1; t >= 0; t--) {
    if (matched[t] === UNMATCHED) continue;
    if (matched[t]! >= 0) {
      for (let u = next - 1; u > t; u--) {
        if (matched[u] === UNMATCHED && tokens[u] === tokens[t]) { matched[u] = matched[t]!; matched[t] = UNMATCHED; t = u; break; }
      }
    }
    next = t;
  }
}

/** Windows up to this size also match likely mishearings; bigger ones match exact tokens only. */
const FUZZY_CELLS = 250_000;
/** The largest window (transcript tokens times script tokens) aligned word by word. */
const MAX_CELLS = 4_000_000;
/** Hesitations: neutral, like web/src/transcript/cuts.ts FILLERS. */
const FILLERS = new Set(["um", "uh", "er", "ah", "hmm", "mm"]);

export interface OffScriptOptions { minRun?: number }

/** Indices (ascending) of the words that do not follow the script. */
export function findOffScript(words: readonly { text: string }[], script: string, { minRun = MIN_RUN }: OffScriptOptions = {}): number[] {
  // 1. Tokens.
  const tokens: string[] = [];
  const owner: number[] = []; // token -> word index
  const neutral = words.map((word, i) => {
    const wordTokens = tokenize(word.text);
    const isNeutral = wordTokens.length === 0 || (wordTokens.length === 1 && FILLERS.has(wordTokens[0]!));
    // Fillers are left out of the alignment too: "so, uh, what is" still reads as "so what is".
    if (!isNeutral) for (const token of wordTokens) { tokens.push(token); owner.push(i); }
    return isNeutral;
  });
  const scriptTokens = tokenize(script);
  if (!tokens.length || !scriptTokens.length) return [];
  /** Per transcript token: the script position it matched, UNMATCHED, or SOMEWHERE (matched, position not worked out). */
  const matched = new Int32Array(tokens.length).fill(UNMATCHED);

  // 2. Anchors, in transcript order.
  const ngrams = new Map<string, number[]>();
  for (let s = 0; s + NGRAM <= scriptTokens.length; s++) {
    const key = scriptTokens.slice(s, s + NGRAM).join(" ");
    const list = ngrams.get(key);
    if (list) list.push(s); else ngrams.set(key, [s]);
  }
  const anchorT: number[] = [];
  const anchorS: number[] = [];
  for (let t = 0; t + NGRAM <= tokens.length; t++) {
    const found = ngrams.get(tokens.slice(t, t + NGRAM).join(" "));
    if (!found || found.length > MAX_OCCURRENCES) continue;
    for (const s of found) { anchorT.push(t); anchorS.push(s); }
  }

  // 3. The chain: longest increasing in both, through the latest takes.
  const chain = longestChain(anchorT, anchorS, scriptTokens.length);

  // 4. Word-level matching between chain anchors (and before the first and after the last).
  // t0 and s0: the first tokens not matched or aligned yet. An anchor matches its three tokens, except
  // those that reach the next anchor of the chain on either side (it may continue on another take).
  let t0 = 0;
  let s0 = 0;
  chain.forEach((k, c) => {
    const t = anchorT[k]!;
    const s = anchorS[k]!;
    const next = chain[c + 1];
    const tNext = next === undefined ? Infinity : anchorT[next]!;
    const sNext = next === undefined ? Infinity : anchorS[next]!;
    align(tokens, scriptTokens, t0, t, s0, s, matched);
    let d = 0;
    for (; d < NGRAM && t + d < tNext && s + d < sNext; d++) if (t + d >= t0 && s + d >= s0) matched[t + d] = s + d;
    t0 = Math.max(t0, t + d);
    s0 = Math.max(s0, s + d);
  });
  align(tokens, scriptTokens, t0, tokens.length, s0, scriptTokens.length, matched);
  slideToLaterTakes(tokens, matched);

  let count = 0;
  for (const m of matched) if (m !== UNMATCHED) count++;
  if (count < MIN_COVERAGE * tokens.length) return [];

  // 5. Words, then runs.
  const wordMatched = new Uint8Array(words.length);
  owner.forEach((w, t) => { if (matched[t] !== UNMATCHED) wordMatched[w] = 1; });
  const flagged: number[] = [];
  let i = 0;
  while (i < words.length) {
    if (wordMatched[i] || neutral[i]) { i++; continue; }
    // A run: off-script words, with neutral words allowed between them.
    let last = i;
    let off = 0;
    let j = i;
    for (; j < words.length && !wordMatched[j]; j++) {
      if (!neutral[j]) { off++; last = j; }
    }
    if (off >= minRun) for (let k = i; k <= last; k++) flagged.push(k);
    i = j;
  }
  return flagged;
}

/**
 * The longest chain of anchors increasing in both transcript (t) and script (s) position, as anchor
 * indices in order. Anchors are sorted by t. Among the longest chains, each step back from the end
 * takes the latest possible anchor, which puts the chain through the last take of a repeated passage.
 */
function longestChain(t: readonly number[], s: readonly number[], scriptLength: number): number[] {
  const n = t.length;
  if (!n) return [];
  // length[k]: the longest chain ending at anchor k. Prefix maximum over script positions (Fenwick tree).
  const length = new Int32Array(n);
  const tree = new Int32Array(scriptLength + 1);
  const query = (pos: number) => { let best = 0; for (let i = pos; i > 0; i -= i & -i) best = Math.max(best, tree[i]!); return best; };
  const update = (pos: number, value: number) => { for (let i = pos; i <= scriptLength; i += i & -i) tree[i] = Math.max(tree[i]!, value); };
  for (let k = 0; k < n;) {
    let end = k;
    while (end < n && t[end] === t[k]) end++;
    // Anchors at the same transcript position cannot chain to each other: compute all, then insert.
    for (let m = k; m < end; m++) length[m] = query(s[m]!) + 1; // script positions < s[m] are tree slots 1..s[m]
    for (let m = k; m < end; m++) update(s[m]! + 1, length[m]!);
    k = end;
  }
  // Anchors of each chain length, in transcript order.
  const levels: number[][] = [];
  let best = 0;
  for (let k = 0; k < n; k++) {
    (levels[length[k]!] ??= []).push(k);
    if (length[k]! >= best) best = length[k]!;
  }
  const chain: number[] = [];
  let current = levels[best]![levels[best]!.length - 1]!;
  chain.push(current);
  for (let level = best - 1; level >= 1; level--) {
    const candidates = levels[level]!;
    // The latest anchor of this level that comes before `current` on both sides.
    let low = 0;
    let high = candidates.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (t[candidates[mid]!]! < t[current]!) low = mid + 1; else high = mid;
    }
    let pick = -1;
    for (let c = low - 1; c >= 0; c--) {
      if (s[candidates[c]!]! < s[current]!) { pick = candidates[c]!; break; }
    }
    if (pick < 0) break; // cannot happen: `current` got its length from such an anchor
    current = pick;
    chain.push(current);
  }
  return chain.reverse();
}

/**
 * Marks the transcript tokens of [t0, t1) that an LCS matches with script tokens [s0, s1). Ties go to
 * later transcript tokens. A window over MAX_CELLS is not aligned: its tokens count as matched, so
 * nothing in it is flagged.
 */
function align(a: readonly string[], b: readonly string[], t0: number, t1: number, s0: number, s1: number, matched: Int32Array) {
  const n = t1 - t0;
  const m = s1 - s0;
  if (n <= 0 || m <= 0) return;
  if (n * m > MAX_CELLS) {
    matched.fill(SOMEWHERE, t0, t1); // too big to align: treat as following the script (conservative)
    return;
  }
  const width = m + 1;
  const dp = new Uint32Array((n + 1) * width);
  const fuzzy = n * m <= FUZZY_CELLS;
  const same = (x: string, y: string) => x === y || (fuzzy && misheard(x, y));
  for (let i = 1; i <= n; i++) {
    const token = a[t0 + i - 1]!;
    for (let j = 1; j <= m; j++) {
      dp[i * width + j] = same(token, b[s0 + j - 1]!)
        ? dp[(i - 1) * width + j - 1]! + 1
        : Math.max(dp[(i - 1) * width + j]!, dp[i * width + j - 1]!);
    }
  }
  const pairs: [number, number][] = []; // matched (transcript, script) positions, last first
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    if (dp[i * width + j] === dp[(i - 1) * width + j - 1]! + 1 && same(a[t0 + i - 1]!, b[s0 + j - 1]!)) { pairs.push([t0 + i - 1, s0 + j - 1]); i--; j--; }
    else if (dp[(i - 1) * width + j]! >= dp[i * width + j - 1]!) i--;
    else j--;
  }
  const tight = Math.abs(n - m) <= TIGHT_SLACK && Math.max(n, m) <= TIGHT_MAX;
  for (let k = 0; k < pairs.length;) {
    let end = k + 1; // a run of consecutive matches on both sides
    while (end < pairs.length && pairs[end]![0] === pairs[end - 1]![0] - 1 && pairs[end]![1] === pairs[end - 1]![1] - 1) end++;
    // pairs run backwards: pairs[k] is the run's last match, pairs[end - 1] its first. A run that ends
    // just before the next anchor, or starts just after the previous one, continues that anchor's match.
    const continues = (pairs[k]![0] === t1 - 1 && pairs[k]![1] === s1 - 1) || (pairs[end - 1]![0] === t0 && pairs[end - 1]![1] === s0);
    if (tight || continues || end - k >= NGRAM) for (let r = k; r < end; r++) matched[pairs[r]![0]] = pairs[r]![1];
    k = end;
  }
}

/** Whether two different tokens are probably the same word misheard: same first letter, both 4+ letters, at most 2 edits apart. */
export function misheard(x: string, y: string): boolean {
  if (x.length < 4 || y.length < 4 || x[0] !== y[0] || Math.abs(x.length - y.length) > 2) return false;
  let previous = Array.from({ length: y.length + 1 }, (_, k) => k);
  for (let i = 1; i <= x.length; i++) {
    const row = [i];
    for (let k = 1; k <= y.length; k++) {
      row[k] = Math.min(previous[k]! + 1, row[k - 1]! + 1, previous[k - 1]! + (x[i - 1] === y[k - 1] ? 0 : 1));
    }
    previous = row;
  }
  return previous[y.length]! <= 2;
}
