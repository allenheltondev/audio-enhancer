// Clipping detection (issue #20): sustained near-rail samples, found per channel and merged into one
// finding per event. A sample is near the rail at |sample| >= 0.99; clipping is at least 3 such samples
// in a row on the same rail. Pure and unit tested in clipping.test.ts.
//
// Level alone cannot tell clipping from a clean signal that really does reach full scale: a low tone
// normalized to 0 dBFS stays above the clipping level for 3 samples or more, and is flagged too.
// Audio that was clipped and then turned down is below the level, and is not found.
import { findingId, type Finding, type FindingSeverity, type ScanContext } from "./finding";

/** Clipping near-rail level: |sample| >= 0.99 of full scale (about -0.09 dBFS), on either rail. */
export const CLIPPING_RAIL_LEVEL = 0.99;
/** Clipping minimum sustained duration: 3 consecutive near-rail samples (62.5 µs at 48 kHz); 1 or 2 are an isolated peak. */
export const CLIPPING_MIN_RUN_SAMPLES = 3;
/** Clipping merge window: sustained runs on one channel at most 20 ms apart are one event. */
export const CLIPPING_MERGE_GAP_SECONDS = 0.02;

export type ClippingEvidence = {
  /** Loudest absolute sample of the clipped runs, linear (1 is full scale). */
  peak: number;
  peakDbfs: number;
  /** Samples in the clipped runs; the gaps merged into the event are not counted. */
  clippedSamples: number;
  /** Length of the whole event, gaps included. */
  durationMs: number;
  rail: "positive" | "negative" | "both";
};

export interface ClippingFinding extends Finding {
  category: "clipping";
  /** Zero-based. */
  channel: number;
  evidence: ClippingEvidence;
}

/** Consecutive near-rail samples on one rail, or several such runs merged. End exclusive. */
interface Span {
  start: number;
  end: number;
  clipped: number;
  peak: number;
  positive: boolean;
  negative: boolean;
}

interface ChannelState {
  /** The run still going at the end of the audio so far. */
  run?: Span;
  events: Span[];
}

/** Severity by total clipped time: under 1 ms is low, under 10 ms medium, anything longer high. */
function severityOf(clippedSeconds: number): FindingSeverity {
  if (clippedSeconds < 0.001) return "low";
  return clippedSeconds < 0.01 ? "medium" : "high";
}

/** Adds a finished run to the events if it is sustained, merging it into the last one when close enough. */
function addRun(events: Span[], run: Span, maxGap: number) {
  if (run.end - run.start < CLIPPING_MIN_RUN_SAMPLES) return;
  const last = events[events.length - 1];
  if (!last || run.start - last.end > maxGap) {
    events.push({ ...run });
    return;
  }
  last.end = run.end;
  last.clipped += run.clipped;
  last.peak = Math.max(last.peak, run.peak);
  last.positive ||= run.positive;
  last.negative ||= run.negative;
}

/** Finds clipping in audio given in consecutive chunks; runs and events carry over chunk boundaries. */
export class ClippingScanner {
  private position = 0;
  private readonly states: ChannelState[] = [];
  private readonly maxGap: number;

  constructor(readonly sampleRate: number) {
    this.maxGap = Math.round(CLIPPING_MERGE_GAP_SECONDS * sampleRate);
  }

  /** Adds the next samples, one equal-length array per channel. */
  add(channels: readonly Float32Array[]): this {
    channels.forEach((samples, c) => {
      const state = (this.states[c] ??= { events: [] });
      for (let i = 0; i < samples.length; i++) {
        const v = samples[i]!;
        const positive = v >= CLIPPING_RAIL_LEVEL;
        const negative = v <= -CLIPPING_RAIL_LEVEL;
        let run = state.run;
        // A run ends below the level, or on a jump to the other rail.
        if (run && !(run.positive ? positive : negative)) {
          addRun(state.events, run, this.maxGap);
          run = state.run = undefined;
        }
        if (!positive && !negative) continue;
        const at = this.position + i;
        run ??= state.run = { start: at, end: at, clipped: 0, peak: 0, positive, negative };
        run.end = at + 1;
        run.clipped++;
        run.peak = Math.max(run.peak, Math.abs(v));
      }
    });
    this.position += channels[0]?.length ?? 0;
    return this;
  }

  /** The findings in the audio so far, in time order (then by channel). More can still be added. */
  findings(context: ScanContext = {}): ClippingFinding[] {
    const { sampleRate } = this;
    return this.states
      .flatMap((state, channel) => {
        const events = state.events.map((event) => ({ ...event }));
        if (state.run) addRun(events, state.run, this.maxGap);
        return events.map((event) => ({ event, channel }));
      })
      .sort((a, b) => a.event.start - b.event.start || a.channel - b.channel)
      .map(({ event, channel }): ClippingFinding => ({
        id: findingId("clipping", channel, event.start, event.end),
        category: "clipping",
        severity: severityOf(event.clipped / sampleRate),
        interval: { startSeconds: event.start / sampleRate, endSeconds: event.end / sampleRate },
        timebase: { sampleRate, startSample: event.start, endSample: event.end },
        channel,
        evidence: {
          peak: event.peak,
          peakDbfs: 20 * Math.log10(event.peak),
          clippedSamples: event.clipped,
          durationMs: ((event.end - event.start) / sampleRate) * 1000,
          rail: event.positive && event.negative ? "both" : event.positive ? "positive" : "negative",
        },
        ...context,
      }));
  }
}

/** Sustained clipping in whole decoded audio (one equal-length array per channel): one finding per channel per event. */
export function detectClipping(channels: readonly Float32Array[], sampleRate: number, context?: ScanContext): ClippingFinding[] {
  return new ClippingScanner(sampleRate).add(channels).findings(context);
}
