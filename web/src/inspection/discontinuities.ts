// Audio inspection: finds audible discontinuities at the joins of an edited recording.
// A join is where the rendered audio moves from one kept piece of source to another (a cut or an
// insert). A hard splice or level step shows as a sample-to-sample jump right at the join; a crossfade
// or fade moves a little each sample and does not. Only the samples within JOIN_RADIUS_SECONDS of a
// declared join are examined, so natural transients elsewhere never flag. Pure and synchronous; unit
// tested in discontinuities.test.ts.

/** One join in the rendered audio, with the source times either side of the boundary. */
export interface EditJoin {
  id: string;
  /** Where the join is in the rendered audio, in seconds. */
  atSeconds: number;
  /** Source time of the audio just before the join. */
  sourceBeforeSeconds: number;
  /** Source time of the audio just after the join. */
  sourceAfterSeconds: number;
}

export interface Finding {
  category: "discontinuity";
  joinId: string;
  /** Zero-based channel index. */
  channel: number;
  /** Rendered time around the join. Contains the join and is at most 0.05 s wide. */
  interval: { startSeconds: number; endSeconds: number };
  /** The source either side of the join, from the join's metadata. */
  sourceInterval: { startSeconds: number; endSeconds: number };
  /** The largest sample-to-sample jump near the join, and the two samples it spans (samples are in [-1, 1]). */
  evidence: { jump: number; before: number; after: number };
}

export interface DiscontinuityResult {
  status: "ok" | "unavailable";
  /** Why the check could not run. Only set when status is "unavailable". */
  reason?: string;
  findings: Finding[];
}

/**
 * A sample-to-sample jump above this flags a hard splice or level step. Samples are in [-1, 1], so this is a
 * quarter of full scale in one sample. A smooth fade or crossfade changes the signal no faster than the signal
 * itself does, so it stays under this. At 44.1 kHz a full-scale sine only exceeds it above about 1.75 kHz, so loud
 * high-frequency material can still trip it. That is a limit of this check, not a measure of audibility.
 */
export const JUMP_THRESHOLD = 0.25;

/** How far either side of a join is examined, in seconds. The reported interval is twice this wide. */
export const JOIN_RADIUS_SECONDS = 0.01;

/**
 * Looks for hard splices at the declared joins, one finding per join and channel that has a jump above
 * JUMP_THRESHOLD within JOIN_RADIUS_SECONDS of the join. Joins at the start or end of the track have audio on only
 * one side, so they never flag. Joins without a usable time are skipped. Missing or empty join data is reported as
 * "unavailable", never as a clean result, because a silent pass would hide that nothing was checked.
 */
export function detectDiscontinuities(
  channels: readonly Float32Array[],
  sampleRate: number,
  joins: readonly EditJoin[] | null | undefined,
): DiscontinuityResult {
  if (!joins || joins.length === 0) {
    return unavailable("No edit join data was given, so the joins were not checked for discontinuities.");
  }
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    return unavailable("The sample rate is unknown, so the joins were not checked for discontinuities.");
  }
  if (channels.length === 0) {
    return unavailable("There is no audio to check at the joins.");
  }

  const findings: Finding[] = [];
  for (const join of joins) {
    if (!Number.isFinite(join.atSeconds)) continue;
    channels.forEach((samples, channel) => {
      const finding = checkJoin(samples, sampleRate, join, channel);
      if (finding) findings.push(finding);
    });
  }
  return { status: "ok", findings };
}

function unavailable(reason: string): DiscontinuityResult {
  return { status: "unavailable", reason, findings: [] };
}

function checkJoin(samples: Float32Array, sampleRate: number, join: EditJoin, channel: number): Finding | undefined {
  const count = samples.length;
  // The first sample after the join; the join falls between it and the one before.
  const at = Math.round(join.atSeconds * sampleRate);
  // A join at the start or end of the track has audio on one side only, so there is no splice to hear.
  if (at <= 0 || at >= count) return undefined;

  // Examine the sample pairs (k - 1, k) for k in [from, to]. Both ends are inside the track, so the range is never empty.
  const radius = Math.max(1, Math.round(JOIN_RADIUS_SECONDS * sampleRate));
  const from = Math.max(1, at - radius);
  const to = Math.min(count - 1, at + radius);

  let jump = -1;
  let jumpAt = from;
  for (let k = from; k <= to; k++) {
    const step = Math.abs(samples[k]! - samples[k - 1]!);
    if (step > jump) {
      jump = step;
      jumpAt = k;
    }
  }
  // NaN compares false here, so a corrupt sample never flags.
  if (!(jump > JUMP_THRESHOLD)) return undefined;

  const duration = count / sampleRate;
  return {
    category: "discontinuity",
    joinId: join.id,
    channel,
    interval: {
      startSeconds: Math.max(0, join.atSeconds - JOIN_RADIUS_SECONDS),
      endSeconds: Math.min(duration, join.atSeconds + JOIN_RADIUS_SECONDS),
    },
    sourceInterval: { startSeconds: join.sourceBeforeSeconds, endSeconds: join.sourceAfterSeconds },
    evidence: { jump, before: samples[jumpAt - 1]!, after: samples[jumpAt]! },
  };
}
