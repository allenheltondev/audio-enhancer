// Audio inspection: finding audible discontinuities at edit joins.
//
// The renderer (api/src/render.ts) crossfades each join between kept parts, so a correctly rendered
// edit has no click there. This module inspects the rendered audio at the declared joins and flags
// joins where the samples on either side do not meet: a hard splice or a level step. It looks only
// at the samples immediately adjacent to each declared join, so a natural transient elsewhere in the
// recording never flags.
//
// Pure and synchronous; unit tested in discontinuities.test.ts.

/** A join between two parts of the rendered audio. */
export interface EditJoin {
  id: string;
  /** Where the join falls in the rendered audio, in seconds. */
  atSeconds: number;
  /** The source time just before the boundary. */
  sourceBeforeSeconds: number;
  /** The source time just after the boundary. */
  sourceAfterSeconds: number;
}

/** A discontinuity found at a join, on one channel. */
export interface Finding {
  category: "discontinuity";
  joinId: string;
  /** Zero-based channel index. */
  channel: number;
  /** Where the discontinuity is in the rendered audio: contains the join, at most 0.05 s wide. */
  interval: { startSeconds: number; endSeconds: number };
  /** The same boundary in the source audio. */
  sourceInterval: { startSeconds: number; endSeconds: number };
  /** The samples either side of the join and their difference. */
  evidence: { jump: number; before: number; after: number };
}

export interface InspectionResult {
  status: "ok" | "unavailable";
  /** Why the inspection could not run, when status is "unavailable". */
  reason?: string;
  findings: Finding[];
}

/**
 * A sample-to-sample jump this large at a join is a hard splice or level step, not a fade. Full
 * scale is 1.0, so 0.25 is a step of about -12 dBFS in one sample: clearly audible as a click.
 * Normal program material, and the renderer's 10 ms equal-power crossfades, stay far below it.
 */
export const JUMP_THRESHOLD = 0.25;

/** Half the width of the reported interval around the join (seconds). The full width is 0.02 s. */
const HALF_WINDOW = 0.01;

/**
 * Inspects the rendered audio at each declared join and flags joins where a channel's samples
 * jump by more than JUMP_THRESHOLD from one sample to the next. Joins at the very start or end of
 * the audio have no samples on one side and are skipped. With no join data (null, undefined or an
 * empty list) the result is "unavailable": there is nothing to inspect against, and that is
 * reported rather than passed off as a clean bill of health.
 */
export function detectDiscontinuities(
  channels: readonly Float32Array[],
  sampleRate: number,
  joins: readonly EditJoin[] | null | undefined,
): InspectionResult {
  if (!joins || joins.length === 0) {
    return {
      status: "unavailable",
      reason: "No join data available: the edit joins are not known for this audio.",
      findings: [],
    };
  }

  const length = channels[0]?.length ?? 0;
  const findings: Finding[] = [];
  for (const join of joins) {
    const frame = Math.round(join.atSeconds * sampleRate);
    // A join at a track edge has no pair of adjacent samples to compare.
    if (frame <= 0 || frame >= length) continue;
    for (let c = 0; c < channels.length; c++) {
      const channel = channels[c]!;
      const before = channel[frame - 1]!;
      const after = channel[frame]!;
      const jump = Math.abs(after - before);
      if (jump > JUMP_THRESHOLD) {
        findings.push({
          category: "discontinuity",
          joinId: join.id,
          channel: c,
          interval: {
            startSeconds: Math.max(0, join.atSeconds - HALF_WINDOW),
            endSeconds: join.atSeconds + HALF_WINDOW,
          },
          sourceInterval: {
            startSeconds: join.sourceBeforeSeconds,
            endSeconds: join.sourceAfterSeconds,
          },
          evidence: { jump, before, after },
        });
      }
    }
  }
  return { status: "ok", findings };
}
