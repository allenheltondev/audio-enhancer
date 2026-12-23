// Clipping detection (issue #20, part of the inspection epic #17): finds sustained near-rail
// clipping per channel. A sample is near-rail at NEAR_RAIL or above in absolute value; a window
// of WINDOW_SECONDS holding any near-rail sample is affected; adjacent affected windows merge
// into one event; an event shorter than MIN_CLIP_SECONDS is an isolated peak, not sustained
// clipping, and is not reported. Pure and synchronous: unit tested in clipping.test.ts.

/** A finding of sustained near-rail clipping on one channel over one merged interval. */
export interface ClippingFinding {
  category: "clipping";
  /** Zero-based channel the clipping is on. */
  channel: number;
  /** Source-time interval, end exclusive, in seconds. */
  interval: { startSeconds: number; endSeconds: number };
  /** Measured evidence: the loudest absolute sample in the interval, 1.0 at the rail. */
  evidence: { peak: number };
}

/**
 * Near-rail level: a sample at or above this in absolute value counts as clipped. 0.99 is
 * within about 0.09 dBFS of full scale, so loud-but-clean audio peaking at 0.95 stays clear.
 */
export const NEAR_RAIL = 0.99;

/** Analysis window length in seconds: near-rail samples are located to this resolution. */
export const WINDOW_SECONDS = 0.005;

/**
 * Minimum sustained duration in seconds to report: a merged event at least this long is
 * clipping; shorter ones are isolated peaks (a transient, a click) and are left out.
 */
export const MIN_CLIP_SECONDS = 0.01;

/**
 * Sustained near-rail clipping per channel, as one finding per affected channel per merged
 * event. Simultaneous clipping on two channels gives two findings. `[]` when there is no
 * clipping, including silence and empty channels.
 */
export function detectClipping(
  channels: readonly Float32Array[],
  sampleRate: number,
): ClippingFinding[] {
  const findings: ClippingFinding[] = [];
  const windowSamples = Math.max(1, Math.round(WINDOW_SECONDS * sampleRate));
  const minWindows = Math.max(1, Math.ceil(MIN_CLIP_SECONDS / WINDOW_SECONDS));

  channels.forEach((samples, channel) => {
    const length = samples.length;
    if (length === 0) return;

    // Mark each window that holds a near-rail sample, and the peak per window.
    const windowCount = Math.ceil(length / windowSamples);
    const affected = new Array<boolean>(windowCount).fill(false);
    const peaks = new Array<number>(windowCount).fill(0);
    for (let w = 0; w < windowCount; w++) {
      const from = w * windowSamples;
      const to = Math.min(length, from + windowSamples);
      let peak = 0;
      for (let i = from; i < to; i++) {
        const x = Math.abs(samples[i]!);
        if (x > peak) peak = x;
      }
      peaks[w] = peak;
      if (peak >= NEAR_RAIL) affected[w] = true;
    }

    // Merge runs of adjacent affected windows; keep the runs at least minWindows long.
    let w = 0;
    while (w < windowCount) {
      if (!affected[w]) { w++; continue; }
      const first = w;
      while (w < windowCount && affected[w]) w++;
      const runWindows = w - first;
      if (runWindows < minWindows) continue;

      const startSample = first * windowSamples;
      const endSample = Math.min(length, w * windowSamples);
      let peak = 0;
      for (let k = first; k < w; k++) {
        if (peaks[k]! > peak) peak = peaks[k]!;
      }
      findings.push({
        category: "clipping",
        channel,
        interval: { startSeconds: startSample / sampleRate, endSeconds: endSample / sampleRate },
        evidence: { peak },
      });
    }
  });

  return findings;
}
