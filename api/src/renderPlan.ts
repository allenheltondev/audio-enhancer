// The plan of an export: which audio plays, in order, and at which frame of the output. The export worker
// renders it (render.ts) and times captions by it (captions.ts); the web app reads the same plan, through
// web/src/punchroll/renderPlan.ts, to say what an export will hold. So this file is pure and imports
// nothing that exists on only one side.
//
// The recording is the timeline every edit sits on. A cut takes audio out of it; an insert adds silence at
// a point of it; a replacement plays the trimmed part of a take in place of a stretch of it. A take is
// rarely exactly as long as what it replaces, so everything after it moves.
//
// Edits that cannot be rendered are refused, with a reason and a message for the user, and never thrown:
// a file that quietly kept the old reading of a passage would be worse than no file.

import { EPSILON, replacementInputs, type Cut, type Insert, type Replacement } from "./edits.js";

export interface PlannedReplacement extends Replacement {
  /** Length of the selected take's audio. Missing when there is no audio to play. */
  takeDurationSeconds?: number;
}

export interface RenderPlanInput {
  /** The recording's length and format. */
  durationSeconds: number;
  sampleRate: number;
  channels?: number;
  format: "wav" | "mp3";
  source: "raw" | "enhanced";
  cuts?: readonly Cut[];
  inserts?: readonly Insert[];
  replacements?: readonly PlannedReplacement[];
}

/** A stretch of output that comes from one place. Each starts at the frame the one before it ends at. */
export interface RenderSegment {
  kind: "source" | "take" | "silence";
  /** On a take: which one, and the replacement it plays for. */
  takeId?: string;
  replacementId?: string;
  /** Where the audio is in the recording or, on a take, in the take. On a silence both are the point it was added at. */
  sourceStartSeconds: number;
  sourceEndSeconds: number;
  outputStartSeconds: number;
  outputEndSeconds: number;
  outputStartFrame: number;
  outputEndFrame: number;
  /** Linear. */
  gain: number;
  fadeInSeconds: number;
  fadeOutSeconds: number;
}

export interface RenderPlan {
  ok: true;
  segments: RenderSegment[];
  outputDurationSeconds: number;
  outputFrames: number;
  /** Everything that shapes the file, as text: two plans with the same identity render the same audio. */
  identity: string;
  format: RenderPlanInput["format"];
  source: RenderPlanInput["source"];
  /** How far the length of the decoded file may be from the plan's. */
  durationToleranceSeconds: number;
}

/**
 * - failed-media: a selected take is missing, cannot be played, or is shorter than the part of it chosen.
 * - overlap: two replacements, or a replacement and a cut, want the same audio.
 * - outside-recording: a replacement is for audio the recording does not have.
 * - invalid: the recording has no length, or an edit is not made of usable numbers.
 */
export type RefusalReason = "failed-media" | "overlap" | "outside-recording" | "invalid";

export interface RenderRefusal {
  ok: false;
  reason: RefusalReason;
  /** For the user: what is wrong, where, and what to do about it. */
  message: string;
}

/** MP3 encoders pad the first and last frames, and decoders do not all take the padding off again. */
const MP3_TOLERANCE = 0.05;
/** Seconds are reported to the nanosecond, so sums of them do not end in floating-point noise. */
const nano = (seconds: number) => Math.round(seconds * 1e9) / 1e9;
const NANO = 1e-9;

const numbers = (...values: unknown[]) => values.every((value) => Number.isFinite(value));
const linear = (gainDb = 0) => 10 ** (gainDb / 20);
const refuse = (reason: RefusalReason, message: string): RenderRefusal => ({ ok: false, reason, message });

/** 75.42 -> "1:15.4" */
function clock(seconds: number): string {
  const tenths = Math.round(Math.max(0, seconds) * 10);
  return `${Math.floor(tenths / 600)}:${((tenths % 600) / 10).toFixed(1).padStart(4, "0")}`;
}
const span = ({ start, end }: Cut) => `${clock(start)} to ${clock(end)}`;

/** The part of the take that plays, with the slack its rounded edges are allowed taken off. */
const trimmed = ({ trim, takeDurationSeconds = 0 }: PlannedReplacement): Cut =>
  ({ start: Math.max(0, trim.start), end: Math.min(trim.end, takeDurationSeconds) });

/** What stops a take from being played, if anything. */
function takeProblem(replacement: PlannedReplacement, source: RenderPlanInput["source"]): RenderRefusal | undefined {
  const { trim, takeId, takeDurationSeconds = 0 } = replacement;
  const where = span(replacement.original);
  if (!takeId || !(takeDurationSeconds > 0)) {
    return refuse("failed-media", source === "enhanced"
      ? `The take for ${where} has no enhanced audio that can be played. Choose a take that has been enhanced, or export the original audio.`
      : `The take for ${where} is missing or cannot be played. Choose another take, or record that part again.`);
  }
  const { start, end } = trimmed(replacement);
  if (trim.start < -EPSILON || trim.end > takeDurationSeconds + EPSILON || end <= start) {
    return refuse("failed-media", `The part chosen from the take for ${where} is not inside the take, which is ${clock(takeDurationSeconds)} long. Trim it again.`);
  }
  return undefined;
}

/** What stops the edits from being rendered, if anything: first where they collide, then the takes. `replacements` are in order. */
function problemWith({ durationSeconds, source }: RenderPlanInput, cuts: readonly Cut[], replacements: readonly PlannedReplacement[]): RenderRefusal | undefined {
  let take: RenderRefusal | undefined;
  for (const [i, replacement] of replacements.entries()) {
    const { original } = replacement;
    if (original.start < -EPSILON || original.end > durationSeconds + EPSILON) {
      return refuse("outside-recording", `The re-recorded part from ${span(original)} is not inside the recording, which ends at ${clock(durationSeconds)}.`);
    }
    if (original.end <= original.start) return refuse("invalid", `The re-recorded part at ${clock(original.start)} does not replace anything.`);
    const previous = replacements[i - 1];
    if (previous && previous.original.end - original.start > EPSILON) {
      return refuse("overlap", `The re-recorded parts at ${clock(previous.original.start)} and ${clock(original.start)} overlap. Change or remove one of them.`);
    }
    if (cuts.some((cut) => Math.min(cut.end, original.end) - Math.max(cut.start, original.start) > EPSILON)) {
      return refuse("overlap", `A cut overlaps the re-recorded part from ${span(original)}. Restore what was cut there, or remove the re-recording.`);
    }
    take ??= takeProblem(replacement, source);
  }
  return take;
}

/** What is taken out of the recording, in order: the cuts, joined where they meet, and the replaced parts. */
function removals(cuts: readonly Cut[], replacements: readonly PlannedReplacement[]) {
  type Removal = Cut & { by?: PlannedReplacement };
  const removed: Removal[] = [];
  const all: Removal[] = [...cuts.map(({ start, end }) => ({ start: Math.max(0, start), end })), ...replacements.map((by) => ({ ...by.original, by }))];
  for (const next of all.sort((a, b) => a.start - b.start)) {
    const last = removed[removed.length - 1];
    if (last && !last.by && !next.by && next.start <= last.end) last.end = Math.max(last.end, next.end);
    else removed.push(next);
  }
  return removed;
}

/**
 * Plans the export of a recording with these edits: every stretch of the output in order, or why there cannot be
 * one. The lists may be in any order and are left as they are, and the same edits always give the same plan.
 */
export function planReplacementRender(input: RenderPlanInput): RenderPlan | RenderRefusal {
  if (!numbers(input?.durationSeconds, input?.sampleRate) || input.durationSeconds <= 0 || input.sampleRate <= 0) {
    return refuse("invalid", "The recording has no length or no sample rate, so there is nothing to export.");
  }
  const { durationSeconds, sampleRate, format, source } = input;
  if (!(input.cuts ?? []).every((cut) => numbers(cut?.start, cut?.end))
    || !(input.inserts ?? []).every((insert) => numbers(insert?.at, insert?.duration))
    || !(input.replacements ?? []).every((r) => numbers(r?.original?.start, r?.original?.end, r?.trim?.start, r?.trim?.end,
      linear(r?.gainDb), r?.fadeInSeconds ?? 0, r?.fadeOutSeconds ?? 0))) {
    return refuse("invalid", "An edit has a time or a level that is not a number, so it cannot be exported.");
  }
  const cuts = [...(input.cuts ?? [])].sort((a, b) => a.start - b.start);
  const inserts = [...(input.inserts ?? [])].sort((a, b) => a.at - b.at);
  const replacements = [...(input.replacements ?? [])].sort((a, b) => a.original.start - b.original.start);
  const problem = problemWith(input, cuts, replacements);
  if (problem) return problem;

  const segments: RenderSegment[] = [];
  let read = 0; // how far into the recording
  let total = 0; // how far into the output, unrounded: rounding each step would add up
  let next = 0; // the first insert not placed yet
  const add = (seconds: number, segment: Pick<RenderSegment, "kind" | "sourceStartSeconds" | "sourceEndSeconds"> & Partial<RenderSegment>) => {
    const start = nano(total);
    total += seconds;
    const end = nano(total);
    segments.push({
      gain: 1, fadeInSeconds: 0, fadeOutSeconds: 0, ...segment, outputStartSeconds: start, outputEndSeconds: end,
      outputStartFrame: Math.round(start * sampleRate), outputEndFrame: Math.round(end * sampleRate),
    });
  };
  const playRecording = (until: number) => {
    const end = Math.min(until, durationSeconds);
    if (end - read > NANO) add(end - read, { kind: "source", sourceStartSeconds: read, sourceEndSeconds: end });
    read = Math.max(read, end);
  };
  /** The recording and the silences added to it, up to and including the ones added at `until`. */
  const play = (until: number) => {
    for (; next < inserts.length && inserts[next]!.at <= until + EPSILON; next++) {
      const { at, duration } = inserts[next]!;
      playRecording(Math.min(at, until));
      if (duration > 0) add(duration, { kind: "silence", sourceStartSeconds: read, sourceEndSeconds: read });
    }
    playRecording(until);
  };

  for (const { start, end, by } of removals(cuts.filter((cut) => cut.end > cut.start && cut.start < durationSeconds), replacements)) {
    play(start);
    while (next < inserts.length && inserts[next]!.at < end - EPSILON) next++; // strictly inside what is gone: gone with it
    if (by) {
      const part = trimmed(by);
      const seconds = part.end - part.start;
      const fade = (length = 0) => Math.min(Math.max(0, length), seconds / 2);
      add(seconds, {
        kind: "take", takeId: by.takeId, replacementId: by.id, sourceStartSeconds: part.start, sourceEndSeconds: part.end,
        gain: linear(by.gainDb), fadeInSeconds: fade(by.fadeInSeconds), fadeOutSeconds: fade(by.fadeOutSeconds),
      });
    }
    read = Math.max(read, end);
  }
  play(Infinity); // silences added past the end play there, as they always have

  const outputDurationSeconds = nano(total);
  return {
    ok: true, segments, outputDurationSeconds, outputFrames: Math.round(outputDurationSeconds * sampleRate),
    identity: JSON.stringify([durationSeconds, sampleRate, input.channels ?? null, format, source,
      cuts.map((cut) => [cut.start, cut.end]), inserts.map((insert) => [insert.at, insert.duration]),
      replacementInputs(replacements), replacements.map((replacement) => replacement.takeDurationSeconds)]),
    format, source, durationToleranceSeconds: format === "mp3" ? MP3_TOLERANCE : 1 / sampleRate,
  };
}

/**
 * Where the recording from `start` to `end` plays in the output: from the first moment of it that is left to the
 * last. Undefined when nothing of it is, because it was cut or a take plays in its place.
 */
export function outputSpan({ segments }: Pick<RenderPlan, "segments">, start: number, end: number): Cut | undefined {
  let heard: Cut | undefined;
  for (const segment of segments) {
    if (segment.kind !== "source") continue;
    const from = Math.max(start, segment.sourceStartSeconds);
    const to = Math.min(end, segment.sourceEndSeconds);
    // Something too short to measure a part of is in the segment or it is not.
    const plays = end - start > EPSILON ? to - from > EPSILON : start >= segment.sourceStartSeconds && start < segment.sourceEndSeconds;
    if (!plays) continue;
    const shift = segment.outputStartSeconds - segment.sourceStartSeconds;
    heard = { start: heard?.start ?? from + shift, end: to + shift };
  }
  return heard;
}

/** A compressed file can claim to last this much longer than it decodes to: its encoder padded both ends. */
const LENGTH_SLACK = 0.1;

/**
 * `range` of some audio, brought back to the audio's end if it runs a little past it. Ranges are chosen in the
 * browser, by the length a file claims, so one that goes "to the end" can miss the real one. A range that runs
 * further past it is returned as it is, for the plan to refuse.
 */
export function fitRange({ start, end }: Cut, durationSeconds: number): Cut {
  return { start, end: end > durationSeconds && end - durationSeconds <= LENGTH_SLACK ? durationSeconds : end };
}
