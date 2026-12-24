// Finds audible discontinuities at edit joins in rendered audio. Pure and synchronous: no React, no
// DOM, no audio decoding. Unit tested in discontinuities.test.ts.
//
// The edit metadata says where each join landed in the rendered track (atSeconds) and which source
// times lie either side of it (sourceBeforeSeconds, sourceAfterSeconds), so a finding can be mapped
// back to the source boundary it came from. Only the samples at a declared join are examined: audio
// away from every join is never looked at, so a sharp transient there never flags.
//
// Threshold: a join flags a channel when the largest sample-to-sample step within JOIN_WINDOW_SECONDS
// of it is above JUMP_THRESHOLD (full scale is ±1). A hard splice or level step is a step of that
// size in one sample. The render's crossfade (FADE_SECONDS in api/src/render.ts, 10 ms) ramps the
// audio over hundreds of samples, so its steps stay well under the threshold for content below about
// 1.9 kHz at full scale. Limitation: a continuous full-scale signal above that frequency can step by
// more than the threshold at a join and flag; the threshold is not adapted to the signal.
//
// Joins at a track edge (within JOIN_WINDOW_SECONDS of 0 or of the end) never flag: nothing is
// spliced there.

/** A sample-to-sample step above this, at a join, is a hard splice or level step (see the header). */
export const JUMP_THRESHOLD = 0.25;

/**
 * How far from a join's stated time a sample step still counts as at that join. Join times are kept
 * to milliseconds, so this covers the rounding and the sample the splice actually lands on.
 */
export const JOIN_WINDOW_SECONDS = 0.002;

/** Half the width of the rendered interval reported around a join. */
const INTERVAL_HALF_SECONDS = 0.01;

export interface EditJoin {
  id: string;
  /** Where the join is in the rendered track, in seconds. */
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
  /** Rendered time range around the join. Contains the join; at most 0.05 s wide. */
  interval: { startSeconds: number; endSeconds: number };
  /** The source times either side of the join, as declared. */
  sourceInterval: { startSeconds: number; endSeconds: number };
  /** The largest step found at this join on this channel: |after - before|, and the two samples. */
  evidence: { jump: number; before: number; after: number };
}

export interface DiscontinuityReport {
  status: "ok" | "unavailable";
  /** Why nothing was inspected, when status is "unavailable". */
  reason?: string;
  findings: Finding[];
}

/**
 * Checks each declared join of a rendered track for a hard splice. Returns "unavailable" (with a
 * reason, and no findings) when there are no joins or no audio, so an absent check is never reported
 * as a clean pass.
 */
export function detectDiscontinuities(
  channels: readonly Float32Array[],
  sampleRate: number,
  joins: readonly EditJoin[] | null | undefined,
): DiscontinuityReport {
  if (!joins || joins.length === 0) {
    return {
      status: "unavailable",
      reason: "No join data: no edit joins were given, so no edit boundaries were inspected. Render with edit metadata to check joins.",
      findings: [],
    };
  }
  const frames = Math.max(0, ...channels.map((samples) => samples.length));
  if (channels.length === 0 || frames === 0 || !(sampleRate > 0) || !Number.isFinite(sampleRate)) {
    return { status: "unavailable", reason: "No audio samples or sample rate to inspect the join data against.", findings: [] };
  }

  const duration = frames / sampleRate;
  const findings: Finding[] = [];
  for (const join of joins) {
    const at = join.atSeconds;
    if (!Number.isFinite(at) || at < JOIN_WINDOW_SECONDS || at > duration - JOIN_WINDOW_SECONDS) continue; // track edges

    // Sample pairs (k - 1, k) whose boundary falls within the window of the join.
    const first = Math.max(1, Math.round((at - JOIN_WINDOW_SECONDS) * sampleRate));
    const last = Math.round((at + JOIN_WINDOW_SECONDS) * sampleRate);
    const interval = {
      startSeconds: Math.max(0, at - INTERVAL_HALF_SECONDS),
      endSeconds: Math.min(duration, at + INTERVAL_HALF_SECONDS),
    };
    const sourceInterval = { startSeconds: join.sourceBeforeSeconds, endSeconds: join.sourceAfterSeconds };

    channels.forEach((samples, channel) => {
      let worst: Finding["evidence"] | undefined;
      for (let k = first; k <= Math.min(last, samples.length - 1); k++) {
        const before = samples[k - 1]!;
        const after = samples[k]!;
        const jump = Math.abs(after - before);
        if (!(jump > JUMP_THRESHOLD)) continue; // also skips NaN
        if (!worst || jump > worst.jump) worst = { jump, before, after };
      }
      // One finding per join per channel, however many steps in the window pass the threshold.
      if (worst) findings.push({ category: "discontinuity", joinId: join.id, channel, interval, sourceInterval, evidence: worst });
    });
  }
  return { status: "ok", findings };
}
