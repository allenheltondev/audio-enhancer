// Clipping detector (issue #20, part of #17): finds sustained near-rail clipping per channel on a
// whole decoded buffer.
//
// Clipping thresholds: a sample is "near the rail" when |x| >= 0.999 (about -0.01 dBFS). Clipping
// is flagged only when that holds for the same sign over at least 1 ms of consecutive samples
// (minimum 3 samples), so isolated peaks and a clean full-scale sine (whose crest is under 1 ms
// above 0.999 at 20 Hz and up) are not flagged. Flat runs separated by less than 5 ms of
// non-rail samples (e.g. the two rails of a squared-off wave) merge into one event per channel.
// The interval is first rail sample to just past the last, end exclusive; evidence.peak is the
// largest absolute sample in the event.

export interface ClippingFinding {
  category: "clipping";
  channel: number;
  interval: { startSeconds: number; endSeconds: number };
  evidence: { peak: number; clippedSamples: number };
}

export const CLIPPING_RAIL_LEVEL = 0.999;
export const CLIPPING_MIN_RUN_SECONDS = 0.001;
export const CLIPPING_MIN_RUN_SAMPLES = 3;
export const CLIPPING_MERGE_GAP_SECONDS = 0.005;

export function detectClipping(channels: readonly Float32Array[], sampleRate: number): ClippingFinding[] {
  const findings: ClippingFinding[] = [];
  if (!(sampleRate > 0)) return findings;
  const minRun = Math.max(CLIPPING_MIN_RUN_SAMPLES, Math.ceil(CLIPPING_MIN_RUN_SECONDS * sampleRate - 1e-9));
  const maxGap = Math.floor(CLIPPING_MERGE_GAP_SECONDS * sampleRate);

  channels.forEach((data, channel) => {
    type Event = { start: number; end: number; peak: number; clipped: number };
    const events: Event[] = [];
    let current: Event | null = null;
    const n = data.length;
    let i = 0;
    while (i < n) {
      const v = data[i] ?? 0;
      if (!(Math.abs(v) >= CLIPPING_RAIL_LEVEL)) { i++; continue; }
      const positive = v > 0;
      let j = i;
      let peak = 0;
      while (j < n && (positive ? (data[j] ?? 0) >= CLIPPING_RAIL_LEVEL : (data[j] ?? 0) <= -CLIPPING_RAIL_LEVEL)) {
        peak = Math.max(peak, Math.abs(data[j] ?? 0));
        j++;
      }
      if (j - i >= minRun) {
        if (current && i - current.end <= maxGap) {
          current.end = j;
          current.peak = Math.max(current.peak, peak);
          current.clipped += j - i;
        } else {
          current = { start: i, end: j, peak, clipped: j - i };
          events.push(current);
        }
      }
      i = j;
    }
    for (const e of events) {
      findings.push({
        category: "clipping",
        channel,
        interval: { startSeconds: e.start / sampleRate, endSeconds: e.end / sampleRate },
        evidence: { peak: e.peak, clippedSamples: e.clipped },
      });
    }
  });
  return findings.sort((a, b) => a.interval.startSeconds - b.interval.startSeconds || a.channel - b.channel);
}
