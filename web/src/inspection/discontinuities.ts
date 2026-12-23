// Inspecting rendered edit joins for audible discontinuities: hard splices and level steps.
//
// The export (api/src/render.ts) joins kept parts with a short equal-power crossfade, so a join
// rendered properly has no sample-to-sample jump at the boundary. This module checks the opposite:
// it looks at the samples immediately around each declared join and flags a hard splice or a
// level step, where the signal jumps by more than JUMP_THRESHOLD from one sample to the next.
//
// Only samples adjacent to a declared join are examined, so a natural transient elsewhere in the
// recording never flags. Joins at the track edges (0 or the end) have no samples on one side and
// do not flag. Without join data there is nothing to inspect: the result is "unavailable" with a
// reason, never a clean "ok".
//
// Pure and synchronous; unit tested in discontinuities.test.ts.

/** A declared join between two kept parts of the rendered audio. */
export interface EditJoin {
  id: string;
  /** Where the join falls in the rendered audio, in seconds. */
  atSeconds: number;
  /** Source time at the end of the part before the boundary. */
  sourceBeforeSeconds: number;
  /** Source time at the start of the part after the boundary. */
  sourceAfterSeconds: number;
}

/** A discontinuity found at a join, in one channel. */
export interface Finding {
  category: "discontinuity";
  /** The join this was found at. */
  joinId: string;
  /** Zero-based channel index. */
  channel: number;
  /** Where in the rendered audio the jump was seen: contains the join and is at most 0.05 s wide. */
  interval: { startSeconds: number; endSeconds: number };
  /** The same boundary in the source audio: from the end of the part before to the start of the part after. */
  sourceInterval: { startSeconds: number; endSeconds: number };
  /** The samples either side of the jump and its size. */
  evidence: { jump: number; before: number; after: number };
}

/** The result of inspecting the joins: the findings, or why no inspection was possible. */
export interface InspectionResult {
  status: "ok" | "unavailable";
  /** Why the inspection could not run (status "unavailable"). */
  reason?: string;
  findings: Finding[];
}

/**
 * A sample-to-sample jump larger than this at a join is a hard splice or a level step: an instant
 * level change of about -12 dBFS, which clicks. Below it, sample-to-sample motion is ordinary
 * signal (a low note, a crossfade), not a splice.
 */
export const JUMP_THRESHOLD = 0.25;

/**
 * How far either side of a join's rendered time the samples are examined (seconds). Wide enough
 * to absorb times rounded to the millisecond in edit metadata, narrow enough that a transient a
 * few milliseconds away from a join is not examined. The reported interval is this window, so it
 * is at most 0.01 s wide, inside the 0.05 s the findings allow.
 */
const JOIN_HALF_WINDOW = 0.005;
/** Fewest samples examined either side of a join, for very low sample rates. */
const MIN_HALF_WINDOW_SAMPLES = 2;

/**
 * Finds hard splices and level steps at the declared joins of a rendered recording.
 *
 * Each join is examined in each channel: the samples within JOIN_HALF_WINDOW of the join's
 * rendered time, and the largest sample-to-sample jump among them. A jump above JUMP_THRESHOLD is
 * one finding for that channel; smooth fades and continuous signals never reach the threshold, and
 * samples away from every join are never examined.
 *
 * Joins missing, null or empty mean there is no join data to inspect: the result is "unavailable"
 * with a reason, never a clean "ok". Joins at the track edges (0 or the end) have no samples on
 * one side and do not flag.
 */
export function detectDiscontinuities(
  channels: readonly Float32Array[],
  sampleRate: number,
  joins: readonly EditJoin[] | null | undefined,
): InspectionResult {
  if (!joins || joins.length === 0) {
    return {
      status: "unavailable",
      reason: "No join data: no edit joins were declared, so there are no rendered join boundaries to inspect.",
      findings: [],
    };
  }
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    return {
      status: "unavailable",
      reason: `Invalid sample rate (${sampleRate}), so join times cannot be located in the samples.`,
      findings: [],
    };
  }
  if (!channels.some((channel) => channel.length > 0)) {
    return {
      status: "unavailable",
      reason: "No audio samples: the channels are empty, so the declared joins cannot be inspected.",
      findings: [],
    };
  }

  const findings: Finding[] = [];
  const halfWindow = Math.max(MIN_HALF_WINDOW_SAMPLES, Math.round(JOIN_HALF_WINDOW * sampleRate));
  for (const join of joins) {
    if (!Number.isFinite(join.atSeconds)) continue; // a join with no time cannot be located
    const boundary = Math.round(join.atSeconds * sampleRate); // samples below are before the join, the rest after
    channels.forEach((samples, channel) => {
      const length = samples.length;
      // A join at the track edges (or past either end of this channel) has no samples on one side.
      if (boundary < 1 || boundary > length - 1) return;
      const lo = Math.max(0, boundary - halfWindow);
      const hi = Math.min(length - 1, boundary + halfWindow);
      let jump = 0;
      let before = 0;
      let after = 0;
      for (let i = lo; i < hi; i++) {
        const a = samples[i]!;
        const b = samples[i + 1]!;
        const d = Math.abs(b - a);
        if (d > jump) {
          jump = d;
          before = a;
          after = b;
        }
      }
      if (jump > JUMP_THRESHOLD) {
        const duration = length / sampleRate;
        findings.push({
          category: "discontinuity",
          joinId: join.id,
          channel,
          interval: {
            startSeconds: Math.max(0, join.atSeconds - JOIN_HALF_WINDOW),
            endSeconds: Math.min(duration, join.atSeconds + JOIN_HALF_WINDOW),
          },
          sourceInterval: { startSeconds: join.sourceBeforeSeconds, endSeconds: join.sourceAfterSeconds },
          evidence: { jump, before, after },
        });
      }
    });
  }
  return { status: "ok", findings };
}
