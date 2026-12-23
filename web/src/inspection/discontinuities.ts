// Inspection of rendered audio: finding audible discontinuities at edit joins.
//
// The renderer (api/src/render.ts) crossfades each join between kept parts, so a correctly rendered
// edit has no click. This module checks the rendered samples immediately either side of each
// declared join for a hard splice: a sample-to-sample step large enough to be heard. It reads only
// those adjacent samples, so a natural transient elsewhere in the recording never flags. Pure and
// synchronous, like the transcript edit logic. Unit tested in discontinuities.test.ts.

/** A join between two parts of the rendered audio, from the edit metadata. */
export interface EditJoin {
  /** Stable identifier of the join. */
  id: string;
  /** Where the join sits in the rendered audio, in seconds. */
  atSeconds: number;
  /** Source time of the last sample before the join. */
  sourceBeforeSeconds: number;
  /** Source time of the first sample after the join. */
  sourceAfterSeconds: number;
}

/** A discontinuity found at a join, on one channel. */
export interface Finding {
  category: "discontinuity";
  /** The join this was found at. */
  joinId: string;
  /** Zero-based channel index. */
  channel: number;
  /** Where the join sits in the rendered audio; contains the join's time and is at most 0.05 s wide. */
  interval: { startSeconds: number; endSeconds: number };
  /** The same boundary in the source audio. */
  sourceInterval: { startSeconds: number; endSeconds: number };
  /** The samples either side of the join and their step. */
  evidence: { jump: number; before: number; after: number };
}

/** The result of inspecting the joins: `unavailable` with a `reason` when there is no join data. */
export interface Inspection {
  status: "ok" | "unavailable";
  /** Why the inspection is unavailable (no join data). Present only then. */
  reason?: string;
  findings: Finding[];
}

/**
 * A sample-to-sample step this large is a hard splice, not the renderer's crossfade: about -12 dBFS
 * in one sample (1/44100 s), which a listener hears as a click. The renderer's equal-power fade
 * spreads the same level change over 10 ms (441 samples at 44.1 kHz), a step of about 0.003 at most,
 * so a threshold of 0.25 separates the two with a wide margin.
 */
const JUMP_THRESHOLD = 0.25;

/**
 * Half the width of the reported interval. The full width (0.02 s) stays under the 0.05 s limit and
 * the interval always contains the join's own time.
 */
const INTERVAL_HALF_SECONDS = 0.01;

/**
 * Examines the samples immediately either side of each declared join and reports a hard splice once
 * per affected channel. Only those adjacent samples are read, so a transient away from a join never
 * flags, and smooth fades and continuous signals do not. A join at a track edge (the first or last
 * sample) has no samples on one side and does not flag. With no join data (null, undefined or an
 * empty list) the inspection is unavailable rather than clean.
 */
export function detectDiscontinuities(
  channels: readonly Float32Array[],
  sampleRate: number,
  joins: readonly EditJoin[] | null | undefined,
): Inspection {
  if (!joins || joins.length === 0) {
    return {
      status: "unavailable",
      reason: "No join data: the edit metadata has no joins to inspect.",
      findings: [],
    };
  }
  const findings: Finding[] = [];
  const length = channels[0]?.length ?? 0;
  const duration = length / sampleRate;
  for (const join of joins) {
    const at = Math.round(join.atSeconds * sampleRate);
    // A join at a track edge has no samples on one side: nothing to compare.
    if (at < 1 || at >= length) continue;
    const startSeconds = Math.max(0, join.atSeconds - INTERVAL_HALF_SECONDS);
    const endSeconds = Math.min(duration, join.atSeconds + INTERVAL_HALF_SECONDS);
    channels.forEach((channel, index) => {
      if (at >= channel.length) return;
      const before = channel[at - 1]!;
      const after = channel[at]!;
      const jump = Math.abs(after - before);
      if (jump > JUMP_THRESHOLD) {
        findings.push({
          category: "discontinuity",
          joinId: join.id,
          channel: index,
          interval: { startSeconds, endSeconds },
          sourceInterval: { startSeconds: join.sourceBeforeSeconds, endSeconds: join.sourceAfterSeconds },
          evidence: { jump, before, after },
        });
      }
    });
  }
  return { status: "ok", findings };
}
