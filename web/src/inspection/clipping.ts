// Clipping detection (issue #20, part of the inspection epic #17, building on the finding shape
// from #18): sustained near-rail peaks, per channel. The whole buffer is scanned in fixed windows;
// a window is affected when a sustained share of its samples sits at the rail, adjacent affected
// windows merge into one event, and the event is measured sample-accurately so the reported
// interval is the actual near-rail span, not the window grid. Thresholds below are the whole
// policy: near-rail level, window size, per-window sustained share, and minimum event duration.

/** Clipping near-rail level: a sample with |v| >= 0.99 (about -0.09 dBFS) counts as at the rail. */
export const NEAR_RAIL_PEAK = 0.99;

/** Clipping analysis window: 10 ms. Adjacent affected windows merge into one clipping event. */
export const CLIPPING_WINDOW_SECONDS = 0.01;

/**
 * Clipping sustained share: a window is affected when at least 10% of its samples are near-rail,
 * so isolated peaks (a sample or two touching the rail) never mark a window on their own.
 */
export const MIN_CLIPPING_WINDOW_FILL = 0.1;

/**
 * Minimum sustained clipping duration: an event whose near-rail samples span less than 10 ms
 * (one full window) is reported as nothing; real clipping holds the rail far longer.
 */
export const MIN_CLIPPING_SECONDS = 0.01;

/** One merged clipping event on one channel. */
export interface ClippingFinding {
  category: "clipping";
  /** Zero-based channel the event is on; simultaneous two-channel clipping yields two findings. */
  channel: number;
  /** Source-time interval of the near-rail span, end exclusive, in seconds. */
  interval: { startSeconds: number; endSeconds: number };
  evidence: {
    /** Absolute linear peak over the event, e.g. 1.0 at the rail. */
    peak: number;
    /** endSeconds - startSeconds. */
    durationSeconds: number;
    /** Samples at or past the near-rail level within the event. */
    clippedSamples: number;
    /** Which rail the near-rail samples sit on. */
    rail: "positive" | "negative" | "both";
  };
}

/**
 * Finds sustained near-rail clipping in each channel. One finding per affected channel per
 * merged event; [] when there is none, including silence and empty channels.
 */
export function detectClipping(channels: readonly Float32Array[], sampleRate: number): ClippingFinding[] {
  const findings: ClippingFinding[] = [];
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) return findings;
  const windowSamples = Math.max(1, Math.round(sampleRate * CLIPPING_WINDOW_SECONDS));
  const minSpanSamples = MIN_CLIPPING_SECONDS * sampleRate;
  channels.forEach((samples, channel) => {
    const n = samples.length;
    if (n === 0) return;
    // Stage 1: mark the windows with a sustained near-rail share.
    const windowCount = Math.ceil(n / windowSamples);
    const affected: boolean[] = [];
    for (let w = 0; w < windowCount; w++) {
      const from = w * windowSamples;
      const to = Math.min(n, from + windowSamples);
      let near = 0;
      for (let i = from; i < to; i++) {
        const v = samples[i]!;
        if (v >= NEAR_RAIL_PEAK || v <= -NEAR_RAIL_PEAK) near++;
      }
      affected.push(near / (to - from) >= MIN_CLIPPING_WINDOW_FILL);
    }
    // Stage 2: merge adjacent affected windows, then measure each event sample-accurately.
    let w = 0;
    while (w < windowCount) {
      if (!affected[w]) {
        w++;
        continue;
      }
      const firstWindow = w;
      while (w + 1 < windowCount && affected[w + 1]) w++;
      const from = firstWindow * windowSamples;
      const to = Math.min(n, (w + 1) * windowSamples);
      w++;
      let first = -1;
      let last = -1;
      let peak = 0;
      let count = 0;
      let positive = false;
      let negative = false;
      for (let i = from; i < to; i++) {
        const v = samples[i]!;
        const a = Math.abs(v);
        if (!(a >= NEAR_RAIL_PEAK)) continue; // also skips NaN
        if (first < 0) first = i;
        last = i;
        count++;
        if (a > peak) peak = a;
        if (v > 0) positive = true;
        else negative = true;
      }
      if (first < 0) continue;
      if (last + 1 - first + 1e-9 < minSpanSamples) continue; // too short to be sustained clipping
      const startSeconds = first / sampleRate;
      const endSeconds = (last + 1) / sampleRate;
      findings.push({
        category: "clipping",
        channel,
        interval: { startSeconds, endSeconds },
        evidence: {
          peak,
          durationSeconds: endSeconds - startSeconds,
          clippedSamples: count,
          rail: positive && negative ? "both" : positive ? "positive" : "negative",
        },
      });
    }
  });
  return findings;
}
