// The checks a scan runs. Each is an entry in CHECKS; the runner, the panel and the retry of failed
// checks take whatever is listed here. Unit tested in checks.test.ts.
//
// A check looks at the recording as it plays with the edits: what a cut removed is not a problem, and
// what is left on either side of a cut is heard together. Times in findings are those of the original
// audio, like everywhere in the editor.
import type { Cut } from "../api/types";
import { LONG_PAUSE } from "../transcript/cuts";
import type { ChunkAudio } from "./chunks";
import type { CheckContext, Finding } from "./runner";

/** What a check examines: the source that was selected and the edits as they were when the scan started. */
export interface Recording {
  /** What the edits remove, sorted. */
  cuts: readonly Cut[];
  /** Hands `visit` the source's audio, cuts included, one chunk of the scan at a time. */
  read(ctx: CheckContext, visit: (audio: ChunkAudio) => void): Promise<void>;
}

export interface RecordingCheck {
  id: string;
  /** What it looks for, as the panel says it: "check for long silences". */
  label: string;
  run(ctx: CheckContext, recording: Recording): Promise<Finding[]>;
}

export const CHECKS: readonly RecordingCheck[] = [
  {
    id: "silence",
    label: "long silences",
    async run(ctx, recording) {
      const finder = new SilenceFinder(recording.cuts);
      await recording.read(ctx, (audio) => finder.push(audio));
      return finder.end();
    },
  },
];

/** How the results name each finding category. A category that is not here is shown by its own name. */
export const CATEGORY_LABEL: Readonly<Record<string, string>> = { silence: "Long silence" };

/** Audio that swings no further than this either way (about -50 dBFS) counts as silent. */
export const SILENCE_LEVEL = 0.003;
/** The audio is judged in steps of this many seconds. */
const STEP_SECONDS = 0.01;
/** Slack for adding up steps. */
const EPSILON = 1e-6;

/**
 * Finds stretches where nothing is heard for longer than a long pause (LONG_PAUSE). Fed the recording's
 * audio in order through push(), then end(). Silence a cut removed does not count, so a pause that was
 * already shortened is not reported. Added pauses do not count either: they are there on purpose.
 */
export class SilenceFinder {
  private readonly findings: Finding[] = [];
  /** The silence being listened to: where it started and ended so far, and how much of it plays. */
  private silence?: { start: number; end: number; heard: number };
  /** The first cut that ends after the current position. */
  private cut = 0;

  constructor(private readonly cuts: readonly Cut[]) {}

  push({ chunk, sampleRate, channels }: ChunkAudio): void {
    const samples = channels[0]?.length ?? 0;
    const step = Math.max(1, Math.round(sampleRate * STEP_SECONDS));
    for (let from = 0; from < samples; from += step) {
      const to = Math.min(samples, from + step);
      const start = chunk.startSeconds + from / sampleRate;
      const end = chunk.startSeconds + to / sampleRate;
      const middle = (start + end) / 2;
      while (this.cut < this.cuts.length && this.cuts[this.cut]!.end <= middle) this.cut++;
      if (this.cut < this.cuts.length && this.cuts[this.cut]!.start <= middle) continue; // removed
      if (channels.every((channel) => isSilent(channel, from, to))) {
        this.silence ??= { start, end, heard: 0 };
        this.silence.end = end;
        this.silence.heard += end - start;
      } else {
        this.close();
      }
    }
  }

  end(): Finding[] {
    this.close();
    return this.findings;
  }

  private close(): void {
    const silence = this.silence;
    this.silence = undefined;
    if (silence && silence.heard > LONG_PAUSE + EPSILON) {
      this.findings.push({ category: "silence", startSeconds: ms(silence.start), endSeconds: ms(silence.end) });
    }
  }
}

const ms = (seconds: number) => Math.round(seconds * 1000) / 1000;

/** Whether samples [from, to) hardly move. Measured peak to peak, so a constant offset does not read as sound. */
function isSilent(samples: Float32Array, from: number, to: number): boolean {
  let low = Infinity;
  let high = -Infinity;
  for (let i = from; i < to; i++) {
    const x = samples[i]!;
    if (x < low) low = x;
    if (x > high) high = x;
    if (high - low > 2 * SILENCE_LEVEL) return false;
  }
  return true;
}
