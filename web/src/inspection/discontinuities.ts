export type EditJoin = {
  id: string;
  /** Rendered time of the join. */
  atSeconds: number;
  /** Source time just before the boundary. */
  sourceBeforeSeconds: number;
  /** Source time just after the boundary. */
  sourceAfterSeconds: number;
};

export type Finding = {
  category: 'discontinuity';
  joinId: string;
  channel: number;
  interval: { startSeconds: number; endSeconds: number };
  sourceInterval: { startSeconds: number; endSeconds: number };
  evidence: { jump: number; before: number; after: number };
};

export type DiscontinuityResult = {
  status: 'ok' | 'unavailable';
  reason?: string;
  findings: Finding[];
};

/** Sample-to-sample jump (full scale = 1.0) above which a join is flagged. */
export const JUMP_THRESHOLD = 0.25;
/** Half width of the reported rendered interval; total width stays <= 0.05s. */
const HALF_WINDOW_SECONDS = 0.01;

/**
 * Inspect only the samples adjacent to each declared join (the pair of
 * neighbouring samples at the join and one sample either side, to tolerate
 * rounding of the join time). Audio away from joins is never examined.
 * Joins at the very start or end of the track are ignored.
 */
export function detectDiscontinuities(
  channels: readonly Float32Array[],
  sampleRate: number,
  joins: readonly EditJoin[] | null | undefined
): DiscontinuityResult {
  if (!joins || joins.length === 0) {
    return {
      status: 'unavailable',
      reason: 'No edit join data is available, so joins could not be inspected.',
      findings: []
    };
  }
  const findings: Finding[] = [];
  if (!(sampleRate > 0)) return { status: 'ok', findings };
  for (const join of joins) {
    const idx = Math.round(join.atSeconds * sampleRate);
    channels.forEach((data, channel) => {
      if (!Number.isFinite(idx) || idx <= 0 || idx >= data.length) return;
      let best = -1;
      let bestJump = 0;
      for (let i = idx - 1; i <= idx + 1; i++) {
        if (i < 1 || i >= data.length) continue;
        const jump = Math.abs((data[i] ?? 0) - (data[i - 1] ?? 0));
        if (jump > bestJump) {
          bestJump = jump;
          best = i;
        }
      }
      if (best < 0 || bestJump <= JUMP_THRESHOLD) return;
      const center = join.atSeconds;
      findings.push({
        category: 'discontinuity',
        joinId: join.id,
        channel,
        interval: {
          startSeconds: Math.max(0, center - HALF_WINDOW_SECONDS),
          endSeconds: center + HALF_WINDOW_SECONDS
        },
        sourceInterval: {
          startSeconds: join.sourceBeforeSeconds,
          endSeconds: join.sourceAfterSeconds
        },
        evidence: { jump: bestJump, before: data[best - 1] ?? 0, after: data[best] ?? 0 }
      });
    });
  }
  return { status: 'ok', findings };
}
