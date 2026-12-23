// Clipping detector (issue #20, part of #17). Whole-buffer and synchronous, so events that span any
// chunking of the decoded audio are seen whole.
//
// Thresholds:
// - clipping near-rail level: |sample| >= 0.99 (about -0.09 dBFS), on either rail.
// - clipping minimum sustained duration: 3 consecutive samples on the same rail. A single peak or
//   a two-sample touch, as in loud but clean material, is not reported.
// - clipping merge window: runs on the same channel separated by at most 10 ms are one event
//   (a clipped waveform flattens once per cycle), so an event reports one peak and one interval.
// Each channel is analyzed independently: one finding per channel per merged event.

export const CLIPPING_NEAR_RAIL = 0.99;
export const CLIPPING_MIN_RUN_SAMPLES = 3;
export const CLIPPING_MERGE_GAP_SECONDS = 0.01;

export interface ClippingFinding {
  category: "clipping";
  channel: number;
  interval: { startSeconds: number; endSeconds: number };
  evidence: { peak: number; clippedSamples: number };
}

export function detectClipping(channels: readonly Float32Array[], sampleRate: number): ClippingFinding[] {
  const findings: ClippingFinding[] = [];
  if (!(sampleRate > 0)) return findings;
  const maxGap = Math.round(CLIPPING_MERGE_GAP_SECONDS * sampleRate);

  channels.forEach((data, channel) => {
    let start = -1;
    let end = 0;
    let peak = 0;
    let count = 0;
    const flush = () => {
      if (start < 0) return;
      findings.push({
        category: "clipping",
        channel,
        interval: { startSeconds: start / sampleRate, endSeconds: end / sampleRate },
        evidence: { peak, clippedSamples: count },
      });
      start = -1;
    };

    let i = 0;
    while (i < data.length) {
      const v = data[i] ?? 0;
      const sign = v >= CLIPPING_NEAR_RAIL ? 1 : v <= -CLIPPING_NEAR_RAIL ? -1 : 0;
      if (sign === 0) { i++; continue; }
      let j = i;
      let runPeak = 0;
      while (j < data.length && (data[j] ?? 0) * sign >= CLIPPING_NEAR_RAIL) {
        runPeak = Math.max(runPeak, Math.abs(data[j] ?? 0));
        j++;
      }
      if (j - i >= CLIPPING_MIN_RUN_SAMPLES) {
        if (start >= 0 && i - end > maxGap) flush();
        if (start < 0) { start = i; peak = 0; count = 0; }
        end = j;
        peak = Math.max(peak, runPeak);
        count += j - i;
      }
      i = j;
    }
    flush();
  });
  return findings;
}
