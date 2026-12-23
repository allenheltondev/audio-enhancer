// Inspects the rendered audio at edit joins for audible discontinuities: a hard splice (an unfaded
// cut) or a level step, seen as one sample-to-sample jump right at the join. Pure: no React, no DOM,
// no decoding. Unit tested in discontinuities.test.ts.
//
// Only the samples next to a declared join are examined. Everything else, including a transient
// well away from every join, is never looked at, so it never flags. Joins at the start or end of the
// track have no sample on one side, so they are not splices and never flag.

/** One edit join in the rendered audio, with the source times on either side of the boundary. */
export interface EditJoin {
  id: string;
  /** Where the join is in the rendered audio, in seconds. */
  atSeconds: number;
  /** Source time (in the original audio) of the kept audio just before the join. */
  sourceBeforeSeconds: number;
  /** Source time (in the original audio) of the kept audio just after the join. */
  sourceAfterSeconds: number;
}

export interface Finding {
  category: "discontinuity";
  joinId: string;
  /** Zero-based channel index. */
  channel: number;
  /** Rendered time range that contains the join, at most 0.05 s wide. */
  interval: { startSeconds: number; endSeconds: number };
  /** The source times either side of the join. */
  sourceInterval: { startSeconds: number; endSeconds: number };
  /** The largest sample-to-sample step near the join, and the two samples it is between. */
  evidence: { jump: number; before: number; after: number };
}

export interface DiscontinuityReport {
  /** "unavailable" when there is nothing to inspect; never a clean "ok" in that case. */
  status: "ok" | "unavailable";
  /** Why the result is unavailable, in words a person can read. */
  reason?: string;
  findings: Finding[];
}

/**
 * A sample-to-sample jump larger than this flags a hard splice or level step. Audio is float in
 * -1..1, so this is a quarter of full scale in one sample. A continuous tone moves far less between
 * neighboring samples: a full-scale 1 kHz sine moves about 0.13 at 48 kHz, and a smooth fade moves
 * a fraction of that per sample. Very loud content near the Nyquist frequency can exceed it, which
 * is a known limit of a sample-only check.
 */
export const JUMP_THRESHOLD = 0.25;

/**
 * How far either side of a join is examined, in seconds. Wide enough to catch a splice that lands a
 * sample or two off the declared join time, narrow enough that a transient nearby but not at the
 * join is not read as one. Keeps each finding's interval well under 0.05 s.
 */
export const NEIGHBORHOOD_SECONDS = 0.002;

/** Below this rate a single-sample neighborhood would be wider than 0.05 s, so nothing is inspected. */
const MIN_SAMPLE_RATE = 40;

/**
 * Checks the audio at each declared join for a hard splice. Each join is checked per channel and
 * flags at most once per channel: the largest jump in the neighborhood, if it is over JUMP_THRESHOLD.
 * `joins` empty, null or undefined means no join data, so the result is unavailable.
 */
export function detectDiscontinuities(
  channels: readonly Float32Array[],
  sampleRate: number,
  joins: readonly EditJoin[] | null | undefined,
): DiscontinuityReport {
  if (!joins || joins.length === 0) {
    return {
      status: "unavailable",
      reason: "No join data: the edits did not record where the rendered audio joins, so no join boundaries were inspected.",
      findings: [],
    };
  }
  if (channels.length === 0 || !Number.isFinite(sampleRate) || sampleRate < MIN_SAMPLE_RATE) {
    return {
      status: "unavailable",
      reason: "No audio to inspect: the rendered audio has no channels or no usable sample rate, so the join data cannot be checked.",
      findings: [],
    };
  }

  const radius = Math.max(1, Math.round(NEIGHBORHOOD_SECONDS * sampleRate));
  const findings: Finding[] = [];

  for (const join of joins) {
    if (!Number.isFinite(join.atSeconds)) continue;
    // The index of the first sample after the join.
    const at = Math.round(join.atSeconds * sampleRate);

    channels.forEach((samples, channel) => {
      // No sample on one side of the join: a track edge, not a splice.
      if (at <= 0 || at >= samples.length) return;

      // Pairs (i - 1, i) with i in the neighborhood of the join.
      const first = Math.max(1, at - radius);
      const last = Math.min(samples.length - 1, at + radius);
      let jump = 0;
      let peak = -1;
      for (let i = first; i <= last; i++) {
        const step = Math.abs(samples[i]! - samples[i - 1]!);
        if (step > jump) {
          jump = step;
          peak = i;
        }
      }
      if (peak < 0 || jump <= JUMP_THRESHOLD) return;

      findings.push({
        category: "discontinuity",
        joinId: join.id,
        channel,
        // The neighborhood in seconds. It always contains the join: atSeconds rounds to `at` within half a sample.
        interval: {
          startSeconds: Math.max(0, (at - radius) / sampleRate),
          endSeconds: Math.min(samples.length / sampleRate, (at + radius) / sampleRate),
        },
        sourceInterval: {
          startSeconds: join.sourceBeforeSeconds,
          endSeconds: join.sourceAfterSeconds,
        },
        evidence: {
          jump,
          before: samples[peak - 1]!,
          after: samples[peak]!,
        },
      });
    });
  }

  return { status: "ok", findings };
}
