// Clipping detection: sustained near-rail peaks by channel (issue #20, part of #17, building on
// the finding shape from #18).
//
// Each channel is scanned in fixed analysis windows. A window counts as near-rail clipping when
// any sample in it reaches at least NEAR_RAIL (0.99, about -0.09 dBFS) in absolute value, on
// either the positive or the negative rail. Adjacent near-rail windows merge into one event;
// events shorter than MIN_EVENT_SECONDS (0.03 s, three windows) are dropped as isolated peaks
// rather than sustained clipping. One finding per affected channel per merged event, so
// simultaneous two-channel clipping yields two findings.

/** Absolute sample level at or above which a window counts as near-rail clipping (0.99 ≈ -0.09 dBFS). */
export const NEAR_RAIL = 0.99;

/** Analysis window length in seconds; a window is marked when any sample in it is near-rail. */
export const WINDOW_SECONDS = 0.01;

/** Minimum merged event length in seconds; shorter runs are isolated peaks, not sustained clipping. */
export const MIN_EVENT_SECONDS = 0.03;

export interface ClippingFinding {
  category: "clipping";
  /** Zero-based channel the clipping is on. */
  channel: number;
  /** Source-time interval, end exclusive, in seconds. */
  interval: { startSeconds: number; endSeconds: number };
  evidence: {
    /** Absolute linear peak within the event, e.g. 1.0 at the rail. */
    peak: number;
  };
}

/**
 * Finds sustained near-rail clipping in each channel of a whole decoded buffer.
 * Returns one finding per affected channel per merged event; [] when there is none
 * (silence, empty channels, isolated peaks, loud but clean signal all yield []).
 */
export function detectClipping(
  channels: readonly Float32Array[],
  sampleRate: number,
): ClippingFinding[] {
  const findings: ClippingFinding[] = [];
  if (sampleRate <= 0) return findings;
  const windowSamples = Math.max(1, Math.round(WINDOW_SECONDS * sampleRate));
  const minWindows = Math.max(1, Math.ceil(MIN_EVENT_SECONDS / WINDOW_SECONDS));

  for (let c = 0; c < channels.length; c++) {
    const samples = channels[c]!;
    const length = samples.length;
    if (length === 0) continue;

    const windowCount = Math.ceil(length / windowSamples);
    const nearRail = new Array<boolean>(windowCount).fill(false);
    const peaks = new Array<number>(windowCount).fill(0);

    for (let w = 0; w < windowCount; w++) {
      const start = w * windowSamples;
      const end = Math.min(start + windowSamples, length);
      let peak = 0;
      for (let i = start; i < end; i++) {
        const v = Math.abs(samples[i]!);
        if (v > peak) peak = v;
      }
      peaks[w] = peak;
      nearRail[w] = peak >= NEAR_RAIL;
    }

    // Merge adjacent near-rail windows into events.
    let w = 0;
    while (w < windowCount) {
      if (!nearRail[w]) {
        w++;
        continue;
      }
      const startWindow = w;
      let peak = peaks[w]!;
      while (w < windowCount && nearRail[w]) {
        if (peaks[w]! > peak) peak = peaks[w]!;
        w++;
      }
      const endWindow = w; // exclusive
      if (endWindow - startWindow >= minWindows) {
        findings.push({
          category: "clipping",
          channel: c,
          interval: {
            startSeconds: (startWindow * windowSamples) / sampleRate,
            endSeconds: Math.min(endWindow * windowSamples, length) / sampleRate,
          },
          evidence: { peak },
        });
      }
    }
  }

  return findings;
}
