export interface EditJoin {
  id: string;
  /** Rendered time of the join. */
  atSeconds: number;
  /** Source time just before the boundary. */
  sourceBeforeSeconds: number;
  /** Source time just after the boundary. */
  sourceAfterSeconds: number;
}

export interface Finding {
  category: "discontinuity";
  joinId: string;
  /** Zero-based channel index. */
  channel: number;
  /** Rendered interval containing the join. */
  interval: { startSeconds: number; endSeconds: number };
  /** Source boundary the join maps back to. */
  sourceInterval: { startSeconds: number; endSeconds: number };
  evidence: { jump: number; before: number; after: number };
}

export interface DiscontinuityResult {
  status: "ok" | "unavailable";
  reason?: string;
  findings: Finding[];
}

/**
 * A sample-to-sample jump above this (full scale is 1.0) at a join is audible
 * as a click. Smooth fades and ordinary program material step far less per sample.
 */
export const JUMP_THRESHOLD = 0.25;
/** Samples either side of the join whose adjacent pairs are examined. */
const SEARCH_SAMPLES = 1;
/** Half-width of the reported rendered interval; total width stays under 0.05s. */
const HALF_WIDTH_SECONDS = 0.005;

export function detectDiscontinuities(
  channels: readonly Float32Array[],
  sampleRate: number,
  joins: readonly EditJoin[] | null | undefined
): DiscontinuityResult {
  if (!joins || joins.length === 0) {
    return {
      status: "unavailable",
      reason: "No edit join data was provided, so joins could not be inspected for discontinuities.",
      findings: [],
    };
  }
  const findings: Finding[] = [];
  if (!(sampleRate > 0)) return { status: "ok", findings };

  for (const join of joins) {
    if (!Number.isFinite(join.atSeconds)) continue;
    const index = Math.round(join.atSeconds * sampleRate);
    channels.forEach((samples, channel) => {
      // Joins at the track edges have no neighbour on one side.
      if (index <= 0 || index >= samples.length) return;
      let best: { jump: number; before: number; after: number } | null = null;
      for (let i = index - SEARCH_SAMPLES; i <= index + SEARCH_SAMPLES; i++) {
        if (i < 1 || i >= samples.length) continue;
        const before = samples[i - 1] ?? 0;
        const after = samples[i] ?? 0;
        const jump = Math.abs(after - before);
        if (!best || jump > best.jump) best = { jump, before, after };
      }
      if (best && best.jump > JUMP_THRESHOLD) {
        findings.push({
          category: "discontinuity",
          joinId: join.id,
          channel,
          interval: {
            startSeconds: Math.max(0, join.atSeconds - HALF_WIDTH_SECONDS),
            endSeconds: join.atSeconds + HALF_WIDTH_SECONDS,
          },
          sourceInterval: {
            startSeconds: join.sourceBeforeSeconds,
            endSeconds: join.sourceAfterSeconds,
          },
          evidence: best,
        });
      }
    });
  }
  return { status: "ok", findings };
}
