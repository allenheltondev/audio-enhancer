// The render plan of an export with replaced passages (punch and roll): what plays in the file, stretch by stretch.
//
// Cuts take audio out of the recording, a replacement takes a passage out and plays part of a take in its place, and
// an insert adds silence at a point of it. The rest of the recording plays as it is, moved by whatever came before.
//
// Pure TypeScript with no Node or browser APIs, because both sides use this one copy: the export worker renders the
// plan (renderFile in render.ts), and the editor asks it whether the edits can be exported before starting. The web
// app gets it through web/src/punchroll/renderPlan.ts, and its tests are there too.

import { EPSILON, activeInserts, editsDigest, type Cut, type Insert, type Replacement } from "./edits.js";

/** How far a decoded MP3 may be from its planned length: encoders pad both ends of the file. */
const MP3_TOLERANCE_SECONDS = 0.05;
/** An end that runs over by no more than this is at the end (see withTakeLengths). */
const END_SLACK_SECONDS = 0.05;

/** A replacement and how long the audio of its selected take is. Missing means there is no audio of it to play. */
export interface PlannedReplacement extends Replacement { takeDurationSeconds?: number }

export interface RenderPlanInput {
  /** Length of the recording. */
  durationSeconds: number;
  sampleRate: number;
  channels?: number;
  format: "wav" | "mp3";
  /** Which version is rendered, of the recording and of the takes. */
  source: "raw" | "enhanced";
  cuts?: readonly Cut[];
  inserts?: readonly Insert[];
  replacements?: readonly PlannedReplacement[];
}

/** One stretch of the file. Each starts where the one before it ends. */
export interface RenderSegment {
  kind: "source" | "take" | "silence";
  /** On a take: which one, and the replacement it plays for. */
  takeId?: string;
  replacementId?: string;
  /** What plays, in seconds of the recording, or on a take in seconds of the take. For silence, the point it was added at. */
  sourceStartSeconds: number;
  sourceEndSeconds: number;
  /** Where it plays in the file, and the same rounded to whole frames. */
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
  /** In the order they play. Empty when the cuts leave nothing. */
  segments: RenderSegment[];
  outputDurationSeconds: number;
  outputFrames: number;
  /** Everything that shapes the file, as one string. It ends with the editsDigest that finished exports are compared by. */
  identity: string;
  format: "wav" | "mp3";
  source: "raw" | "enhanced";
  /** How far the length of the decoded file may be from outputDurationSeconds. */
  durationToleranceSeconds: number;
}

/**
 * Why there is no plan. `failed-media`: a replacement has no take, its take has no audio, or not the part chosen.
 * `overlap`: a replaced passage meets a cut or another one. `message` is for the user.
 */
export type RefusalReason = "failed-media" | "overlap" | "outside-recording" | "invalid-input";
export interface RenderRefusal { ok: false; reason: RefusalReason; message: string }

/** 75.4 -> "1:15", 3725 -> "1:02:05", as the player shows times. */
function clock(seconds: number): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const total = Math.floor(Math.max(0, seconds));
  const minutes = Math.floor(total / 60);
  return minutes < 60 ? `${minutes}:${pad(total % 60)}` : `${Math.floor(minutes / 60)}:${pad(minutes % 60)}:${pad(total % 60)}`;
}

/**
 * A track's replacements as the plan takes them: in order, each with the length of its take's audio, for which
 * `takeLength` gives undefined when there is none.
 *
 * A passage or trim that ends a little past the end of the recording or the take is taken to end there. The upload,
 * its enhanced version and what a browser decodes of either differ in length by some milliseconds, and an edit that
 * runs to the very end of one must not be refused on another.
 */
export function withTakeLengths<R extends Replacement>(
  replacements: readonly R[], durationSeconds: number, takeLength: (replacement: R) => number | undefined,
): (R & PlannedReplacement)[] {
  const fit = (range: Cut, length: number | undefined): Cut =>
    length !== undefined && range.end > length && range.end - length <= END_SLACK_SECONDS ? { start: range.start, end: length } : range;
  return replacements.map((r) => {
    const takeDurationSeconds = takeLength(r);
    return { ...r, takeDurationSeconds, original: fit(r.original, durationSeconds), trim: fit(r.trim, takeDurationSeconds) };
  }).sort((a, b) => a.original.start - b.original.start);
}

/** A segment before it has its place in the file. */
type Part = Omit<RenderSegment, `output${string}`>;

/** Audio the recording loses at one place: a cut, or a replaced passage with the part of a take that plays there. */
interface Gap { start: number; end: number; take?: Part }

/** Plans what an export plays, or says why it cannot be rendered. Never throws: saved edits are not trusted to be valid. */
export function planReplacementRender(input: RenderPlanInput): RenderPlan | RenderRefusal {
  const { durationSeconds, sampleRate, channels, format, source } = input;
  const refuse = (reason: RefusalReason, message: string): RenderRefusal => ({ ok: false, reason, message });
  if (!(durationSeconds > 0 && sampleRate > 0 && Number.isFinite(durationSeconds * sampleRate))) {
    return refuse("invalid-input", "The length or sample rate of the recording is not known.");
  }
  const cuts = input.cuts ?? [];
  const inserts = input.inserts ?? [];
  const replacements = input.replacements ?? [];
  const numbers = [
    ...cuts.flatMap((cut) => [cut?.start, cut?.end]),
    ...inserts.flatMap((insert) => [insert?.at, insert?.duration]),
    ...replacements.flatMap((r) => [r?.original?.start, r?.original?.end, r?.trim?.start, r?.trim?.end,
      r?.gainDb ?? 0, r?.fadeInSeconds ?? 0, r?.fadeOutSeconds ?? 0]),
  ];
  if (!numbers.every((n) => Number.isFinite(n))) return refuse("invalid-input", "The saved edits have a time or level that is not a number.");

  /** Adding times up leaves noise in the last digits. A time that is a whole number of frames comes out as exactly that. */
  const tidy = (seconds: number) => {
    const frames = Math.round(seconds * sampleRate);
    return Math.abs(seconds * sampleRate - frames) < 1e-6 ? frames / sampleRate : seconds;
  };

  const gaps: Gap[] = cuts.map((cut) => ({ start: Math.max(0, cut.start), end: Math.min(durationSeconds, cut.end) }));
  for (const r of replacements) {
    const where = `the replaced passage at ${clock(r.original.start)}`;
    const start = Math.max(0, r.original.start);
    const end = Math.min(durationSeconds, r.original.end);
    if (start - r.original.start > EPSILON || r.original.end - end > EPSILON || end <= start) {
      return refuse("outside-recording", `The recording does not have ${where}.`);
    }
    if (!r.takeId) return refuse("failed-media", `No take is selected for ${where}.`);
    const length = r.takeDurationSeconds ?? 0;
    if (!(length > 0)) return refuse("failed-media", `The take for ${where} has no ${source === "enhanced" ? "enhanced " : ""}audio that can be used.`);
    const from = Math.max(0, r.trim.start);
    const to = Math.min(length, r.trim.end);
    if (from - r.trim.start > EPSILON || r.trim.end - to > EPSILON || to <= from) {
      return refuse("failed-media", `The take for ${where} does not have the part of it that was chosen.`);
    }
    const fade = (seconds = 0) => Math.min(Math.max(0, seconds), tidy(to - from) / 2);
    gaps.push({ start, end, take: {
      kind: "take", takeId: r.takeId, replacementId: r.id, sourceStartSeconds: from, sourceEndSeconds: to,
      gain: 10 ** ((r.gainDb ?? 0) / 20), fadeInSeconds: fade(r.fadeInSeconds), fadeOutSeconds: fade(r.fadeOutSeconds),
    } });
  }
  const removed = gaps.filter((gap) => gap.end > gap.start).sort((a, b) => a.start - b.start);
  const pauses = activeInserts(removed, inserts.filter((insert) => insert.duration > 0).sort((a, b) => a.at - b.at));

  const segments: RenderSegment[] = [];
  let reached = 0; // seconds of the recording dealt with
  let output = 0; // seconds of the file planned
  const frame = (seconds: number) => Math.round(seconds * sampleRate);
  const add = (part: Part, seconds = part.sourceEndSeconds - part.sourceStartSeconds) => {
    const end = tidy(output + seconds);
    if (frame(end) === frame(output)) return; // less than one frame: nothing to hear
    segments.push({ ...part, outputStartSeconds: output, outputEndSeconds: end, outputStartFrame: frame(output), outputEndFrame: frame(end) });
    output = end;
  };
  const plain = { gain: 1, fadeInSeconds: 0, fadeOutSeconds: 0 };
  const playTo = (time: number) => {
    if (time <= reached) return;
    add({ kind: "source", sourceStartSeconds: reached, sourceEndSeconds: time, ...plain });
    reached = time;
  };
  let next = 0;
  /** Adds the pauses up to `time`. The recording plays no further than `edge` for them. */
  const pauseTo = (time: number, edge: number) => {
    for (; next < pauses.length && pauses[next]!.at <= time; next++) {
      playTo(Math.min(pauses[next]!.at, edge));
      add({ kind: "silence", sourceStartSeconds: reached, sourceEndSeconds: reached, ...plain }, pauses[next]!.duration);
    }
  };

  let passage: Gap | undefined; // the last replaced passage
  for (const gap of removed) {
    // A passage may not meet anything taken out before it; a cut may meet another cut, but no passage.
    const before = gap.take ? reached : passage?.end ?? 0;
    if (before - gap.start > EPSILON) {
      return refuse("overlap", `A cut or another replacement overlaps the replaced passage at ${clock((gap.take ? gap : passage!).start)}.`);
    }
    // At the edge of a gap a pause still plays: before a take that starts there, after one that ends there.
    pauseTo(gap.start + EPSILON, gap.start);
    playTo(gap.start);
    if (gap.take) {
      add(gap.take);
      passage = gap;
    }
    reached = Math.max(reached, gap.end);
  }
  pauseTo(Infinity, durationSeconds);
  playTo(durationSeconds);

  const byStart = [...cuts].sort((a, b) => a.start - b.start);
  const byPoint = [...inserts].sort((a, b) => a.at - b.at);
  const takeLengths = [...replacements].sort((a, b) => a.original.start - b.original.start).map((r) => r.takeDurationSeconds);
  return {
    ok: true, segments, outputDurationSeconds: output, outputFrames: frame(output), format, source,
    durationToleranceSeconds: format === "wav" ? 1 / sampleRate : MP3_TOLERANCE_SECONDS,
    identity: [format, source, durationSeconds, sampleRate, channels ?? "", takeLengths.join(","), editsDigest(byStart, byPoint, replacements)].join("|"),
  };
}
