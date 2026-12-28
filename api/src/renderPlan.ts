// The plan of an export: which stretch of which audio plays when, to the sample. Pure: no ffmpeg, no files.
//
// An export plays the recording without its cuts, with its added pauses, and with each re-recorded passage
// ("punch and roll") replaced by the part of a take chosen for it. The take can be longer or shorter than what
// it replaces, and everything after it moves. The export worker renders this plan (render.ts) and times the
// captions by it (captions.ts); the web app asks it whether the edits can be exported as they are
// (web/src/punchroll/renderPlan.ts exports this file). One plan for both, so they cannot disagree.
//
// Times are in seconds. Output times are added up exactly and each is rounded to a sample on its own, so
// however many edits there are, no join is more than half a sample from where it belongs.

/** Slack for times that went through rounding to the millisecond, as in edits.ts. */
const EPSILON = 0.0005;
/** How far off the length of a decoded MP3 can be: the codec pads its first and last frames. */
const MP3_TOLERANCE_SECONDS = 0.05;
/** How far browsers and ffmpeg can disagree about where compressed audio ends: a few codec frames. */
export const END_SLACK_SECONDS = 0.1;

export interface Interval { start: number; end: number }

/** A word of a take, in the take's own time. */
export interface TakeWord { text: string; start: number; end: number }

/** A passage of the recording that was recorded again: part of a take plays in its place. */
export interface Replacement {
  id: string;
  /** The take chosen for it. */
  takeId?: string;
  /** How long that take's audio is. Missing when there is none to play: not uploaded, deleted or unreadable. */
  takeDurationSeconds?: number;
  /** What it replaces, in the recording's time. */
  original: Interval;
  /** The part of the take that plays, in the take's time. */
  trim: Interval;
  /** Default 0: as recorded. */
  gainDb?: number;
  /** Default 0. Each is at most half of what plays. */
  fadeInSeconds?: number;
  fadeOutSeconds?: number;
  /** What the take says, for the captions. The plan has no use for it. */
  takeWords?: TakeWord[];
}

export interface RenderPlanInput {
  /** The recording as decoded: how long it is, its sample rate and the channels exported. */
  durationSeconds: number;
  sampleRate: number;
  channels?: number;
  format: "wav" | "mp3";
  source: "raw" | "enhanced";
  cuts?: readonly Interval[];
  inserts?: readonly { at: number; duration: number }[];
  replacements?: readonly Replacement[];
}

/** A stretch of the output and what plays in it. */
export interface PlanSegment {
  kind: "source" | "take" | "silence";
  /** Only on a take. */
  takeId?: string;
  replacementId?: string;
  /** What it plays: a stretch of the recording, or of the take. A silence has no length here, only its point in the recording. */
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
  /** In output order. Each starts on the frame the one before it ended on. */
  segments: PlanSegment[];
  outputDurationSeconds: number;
  outputFrames: number;
  /** Everything the rendered file depends on, as text: any change to the edits, a take or the format changes it. */
  identity: string;
  format: RenderPlanInput["format"];
  source: RenderPlanInput["source"];
  /** How far the decoded file may be from the planned length. The planned length itself is the same for every format. */
  durationToleranceSeconds: number;
}

export interface RenderRefusal {
  ok: false;
  reason: "failed-media" | "overlap" | "out-of-bounds" | "invalid-input";
  /** For the user: which passage it is about and what to do. */
  message: string;
}

const refuse = (reason: RenderRefusal["reason"], message: string): RenderRefusal => ({ ok: false, reason, message });

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isPositive = (value: unknown): value is number => isNumber(value) && value > 0;
const isInterval = (value: unknown): value is Interval => isRecord(value) && isNumber(value.start) && isNumber(value.end);

/** 72.34 -> "1:12.3", for messages. */
function clock(seconds: number): string {
  const tenths = Math.max(0, Math.round(seconds * 10));
  return `${Math.floor(tenths / 600)}:${((tenths % 600) / 10).toFixed(1).padStart(4, "0")}`;
}
/** Adding up many edits leaves noise in the last digits of a time; a nanosecond is far below a sample. */
const tidy = (seconds: number) => Math.round(seconds * 1e9) / 1e9;
const linear = (gainDb = 0) => 10 ** (gainDb / 20);

const byOriginal = (a: Replacement, b: Replacement) => a.original.start - b.original.start || a.original.end - b.original.end;

/** What identifies each replacement in an export, in the recording's order: the passage, the take, its trim, gain and fades. */
export function replacementKeys(replacements: readonly Replacement[]): (string | number | null)[][] {
  return [...replacements].sort(byOriginal).map(({ id, takeId, original, trim, gainDb = 0, fadeInSeconds = 0, fadeOutSeconds = 0 }) =>
    [id, takeId ?? null, original.start, original.end, trim.start, trim.end, gainDb, fadeInSeconds, fadeOutSeconds]);
}

/**
 * A passage or a trim as it was meant when it runs over the end of its audio by no more than END_SLACK_SECONDS: up to
 * that end. The plan itself is exact, so whoever asks for one does this first.
 */
export function endingWithin(interval: Interval, end: number): Interval {
  return interval.start < end && interval.end > end && interval.end <= end + END_SLACK_SECONDS ? { ...interval, end } : interval;
}

const passageAt = ({ start }: Interval) => `The passage re-recorded at ${clock(start)}`;

/** Why the passages cannot be where they are, if they cannot. `passages` are in order, and `cuts` have a length. */
function misplaced(passages: readonly Replacement[], cuts: readonly Interval[], durationSeconds: number): RenderRefusal | undefined {
  for (const [i, { original }] of passages.entries()) {
    if (original.start < -EPSILON || original.end > durationSeconds + EPSILON) {
      return refuse("out-of-bounds", `${passageAt(original)} is outside the recording, which ends at ${clock(durationSeconds)}. Remove it and record it again.`);
    }
    const previous = passages[i - 1]?.original;
    if (previous && original.start < previous.end - EPSILON) {
      return refuse("overlap", `The passages re-recorded at ${clock(previous.start)} and ${clock(original.start)} overlap. Remove one of them, or move them so they only touch.`);
    }
    const cut = cuts.find(({ start, end }) => start < original.end - EPSILON && end > original.start + EPSILON);
    if (cut) {
      return refuse("overlap", `${passageAt(original)} overlaps the cut from ${clock(cut.start)} to ${clock(cut.end)}. Restore the cut, or remove the re-recorded passage.`);
    }
  }
  return undefined;
}

/** Why a passage's take cannot be played in it, if it cannot. */
function unplayable({ original, trim, takeId, takeDurationSeconds, gainDb, fadeInSeconds, fadeOutSeconds }: Replacement, sampleRate: number): RenderRefusal | undefined {
  const passage = passageAt(original);
  if (typeof takeId !== "string" || !takeId || !isPositive(takeDurationSeconds)) {
    return refuse("failed-media", `${passage} has no take that can be played. Record it again, choose another take or remove it.`);
  }
  if (!isInterval(trim) || !(Math.round((trim.end - trim.start) * sampleRate) >= 1)) {
    return refuse("failed-media", `${passage} plays nothing of its take. Set which part of the take to use.`);
  }
  if (trim.start < -EPSILON || trim.end > takeDurationSeconds + EPSILON) {
    return refuse("failed-media", `${passage} plays its take from ${clock(trim.start)} to ${clock(trim.end)}, but the take is ${clock(takeDurationSeconds)} long. Trim it again or choose another take.`);
  }
  const fades = [fadeInSeconds, fadeOutSeconds].every((fade) => fade === undefined || (typeof fade === "number" && !Number.isNaN(fade)));
  if (!fades || (gainDb !== undefined && typeof gainDb !== "number") || !Number.isFinite(linear(gainDb))) {
    return refuse("invalid-input", `${passage} has a gain or fade that is not a number.`);
  }
  return undefined;
}

/**
 * Plans an export, or says why it cannot be made. Never throws, whatever it is given.
 *
 * An added pause goes in before the audio that starts at its point, so before a take that starts there and after
 * one that ends there. One strictly inside a cut or a replaced passage has no place left and is dropped, as in the
 * editor. Passages and cuts may touch but not overlap: which of the two should win is the user's to say.
 */
export function planReplacementRender(input: RenderPlanInput): RenderPlan | RenderRefusal {
  if (!isRecord(input)) return refuse("invalid-input", "There is no recording to export.");
  const { durationSeconds, sampleRate, channels, format, source, cuts = [], inserts = [], replacements = [] } = input;
  if (!isPositive(durationSeconds)) return refuse("invalid-input", "The recording has no audio.");
  if (!isPositive(sampleRate) || (channels !== undefined && !isPositive(channels))) return refuse("invalid-input", "The recording's audio format is not known.");
  if ((format !== "wav" && format !== "mp3") || (source !== "raw" && source !== "enhanced")) {
    return refuse("invalid-input", "An export is a WAV or an MP3, of the original or the enhanced audio.");
  }
  if (!Array.isArray(cuts) || !cuts.every(isInterval)) return refuse("invalid-input", "A cut has no start and end.");
  if (!Array.isArray(inserts) || !inserts.every((insert) => isRecord(insert) && isNumber(insert.at) && isNumber(insert.duration))) {
    return refuse("invalid-input", "An added pause has no place or length.");
  }
  if (!Array.isArray(replacements) || !replacements.every((r) => isRecord(r) && isInterval(r.original) && r.original.end > r.original.start)) {
    return refuse("invalid-input", "A re-recorded passage has no start and end in the recording. Remove it and record it again.");
  }

  const removals: Interval[] = cuts.filter(({ start, end }) => end > start); // an empty cut removes nothing
  const passages: Replacement[] = [...replacements].sort(byOriginal);
  let problem = misplaced(passages, removals, durationSeconds);
  for (const passage of passages) problem ??= unplayable(passage, sampleRate);
  if (problem) return problem;

  // What does not play of the recording, in order, and what plays instead.
  const gaps = [
    ...removals.map(({ start, end }) => ({ start, end, passage: undefined })),
    ...passages.map((passage) => ({ ...passage.original, passage })),
  ].sort((a, b) => a.start - b.start);
  const pauses = inserts
    .filter(({ at, duration }) => duration > 0 && !gaps.some(({ start, end }) => at > start + EPSILON && at < end - EPSILON))
    .map(({ at, duration }) => ({ at: Math.min(Math.max(at, 0), durationSeconds), duration }))
    .sort((a, b) => a.at - b.at);

  const segments: PlanSegment[] = [];
  let output = 0; // seconds written
  let position = 0; // where in the recording that is
  let paused = 0; // pauses written

  /** Adds `length` seconds to the output. A sliver too short to have a sample of its own only moves the time on. */
  const add = (length: number, what: Omit<PlanSegment, "outputStartSeconds" | "outputEndSeconds" | "outputStartFrame" | "outputEndFrame">) => {
    const outputStartSeconds = tidy(output);
    output += length;
    const outputEndSeconds = tidy(output);
    const outputStartFrame = Math.round(outputStartSeconds * sampleRate);
    const outputEndFrame = Math.round(outputEndSeconds * sampleRate);
    if (outputEndFrame > outputStartFrame) segments.push({ ...what, outputStartSeconds, outputEndSeconds, outputStartFrame, outputEndFrame });
  };
  const asIs = { gain: 1, fadeInSeconds: 0, fadeOutSeconds: 0 };
  const pauseAt = (time: number) => {
    for (let pause = pauses[paused]; pause && pause.at <= time + EPSILON; pause = pauses[++paused]) {
      add(pause.duration, { kind: "silence", sourceStartSeconds: pause.at, sourceEndSeconds: pause.at, ...asIs });
    }
  };
  /** Plays the recording from where it is to `end`, with the pauses on the way and the ones right there. */
  const playTo = (end: number) => {
    pauseAt(position);
    while (position < end) {
      const pause = pauses[paused];
      const stop = pause && pause.at < end - EPSILON ? pause.at : end;
      add(stop - position, { kind: "source", sourceStartSeconds: position, sourceEndSeconds: stop, ...asIs });
      position = stop;
      pauseAt(position);
    }
  };
  for (const { start, end, passage } of gaps) {
    playTo(Math.min(start, durationSeconds));
    if (passage) {
      const from = Math.max(0, passage.trim.start);
      const to = Math.min(passage.trim.end, passage.takeDurationSeconds!);
      const fade = (seconds = 0) => Math.min(Math.max(0, seconds), (to - from) / 2);
      add(to - from, {
        kind: "take", takeId: passage.takeId, replacementId: passage.id, sourceStartSeconds: from, sourceEndSeconds: to,
        gain: linear(passage.gainDb), fadeInSeconds: fade(passage.fadeInSeconds), fadeOutSeconds: fade(passage.fadeOutSeconds),
      });
    }
    position = Math.max(position, end);
  }
  playTo(durationSeconds);
  pauseAt(Infinity);

  const outputDurationSeconds = tidy(output);
  return {
    ok: true, segments, outputDurationSeconds, outputFrames: Math.round(outputDurationSeconds * sampleRate),
    identity: JSON.stringify({
      durationSeconds, sampleRate, channels: channels ?? null, format, source,
      cuts: cuts.map(({ start, end }) => [start, end]).sort((a, b) => a[0]! - b[0]! || a[1]! - b[1]!),
      inserts: inserts.map(({ at, duration }) => [at, duration]).sort((a, b) => a[0]! - b[0]! || a[1]! - b[1]!),
      replacements: replacementKeys(passages),
      takeDurations: passages.map((passage) => passage.takeDurationSeconds),
    }),
    format, source,
    durationToleranceSeconds: format === "mp3" ? MP3_TOLERANCE_SECONDS : 1 / sampleRate,
  };
}
