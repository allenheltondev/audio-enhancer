// Clipping detector (issue #20): sustained near-rail runs of samples, found per channel. It reads the
// whole decoded buffer in one pass, with no fixed blocks, so an event is measured the same wherever
// it falls. Pure; unit tested in clipping.test.ts.
//
// A channel is clipping where some 2 ms window holds at least 0.5 ms of near-rail samples, counting
// only runs of 3 or more on one rail. Affected windows up to 20 ms apart are one clipping event.
import { findingId, type Finding, type FindingSeverity, type ScanContext } from "./finding";

/** Clipping near-rail level: absolute sample value at or above 0.99 (about -0.09 dBFS), on either rail. */
export const CLIPPING_LEVEL = 0.99;
/** Clipping run minimum: 3 consecutive near-rail samples on one rail; 1 or 2 are an isolated peak. */
export const CLIPPING_MIN_RUN_SAMPLES = 3;
/** Clipping minimum sustained duration: 0.5 ms of near-rail runs (never under 3 samples)... */
export const CLIPPING_MIN_SECONDS = 0.0005;
/** ...within a sliding clipping window of 2 ms, so repeated short flat tops count together. */
export const CLIPPING_WINDOW_SECONDS = 0.002;
/** Clipping merge gap: affected windows up to 20 ms apart (one cycle at 50 Hz) are one event. */
export const CLIPPING_MERGE_GAP_SECONDS = 0.02;
/** Clipping severity: medium from 5 ms of near-rail samples in an event, high from 50 ms. */
export const CLIPPING_SEVERITY_SECONDS = { medium: 0.005, high: 0.05 };

export interface ClippingFinding extends Finding {
  category: "clipping";
  channel: number;
  evidence: {
    /** Absolute linear peak; 1 is the rail, and float sources can exceed it. */
    peak: number;
    peakDbfs: number;
    /** Samples at or above CLIPPING_LEVEL inside the interval. */
    clippedSamples: number;
    durationMs: number;
    rail: "positive" | "negative" | "both";
  };
}

/** A range of samples, end exclusive. */
interface Span {
  start: number;
  end: number;
}

/**
 * Finds clipping in a whole buffer (one equal-length array per channel): one finding per channel per
 * event, ordered by start time and then channel.
 */
export function detectClipping(
  channels: readonly Float32Array[],
  sampleRate: number,
  context: ScanContext = {},
): ClippingFinding[] {
  if (!(sampleRate > 0)) throw new RangeError(`sampleRate must be positive, got ${sampleRate}`);
  return channels
    .flatMap((samples, channel) =>
      clippedSpans(samples, sampleRate).map((span) => toFinding(samples, sampleRate, channel, span, context)),
    )
    .sort((a, b) => a.timebase.startSample - b.timebase.startSample || a.channel - b.channel);
}

/** The merged clipping events of one channel, each from its first near-rail run to its last. */
function clippedSpans(samples: Float32Array, sampleRate: number): Span[] {
  const needed = Math.max(CLIPPING_MIN_RUN_SAMPLES, Math.ceil(sampleRate * CLIPPING_MIN_SECONDS));
  const window = Math.max(needed, Math.round(sampleRate * CLIPPING_WINDOW_SECONDS));
  const gap = Math.round(sampleRate * CLIPPING_MERGE_GAP_SECONDS);
  const spans: Span[] = [];
  const recent: Span[] = []; // Runs that reach into the window ending at the latest run.

  let start = 0;
  let rail = 0; // 1 or -1 while in a near-rail run, 0 otherwise.
  // One step past the end closes a run that reaches it.
  for (let i = 0; i <= samples.length; i++) {
    const v = samples[i] ?? 0;
    const next = v >= CLIPPING_LEVEL ? 1 : v <= -CLIPPING_LEVEL ? -1 : 0;
    if (next === rail) continue;
    if (rail !== 0 && i - start >= CLIPPING_MIN_RUN_SAMPLES) {
      // The fullest window always ends where a run ends, so this is the only place to look.
      const from = i - window;
      recent.push({ start, end: i });
      while (recent[0]!.end <= from) recent.shift();
      const nearRail = recent.reduce((sum, run) => sum + run.end - Math.max(run.start, from), 0);
      if (nearRail >= needed) {
        const first = recent[0]!.start;
        let last = spans.at(-1);
        // This window can start before earlier events end, or just after them: absorb those.
        let begin = first;
        while (last && first - last.end <= gap) {
          begin = Math.min(begin, last.start);
          spans.pop();
          last = spans.at(-1);
        }
        spans.push({ start: begin, end: i });
      }
    }
    start = i;
    rail = next;
  }
  return spans;
}

function toFinding(
  samples: Float32Array,
  sampleRate: number,
  channel: number,
  { start, end }: Span,
  { sourceRevision, editRevision }: ScanContext,
): ClippingFinding {
  let peak = 0;
  let positive = 0;
  let negative = 0;
  for (let i = start; i < end; i++) {
    const v = samples[i]!;
    peak = Math.max(peak, Math.abs(v));
    if (v >= CLIPPING_LEVEL) positive++;
    else if (v <= -CLIPPING_LEVEL) negative++;
  }
  const clippedSamples = positive + negative;
  const clippedSeconds = clippedSamples / sampleRate;
  const severity: FindingSeverity =
    clippedSeconds >= CLIPPING_SEVERITY_SECONDS.high
      ? "high"
      : clippedSeconds >= CLIPPING_SEVERITY_SECONDS.medium
        ? "medium"
        : "low";
  return {
    id: findingId("clipping", channel, start, end),
    category: "clipping",
    severity,
    interval: { startSeconds: start / sampleRate, endSeconds: end / sampleRate },
    timebase: { sampleRate, startSample: start, endSample: end },
    channel,
    evidence: {
      peak,
      peakDbfs: 20 * Math.log10(peak),
      clippedSamples,
      durationMs: ((end - start) / sampleRate) * 1000,
      rail: positive && negative ? "both" : positive ? "positive" : "negative",
    },
    ...(sourceRevision !== undefined && { sourceRevision }),
    ...(editRevision !== undefined && { editRevision }),
  };
}
