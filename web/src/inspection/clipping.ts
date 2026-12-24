// Clipping detection: finds sustained near-rail clipping in each channel of a whole decoded buffer.
//
// A run is consecutive samples at the same rail. Runs long enough to count are merged with their
// neighbors into one event, because clipped speech or music is a train of short flat tops on
// alternating rails, not one long flat line. Shorter runs (isolated peaks) are ignored.
//
// Limits of judging clipping by level and duration alone: flat tops shorter than the minimum run
// are missed, which includes a steady tone of 1 kHz or so clipped even hard; a clean low tone peaking
// at full scale stays near the rail long enough to be flagged (a sine of about 90 Hz or lower); and
// audio that was clipped and then turned down below the near-rail level is not found.
import { findingId, type Finding, type FindingSeverity, type ScanContext } from "./finding";

/** Clipping near-rail level: a sample is at a rail when it is >= 0.99 or <= -0.99 of full scale (about -0.09 dBFS). */
export const CLIPPING_LEVEL = 0.99;
/** Clipping minimum sustained duration: at least 0.5 ms of consecutive samples at one rail (24 samples at 48 kHz). */
export const CLIPPING_MIN_RUN_MS = 0.5;
/** Clipping minimum run in samples whatever the sample rate, so an isolated peak never counts. */
export const CLIPPING_MIN_RUN_SAMPLES = 3;
/** Clipping merge gap: sustained runs on one channel no more than 10 ms apart are one event. */
export const CLIPPING_MERGE_GAP_MS = 10;
/** Clipping severity: less than 5 ms of clipped samples in an event is low, 50 ms or more is high, medium between. */
export const CLIPPING_SEVERITY_MS = { medium: 5, high: 50 };

export type ClippingFinding = Finding & {
  category: "clipping";
  channel: number;
  evidence: {
    /** Loudest absolute sample in the interval, linear: 1 at full scale, above it for float audio that overshoots. */
    peak: number;
    peakDbfs: number;
    /** Length of the whole event, gaps between merged runs included. */
    durationMs: number;
    /** Samples in the sustained runs only. */
    clippedSamples: number;
    rail: "positive" | "negative" | "both";
  };
};

/** Sustained runs merged into one stretch of a channel, in samples, end exclusive. */
interface Event {
  start: number;
  end: number;
  clipped: number;
  positive: boolean;
  negative: boolean;
}

const railOf = (x: number) => (x >= CLIPPING_LEVEL ? 1 : x <= -CLIPPING_LEVEL ? -1 : 0);

function clippedEvents(samples: Float32Array, sampleRate: number): Event[] {
  const minRun = Math.max(CLIPPING_MIN_RUN_SAMPLES, Math.ceil((sampleRate * CLIPPING_MIN_RUN_MS) / 1000));
  const maxGap = Math.floor((sampleRate * CLIPPING_MERGE_GAP_MS) / 1000);
  const events: Event[] = [];
  let start = 0;
  while (start < samples.length) {
    const rail = railOf(samples[start]!);
    let end = start + 1;
    if (rail !== 0) {
      while (end < samples.length && railOf(samples[end]!) === rail) end++;
      if (end - start >= minRun) {
        let event = events[events.length - 1];
        if (!event || start - event.end > maxGap) {
          event = { start, end, clipped: 0, positive: false, negative: false };
          events.push(event);
        }
        event.end = end;
        event.clipped += end - start;
        if (rail > 0) event.positive = true;
        else event.negative = true;
      }
    }
    start = end;
  }
  return events;
}

function severityOf(clippedMs: number): FindingSeverity {
  if (clippedMs >= CLIPPING_SEVERITY_MS.high) return "high";
  return clippedMs >= CLIPPING_SEVERITY_MS.medium ? "medium" : "low";
}

/**
 * Clipping events in a whole buffer (one equal-length array per channel), one finding per affected
 * channel per event, ordered by start time and then channel.
 */
export function detectClipping(channels: readonly Float32Array[], sampleRate: number, context: ScanContext = {}): ClippingFinding[] {
  const findings = channels.flatMap((samples, channel) =>
    clippedEvents(samples, sampleRate).map((event): ClippingFinding => {
      let peak = 0;
      for (let i = event.start; i < event.end; i++) peak = Math.max(peak, Math.abs(samples[i]!));
      return {
        ...context,
        id: findingId("clipping", channel, event.start, event.end),
        category: "clipping",
        severity: severityOf((event.clipped * 1000) / sampleRate),
        interval: { startSeconds: event.start / sampleRate, endSeconds: event.end / sampleRate },
        timebase: { sampleRate, startSample: event.start, endSample: event.end },
        channel,
        evidence: {
          peak,
          peakDbfs: 20 * Math.log10(peak),
          durationMs: ((event.end - event.start) * 1000) / sampleRate,
          clippedSamples: event.clipped,
          rail: event.positive && event.negative ? "both" : event.positive ? "positive" : "negative",
        },
      };
    }),
  );
  return findings.sort((a, b) => a.timebase.startSample - b.timebase.startSample || a.channel - b.channel);
}
