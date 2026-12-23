// Clipping detection (issue #20, part of the inspection epic #17): finds sustained near-rail
// clipping per channel. A single sample touching the rail is not clipping (a transient can do
// that); clipping is when the signal sits at or near full scale for a sustained stretch, which
// is what audible distortion sounds like.
//
// Thresholds, documented here as the issue requires:
// - Near-rail level: a sample counts as clipped at |sample| >= 0.99 (about -0.09 dBFS). This
//   catches signals that hit the rail (1.0) and ones that come close without quite touching.
// - Window: the channel is scanned in 10 ms windows; a window is "hot" when it holds at least
//   one near-rail sample.
// - Minimum sustained duration: at least 3 consecutive hot windows (30 ms) make a clipping
//   event. Shorter bursts are treated as isolated peaks and ignored.
// - Merge gap: hot windows separated by up to 1 clean window (10 ms) are merged into one event,
//   so a brief dip does not split a single clipping stretch in two.

export interface ClippingFinding {
  category: "clipping";
  /** Zero-based channel index. */
  channel: number;
  /** Source-time interval, end exclusive, in seconds. */
  interval: { startSeconds: number; endSeconds: number };
  evidence: {
    /** Absolute linear peak within the event (1.0 at the rail). */
    peak: number;
  };
}

/** A sample at or above this absolute level counts as near the rail. */
export const NEAR_RAIL_LEVEL = 0.99;
/** Window length in seconds. */
export const WINDOW_SECONDS = 0.01;
/** Consecutive hot windows required before an event is reported. */
export const MIN_HOT_WINDOWS = 3;
/** Clean windows tolerated inside an event before it is split. */
export const MERGE_GAP_WINDOWS = 1;

/**
 * Finds sustained near-rail clipping in each channel. Returns one finding per affected channel
 * per merged event; simultaneous clipping on two channels yields two findings. Returns [] when
 * there is no clipping, including for silence and empty channels.
 */
export function detectClipping(
  channels: readonly Float32Array[],
  sampleRate: number,
): ClippingFinding[] {
  const findings: ClippingFinding[] = [];
  const windowSamples = Math.max(1, Math.round(WINDOW_SECONDS * sampleRate));

  for (let c = 0; c < channels.length; c++) {
    const samples = channels[c]!;
    if (samples.length === 0) continue;

    const windowCount = Math.ceil(samples.length / windowSamples);
    // For each window: whether it is hot, and the peak absolute sample in it.
    const hot: boolean[] = new Array(windowCount).fill(false);
    const peaks: number[] = new Array(windowCount).fill(0);

    for (let w = 0; w < windowCount; w++) {
      const from = w * windowSamples;
      const to = Math.min(samples.length, from + windowSamples);
      let peak = 0;
      for (let i = from; i < to; i++) {
        const v = Math.abs(samples[i]!);
        if (v > peak) peak = v;
      }
      peaks[w] = peak;
      if (peak >= NEAR_RAIL_LEVEL) hot[w] = true;
    }

    // Walk the windows, grouping hot ones into events. A run of hot windows shorter than
    // MIN_HOT_WINDOWS is an isolated peak and is dropped; a clean gap longer than
    // MERGE_GAP_WINDOWS ends the current event.
    let w = 0;
    while (w < windowCount) {
      if (!hot[w]) {
        w++;
        continue;
      }
      // Found a hot window: extend the event as far as the merge gap allows.
      const start = w;
      let end = w;
      let gap = 0;
      let peak = peaks[w]!;
      w++;
      while (w < windowCount) {
        if (hot[w]) {
          if (peaks[w]! > peak) peak = peaks[w]!;
          end = w;
          gap = 0;
          w++;
        } else {
          gap++;
          if (gap > MERGE_GAP_WINDOWS) break;
          w++;
        }
      }
      const runLength = end - start + 1;
      if (runLength >= MIN_HOT_WINDOWS) {
        findings.push({
          category: "clipping",
          channel: c,
          interval: {
            startSeconds: (start * windowSamples) / sampleRate,
            endSeconds: (Math.min(samples.length, (end + 1) * windowSamples)) / sampleRate,
          },
          evidence: { peak },
        });
      }
    }
  }

  return findings;
}
