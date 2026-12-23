export type EditJoin = {
  id: string;
  atSeconds: number;
  sourceBeforeSeconds: number;
  sourceAfterSeconds: number;
};

export type Finding = {
  category: "discontinuity";
  joinId: string;
  channel: number;
  interval: { startSeconds: number; endSeconds: number };
  sourceInterval: { startSeconds: number; endSeconds: number };
  evidence: { jump: number; before: number; after: number };
};

export type DiscontinuityResult = {
  status: "ok" | "unavailable";
  reason?: string;
  findings: Finding[];
};

/**
 * Minimum absolute sample-to-sample jump (full scale = 1.0) at a join that is
 * reported as an audible click. Smooth fades and ordinary audio move far less
 * than this per sample, while hard splices and level steps exceed it.
 */
export const JUMP_THRESHOLD = 0.25;

/** Half-width of the reported rendered interval (total width 0.04s, under the 0.05s limit). */
const HALF_WINDOW_SECONDS = 0.02;

/**
 * Checks only the samples adjacent to each declared join (the pair straddling
 * the join, plus one sample of tolerance either side for rounding of the join
 * time). Joins at the very start or end of the track are ignored.
 */
export function detectDiscontinuities(
  channels: readonly Float32Array[],
  sampleRate: number,
  joins: readonly EditJoin[] | null | undefined,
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
    const idx = Math.round(join.atSeconds * sampleRate);
    channels.forEach((data, channel) => {
      // Skip track edges: nothing precedes the first or follows the last sample.
      if (idx <= 0 || idx >= data.length) return;
      let best = { jump: 0, before: 0, after: 0 };
      for (let k = idx - 1; k <= idx + 1; k++) {
        if (k < 1 || k >= data.length) continue;
        const before = data[k - 1] ?? 0;
        const after = data[k] ?? 0;
        const jump = Math.abs(after - before);
        if (jump > best.jump) best = { jump, before, after };
      }
      if (best.jump < JUMP_THRESHOLD) return;
      findings.push({
        category: "discontinuity",
        joinId: join.id,
        channel,
        interval: {
          startSeconds: Math.max(0, join.atSeconds - HALF_WINDOW_SECONDS),
          endSeconds: join.atSeconds + HALF_WINDOW_SECONDS,
        },
        sourceInterval: {
          startSeconds: join.sourceBeforeSeconds,
          endSeconds: join.sourceAfterSeconds,
        },
        evidence: best,
      });
    });
  }
  return { status: "ok", findings };
}
