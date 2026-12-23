// Pure caption synchronization for punch-and-roll replacement takes: no React, no DOM. Unit tested in
// captionSync.test.ts.
//
// A replacement take re-records a passage of the original audio. Its transcribed words come back on
// the take's own timeline (take-relative seconds); this module places them on the source timeline so
// the captions stay in sync with the edited audio. Each replacement names the interval of the
// original it covers (`original`, source seconds), the portion of the take to use (`trim`,
// take-relative seconds) and the take's words (`takeWords`, take-relative seconds).
//
// Ready replacements swap the original words wholly inside their interval for the take words,
// clipped to the trim and placed at the interval's start. Original words that straddle an interval's
// edge are kept, clipped to outside the interval. Everything after an interval shifts by the
// difference in length (trim length - original length), and replacements compose by accumulating
// those shifts. A ready take that contributes no words deletes its passage. Added pauses (`inserts`,
// in source seconds) shift the words at or after them.
//
// Captions are all-or-nothing. While any replacement is still transcribing (pending), has failed, or
// was transcribed against a different transcript revision (stale), the original words come back
// unchanged and captionsReady is false, so partial or stale captions are never shown; overlapping or
// invalid replacements are refused the same way. Refusals are checked in that order. `originalWords`
// always carries the untouched originals so a replacement can be reverted, and the input is never
// mutated.

/** One recognized word of the source transcript. Times are in source seconds. */
export interface CaptionWord {
  text: string;
  start: number;
  end: number;
  speaker?: string;
}

/** A word of a replacement take, on the take's own timeline (seconds from the take's start). */
export interface TakeWord {
  text: string;
  start: number;
  end: number;
}

/** One punch-and-roll replacement: a re-recorded passage and how it maps onto the original. */
export interface Replacement {
  id: string;
  /** The interval of the original audio this replacement covers, in source seconds. */
  original: { start: number; end: number };
  /** The portion of the take to use, in take-relative seconds. */
  trim: { start: number; end: number };
  /** The take's transcribed words, in take-relative seconds. */
  takeWords: TakeWord[];
  /** ready: transcribed and usable; pending: still transcribing; failed: transcription failed. */
  status: "ready" | "pending" | "failed";
  /** The transcript revision the take was transcribed against. */
  revision?: number;
}

/** Options for `syncReplacementCaptions`. */
export interface SyncOptions {
  /** The transcript's current revision; a replacement transcribed against another one is stale. */
  currentRevision?: number;
  /** Silences added at points of the original audio (source seconds); they shift the words at or after them. */
  inserts?: { at: number; duration: number }[];
}

/** A word of the synchronized captions. */
export interface SyncedWord extends CaptionWord {
  /** original: from the source transcript; replacement: from a replacement take. */
  source: "original" | "replacement";
  /** Set on replacement words: the take they came from. */
  replacementId?: string;
}

/** Why the captions cannot be shown. */
export interface SyncProblem {
  kind: "pending" | "failed" | "stale" | "overlap" | "invalid-interval";
  message: string;
  replacementId?: string;
}

/** What `syncReplacementCaptions` returns. */
export interface SyncResult {
  status: "ready" | "pending" | "failed" | "stale";
  /** True only when the words are final and safe to show as captions. */
  captionsReady: boolean;
  /** The captions to show: the synchronized words, or the unchanged originals when refused. */
  words: SyncedWord[];
  /** The untouched original words, kept for reverting replacements. */
  originalWords: CaptionWord[];
  problems: SyncProblem[];
}

/** Slack for times that went through rounding (transcripts keep milliseconds). */
const EPSILON = 0.0005;

/**
 * The captions after applying punch-and-roll replacements to a transcript's words.
 *
 * Ready replacements replace the original words wholly inside their `original` interval with the
 * take's words, clipped to `trim` and placed at the interval's start; words straddling an edge are
 * kept, clipped to outside the interval; later words shift by the cumulative (trim length - original
 * length) delta, and `inserts` shift the words at or after them. Anything else - a pending, failed
 * or stale replacement, or overlapping or invalid replacements - refuses: the unchanged originals
 * come back with captionsReady false, so partial or stale captions are never shown.
 */
export function syncReplacementCaptions(
  words: readonly CaptionWord[],
  replacements: readonly Replacement[],
  options: SyncOptions = {},
): SyncResult {
  const { currentRevision, inserts = [] } = options;

  // Copies, so the input is never mutated and the originals stay untouched for revert.
  const originalWords: CaptionWord[] = words.map((word) => ({ ...word }));
  const originals: SyncedWord[] = words.map((word) => ({ ...word, source: "original" as const }));

  // Structural problems, collected up front: intervals must be valid and replacements must not overlap.
  const structural: SyncProblem[] = [];
  for (const r of replacements) {
    if (r.original.start < 0 || !(r.original.end > r.original.start)) {
      structural.push({
        kind: "invalid-interval",
        message: `Replacement ${r.id} covers an invalid interval (${r.original.start}-${r.original.end}).`,
        replacementId: r.id,
      });
    }
    if (r.trim.end < r.trim.start) {
      structural.push({
        kind: "invalid-interval",
        message: `Replacement ${r.id} has an invalid trim (${r.trim.start}-${r.trim.end}).`,
        replacementId: r.id,
      });
    }
  }
  const ordered = replacements
    .filter((r) => r.original.start >= 0 && r.original.end > r.original.start)
    .sort((a, b) => a.original.start - b.original.start || a.original.end - b.original.end);
  for (let i = 0; i + 1 < ordered.length; i++) {
    const a = ordered[i]!;
    const b = ordered[i + 1]!;
    if (b.original.start < a.original.end - EPSILON) {
      structural.push({
        kind: "overlap",
        message: `Replacements ${a.id} and ${b.id} overlap; replace one passage at a time.`,
        replacementId: b.id,
      });
    }
  }

  // Refusals, checked in the order above: never partial or stale captions. In every refusal the
  // words are the unchanged originals and captionsReady is false.
  const refuse = (status: SyncResult["status"], causing: SyncProblem[]): SyncResult => ({
    status,
    captionsReady: false,
    words: originals,
    originalWords,
    problems: [...causing, ...structural],
  });

  const pending = replacements.find((r) => r.status === "pending");
  if (pending) {
    return refuse("pending", [{
      kind: "pending",
      message: `Replacement ${pending.id} is still transcribing; the captions update when it finishes.`,
      replacementId: pending.id,
    }]);
  }
  const failed = replacements.find((r) => r.status === "failed");
  if (failed) {
    return refuse("failed", [{
      kind: "failed",
      message: `Transcription of replacement ${failed.id} failed; retry it to update the captions.`,
      replacementId: failed.id,
    }]);
  }
  if (currentRevision !== undefined) {
    const stale = replacements.find((r) => r.revision !== undefined && r.revision !== currentRevision);
    if (stale) {
      return refuse("stale", [{
        kind: "stale",
        message: `Replacement ${stale.id} was transcribed against an older transcript; record it again.`,
        replacementId: stale.id,
      }]);
    }
  }
  if (structural.length) return refuse("failed", []);

  // Every replacement is ready and valid: build the synchronized words.
  //
  // A replacement covering [S, E] places its take words, clipped to the trim [TS, TE], at S, and
  // shifts everything after E by its delta: trim length - original length. A take that contributes
  // no words deletes the passage instead (delta: -original length). Deltas accumulate, so a word
  // after several intervals shifts by the sum of theirs.
  const deltaOf = new Map<string, number>();
  for (const r of ordered) {
    const contributes = r.takeWords.some(
      (tw) => Math.min(tw.end, r.trim.end) - Math.max(tw.start, r.trim.start) > EPSILON,
    );
    const trimLength = contributes ? r.trim.end - r.trim.start : 0;
    deltaOf.set(r.id, trimLength - (r.original.end - r.original.start));
  }

  /** The cumulative delta of the replacements ending at or before source time `t`. */
  const deltaBefore = (t: number): number => {
    let delta = 0;
    for (const r of ordered) {
      if (r.original.end > t + EPSILON) break;
      delta += deltaOf.get(r.id)!;
    }
    return delta;
  };

  /**
   * Source time -> caption time, before inserts. A time inside a replaced interval maps to where
   * that interval's take content starts, the way a point inside a cut maps to where the cut was.
   */
  const mapSourceTime = (t: number): number => {
    let delta = 0;
    for (const r of ordered) {
      if (t >= r.original.end - EPSILON) {
        delta += deltaOf.get(r.id)!;
      } else if (t > r.original.start + EPSILON) {
        return r.original.start + delta;
      } else {
        break;
      }
    }
    return t + delta;
  };

  const synced: SyncedWord[] = [];

  // The take words of each replacement, clipped to its trim and placed at the interval's start.
  for (const r of ordered) {
    const base = r.original.start + deltaBefore(r.original.start);
    for (const tw of r.takeWords) {
      const start = Math.max(tw.start, r.trim.start);
      const end = Math.min(tw.end, r.trim.end);
      if (end - start <= EPSILON) continue;
      synced.push({
        ...tw,
        start: base + (start - r.trim.start),
        end: base + (end - r.trim.start),
        source: "replacement",
        replacementId: r.id,
      });
    }
  }

  // The original words, kept outside every replaced interval (clipped where they straddle an edge)
  // and shifted by the cumulative delta of the intervals ending before them.
  for (const word of words) {
    let segments: [number, number][] = [[word.start, word.end]];
    for (const r of ordered) {
      if (r.original.end <= word.start + EPSILON || r.original.start >= word.end - EPSILON) continue;
      const kept: [number, number][] = [];
      for (const [a, b] of segments) {
        if (r.original.end <= a + EPSILON || r.original.start >= b - EPSILON) {
          kept.push([a, b]);
          continue;
        }
        if (r.original.start > a + EPSILON) kept.push([a, Math.min(r.original.start, b)]);
        if (r.original.end < b - EPSILON) kept.push([Math.max(r.original.end, a), b]);
      }
      segments = kept;
      if (!segments.length) break;
    }
    for (const [a, b] of segments) {
      if (b - a <= EPSILON) continue;
      const delta = deltaBefore(a);
      synced.push({ ...word, start: a + delta, end: b + delta, source: "original" });
    }
  }

  synced.sort((a, b) => a.start - b.start || a.end - b.end);

  // Added pauses shift the words at or after them; `at` is a source time, mapped through the
  // replacements the way a word's time is.
  if (inserts.length) {
    const pauses = inserts.map((insert) => ({ at: mapSourceTime(insert.at), duration: insert.duration }));
    for (const word of synced) {
      let shift = 0;
      for (const pause of pauses) {
        if (pause.at <= word.start + EPSILON) shift += pause.duration;
      }
      if (shift !== 0) {
        word.start += shift;
        word.end += shift;
      }
    }
  }

  return { status: "ready", captionsReady: true, words: synced, originalWords, problems: [] };
}
