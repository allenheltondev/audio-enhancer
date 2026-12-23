// Clipping detection for the inspection epic (#17, issue #20): finds sustained near-rail stretches in
// decoded audio, one channel at a time. It reads the whole buffer sample by sample, so no analysis
// window or decoder chunk boundary can split or hide a clipping event.
//
// Limits: audio clipped and then turned down sits below the near-rail level and is not found, and a
// clean low tone normalized to full scale stays near the rail long enough to be flagged as clipping.

import { findingId, type Finding, type FindingSeverity, type ScanContext } from "./finding";

/** Near-rail clipping level: a sample counts when |sample| >= 0.99 (about -0.09 dBFS), on either rail. */
const CLIPPING_LEVEL = 0.99;
/** Minimum sustained clipping duration: 0.1 ms of consecutive samples on the same rail... */
const MIN_CLIPPING_SECONDS = 0.0001;
/** ...and never fewer than 3 consecutive samples for clipping, so isolated peaks pass at low sample rates. */
const MIN_CLIPPING_SAMPLES = 3;
/** Clipping merge window: stretches no more than 50 ms apart on a channel are one clipping event. */
const CLIPPING_MERGE_SECONDS = 0.05;
/** Clipping severity goes by time spent in sustained stretches: medium from 1 ms, high from 10 ms. */
const MEDIUM_CLIPPING_SECONDS = 0.001;
const HIGH_CLIPPING_SECONDS = 0.01;

export interface ClippingFinding extends Finding {
  category: "clipping";
  channel: number;
  evidence: {
    /** Largest absolute linear sample value; 1 is the rail, and float sources can exceed it. */
    peak: number;
    peakDbfs: number;
    /** Samples in sustained near-rail stretches; the quieter gaps inside the event are not counted. */
    clippedSamples: number;
    rail: "positive" | "negative" | "both";
  };
}

/** A clipping event while it is still being gathered. */
interface ClippingEvent {
  startSample: number;
  endSample: number;
  peak: number;
  clippedSamples: number;
  positive: boolean;
  negative: boolean;
}

function severityOf(seconds: number): FindingSeverity {
  if (seconds >= HIGH_CLIPPING_SECONDS) return "high";
  return seconds >= MEDIUM_CLIPPING_SECONDS ? "medium" : "low";
}

/** The clipping events of one channel, in time order. */
function scanChannel(samples: Float32Array, sampleRate: number): ClippingEvent[] {
  const minSamples = Math.max(MIN_CLIPPING_SAMPLES, Math.ceil(sampleRate * MIN_CLIPPING_SECONDS));
  const mergeSamples = Math.round(sampleRate * CLIPPING_MERGE_SECONDS);
  const events: ClippingEvent[] = [];
  let runStart = 0;
  let runRail = 0; // +1 or -1 while inside a near-rail run, 0 outside one
  let runPeak = 0;

  // One step past the end closes a run that reaches the last sample.
  for (let i = 0; i <= samples.length; i++) {
    const value = samples[i] ?? 0;
    const rail = value >= CLIPPING_LEVEL ? 1 : value <= -CLIPPING_LEVEL ? -1 : 0;
    if (rail === runRail) {
      if (rail !== 0) runPeak = Math.max(runPeak, Math.abs(value));
      continue;
    }

    const length = i - runStart;
    if (runRail !== 0 && length >= minSamples) {
      let event = events[events.length - 1];
      if (!event || runStart - event.endSample > mergeSamples) {
        event = { startSample: runStart, endSample: i, peak: 0, clippedSamples: 0, positive: false, negative: false };
        events.push(event);
      }
      event.endSample = i;
      event.peak = Math.max(event.peak, runPeak);
      event.clippedSamples += length;
      if (runRail > 0) event.positive = true;
      else event.negative = true;
    }

    runStart = i;
    runRail = rail;
    runPeak = Math.abs(value);
  }
  return events;
}

/**
 * Sustained clipping in a whole decoded buffer: one equal-length array per channel. Each affected
 * channel gets its own finding per merged event, ordered by start time and then channel. Intervals
 * run from the first clipped sample to just after the last one.
 */
export function detectClipping(
  channels: readonly Float32Array[],
  sampleRate: number,
  context: ScanContext = {},
): ClippingFinding[] {
  const findings = channels.flatMap((samples, channel) =>
    scanChannel(samples, sampleRate).map((event): ClippingFinding => {
      const { startSample, endSample, peak, clippedSamples } = event;
      return {
        id: findingId("clipping", channel, startSample, endSample),
        category: "clipping",
        severity: severityOf(clippedSamples / sampleRate),
        interval: { startSeconds: startSample / sampleRate, endSeconds: endSample / sampleRate },
        timebase: { sampleRate, startSample, endSample },
        channel,
        evidence: {
          peak,
          peakDbfs: 20 * Math.log10(peak),
          clippedSamples,
          rail: event.positive && event.negative ? "both" : event.positive ? "positive" : "negative",
        },
        ...context,
      };
    }),
  );
  return findings.sort((a, b) => a.timebase.startSample - b.timebase.startSample || a.channel - b.channel);
}
