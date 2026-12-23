// Clipping detector (issue #20, part of #17). Works on the whole decoded buffer, so an event that
// would span a streaming chunk boundary is simply one run here.
//
// Thresholds:
//  - Near-rail level: a sample clips when its absolute value is >= 0.99 (about -0.09 dBFS), on
//    either the positive or negative rail.
//  - Minimum sustained duration: at least 3 consecutive near-rail samples, or 0.25 ms of audio if
//    that is more samples. A single peak, or a loud clean waveform that only touches the level, is
//    not clipping.
//  - Merging: sustained runs separated by 2 ms or less on the same channel form one event, since a
//    clipped waveform leaves the rail briefly between cycles.
// One finding is reported per affected channel per merged event.

export const CLIPPING_LEVEL = 0.99;
export const CLIPPING_MIN_SAMPLES = 3;
export const CLIPPING_MIN_SECONDS = 0.00025;
export const CLIPPING_MERGE_GAP_SECONDS = 0.002;

export interface ClippingFinding {
  category: "clipping";
  channel: number;
  interval: { startSeconds: number; endSeconds: number };
  evidence: { peak: number; clippedSamples: number };
}

export function detectClipping(channels: readonly Float32Array[], sampleRate: number): ClippingFinding[] {
  const findings: ClippingFinding[] = [];
  if (!(sampleRate > 0)) return findings;
  const minRun = Math.max(CLIPPING_MIN_SAMPLES, Math.ceil(CLIPPING_MIN_SECONDS * sampleRate));
  const maxGap = Math.floor(CLIPPING_MERGE_GAP_SECONDS * sampleRate);

  channels.forEach((data, channel) => {
    type Event = { start: number; end: number; peak: number; count: number };
    let cur: Event | undefined;
    const emit = (e: Event) => findings.push({
      category: "clipping",
      channel,
      interval: { startSeconds: e.start / sampleRate, endSeconds: e.end / sampleRate },
      evidence: { peak: e.peak, clippedSamples: e.count },
    });
    const n = data.length;
    let i = 0;
    while (i < n) {
      if (Math.abs(data[i] ?? 0) < CLIPPING_LEVEL) { i++; continue; }
      let j = i;
      let peak = 0;
      while (j < n && Math.abs(data[j] ?? 0) >= CLIPPING_LEVEL) {
        peak = Math.max(peak, Math.abs(data[j] ?? 0));
        j++;
      }
      if (j - i >= minRun) {
        if (cur && i - cur.end <= maxGap) {
          cur.end = j;
          cur.peak = Math.max(cur.peak, peak);
          cur.count += j - i;
        } else {
          if (cur) emit(cur);
          cur = { start: i, end: j, peak, count: j - i };
        }
      }
      i = j;
    }
    if (cur) emit(cur);
  });
  return findings;
}
