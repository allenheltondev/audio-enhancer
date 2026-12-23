// Clipping detector (issue #20, part of #17). Whole-buffer and synchronous: it takes one
// equal-length Float32Array per channel and returns one finding per affected channel per event.
//
// Thresholds (clipping):
//  - Near-rail level: |sample| >= 0.999 linear (about -0.01 dBFS), on the positive or negative rail.
//  - Minimum sustained duration: a run of consecutive same-sign near-rail samples must last at
//    least 0.5 ms (and at least 4 samples). A lone peak, or the crest of a loud clean tone,
//    stays under that; a flat-topped clipped waveform does not.
//  - Merge window: sustained runs on one channel separated by less than 10 ms (either rail) are
//    one event, so a clipped waveform that dips between flat tops is reported once.
// Reported peak is the largest absolute sample in the event. The whole buffer is scanned, so
// events spanning any chunk boundary of a streaming caller are found intact.

export const CLIPPING_RAIL_LEVEL = 0.999;
export const CLIPPING_MIN_RUN_SECONDS = 0.0005;
export const CLIPPING_MIN_RUN_SAMPLES = 4;
export const CLIPPING_MERGE_GAP_SECONDS = 0.01;

export type ClippingFinding = {
  category: "clipping";
  channel: number;
  interval: { startSeconds: number; endSeconds: number };
  evidence: { peak: number };
};

export function detectClipping(channels: readonly Float32Array[], sampleRate: number): ClippingFinding[] {
  const out: ClippingFinding[] = [];
  if (!(sampleRate > 0)) return out;
  const minRun = Math.max(CLIPPING_MIN_RUN_SAMPLES, Math.ceil(CLIPPING_MIN_RUN_SECONDS * sampleRate));
  const mergeGap = Math.ceil(CLIPPING_MERGE_GAP_SECONDS * sampleRate);

  channels.forEach((data, channel) => {
    let start = -1;
    let end = -1; // exclusive
    let peak = 0;
    const flush = () => {
      if (start < 0) return;
      out.push({
        category: "clipping",
        channel,
        interval: { startSeconds: start / sampleRate, endSeconds: end / sampleRate },
        evidence: { peak },
      });
      start = -1;
    };
    const n = data.length;
    let i = 0;
    while (i < n) {
      const v = data[i] ?? 0;
      const sign = v >= CLIPPING_RAIL_LEVEL ? 1 : v <= -CLIPPING_RAIL_LEVEL ? -1 : 0;
      if (sign === 0) {
        i++;
        continue;
      }
      let j = i + 1;
      let runPeak = Math.abs(v);
      while (j < n && (sign > 0 ? (data[j] ?? 0) >= CLIPPING_RAIL_LEVEL : (data[j] ?? 0) <= -CLIPPING_RAIL_LEVEL)) {
        runPeak = Math.max(runPeak, Math.abs(data[j] ?? 0));
        j++;
      }
      if (j - i >= minRun) {
        if (start >= 0 && i - end >= mergeGap) flush();
        if (start < 0) {
          start = i;
          peak = 0;
        }
        end = j;
        peak = Math.max(peak, runPeak);
      }
      i = j;
    }
    flush();
  });
  return out;
}
