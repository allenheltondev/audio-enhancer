// The punch-roll render plan: the pure plan the export worker renders when a project replaces
// stretches of the recording with re-recorded takes.
//
// A project is the source recording (raw or enhanced) plus edits: cuts (ranges of the source
// removed), inserts (silence added at a point of the source) and replacements (a take, trimmed,
// gained and faded, substituted for an interval of the source). planReplacementRender turns
// those into an ordered list of output segments — source audio, take audio and silence — with
// sample-accurate output positions, plus the export's identity and the tolerance a decoded
// file's duration is checked against. It is pure and never throws: unusable input comes back
// as a refusal, so the editor can show why an export cannot run.
//
// Timelines. Every segment carries a span on the timeline of the media it reads
// (sourceStartSeconds / sourceEndSeconds) and on the output timeline (outputStartSeconds /
// outputEndSeconds, and the same span in frames: round(seconds * sampleRate)). For a source
// segment the source span is a kept range of the recording; for a take segment it is the
// trimmed range of the take's own media (takeId says which file that is), so a segment is all
// the worker needs to render it; for a silence segment it is the point of the recording the
// silence was added at (start == end). Output spans are contiguous: each segment starts where
// the previous one ended, in seconds and in frames.
//
// Edit rules, matching the transcript editor's (web/src/transcript/cuts.ts):
// - Cuts remove source. Overlapping cuts merge, and cuts are clamped to the recording.
// - An insert adds its silence at its source point, before the audio at that point. One
//   strictly inside removed audio (a cut or a replaced interval) is dropped; one at an edge —
//   or within the editor's millisecond rounding slack of an edge — plays at that edge, so at
//   a cut it plays at the join. An insert past either end of the recording plays at that end.
// - A replacement substitutes its trimmed take for its original interval. The take plays at
//   its own length, so when that differs from the interval it replaces, everything after
//   shifts by the difference.
// - gain is linear, 10 ** (gainDb / 20), defaulting to 1; fades clamp to half the take
//   segment (and to zero at the bottom).
//
// Identity covers duration, sample rate, format, source, the cuts and inserts as given, and
// every replacement's id, take, original interval, trim, gain and fades: any change to those
// changes the string, so an export made from different edits never matches. channels is
// accepted for the worker but does not affect the plan or the identity.
//
// Refusals: missing take media or a trim outside the take -> "failed-media"; overlapping
// replacements or a replacement overlapping a cut -> "overlap"; anything else unusable
// (non-positive duration or sample rate, a replacement outside the recording, malformed
// numbers) -> "invalid-input".

export type RenderFormat = "wav" | "mp3";
export type RenderSource = "raw" | "enhanced";

/** A removed range of the source recording, in seconds. */
export interface RenderCut {
  start: number;
  end: number;
}

/** Silence added at a point of the source recording, in seconds. */
export interface RenderInsert {
  at: number;
  duration: number;
}

/** One punch-roll replacement: a take substituted for an interval of the source recording. */
export interface Replacement {
  id: string;
  /** The take's media. Missing means there is nothing to render. */
  takeId?: string;
  /** The take media's length in seconds; the trim must lie inside it. */
  takeDurationSeconds?: number;
  /** The interval of the source recording this replacement substitutes for. */
  original: { start: number; end: number };
  /** The range of the take's media that plays, in seconds of the take. */
  trim: { start: number; end: number };
  /** Gain in decibels; the segment's linear gain is 10 ** (gainDb / 20), 1 when absent. */
  gainDb?: number;
  fadeInSeconds?: number;
  fadeOutSeconds?: number;
}

export interface ReplacementRenderInput {
  /** The source recording's length in seconds. */
  durationSeconds: number;
  sampleRate: number;
  /** Accepted for the worker; the plan does not depend on the channel count. */
  channels?: number;
  format: RenderFormat;
  source: RenderSource;
  cuts?: RenderCut[];
  inserts?: RenderInsert[];
  replacements?: Replacement[];
}

export interface RenderSegment {
  kind: "source" | "take" | "silence";
  /** Present on take segments: the media to read. */
  takeId?: string;
  /** Present on take segments: the replacement this segment renders. */
  replacementId?: string;
  /**
   * Where the segment's audio comes from, in seconds: a range of the source recording for
   * "source", a range of the take's media for "take", the insert point (start == end) for
   * "silence".
   */
  sourceStartSeconds: number;
  sourceEndSeconds: number;
  outputStartSeconds: number;
  outputEndSeconds: number;
  /** The output span in frames: round(seconds * sampleRate). Contiguous with the next segment. */
  outputStartFrame: number;
  outputEndFrame: number;
  /** Linear gain; 1 except on take segments with a gainDb. */
  gain: number;
  fadeInSeconds: number;
  fadeOutSeconds: number;
}

export interface ReplacementRenderPlan {
  ok: true;
  segments: RenderSegment[];
  outputDurationSeconds: number;
  outputFrames: number;
  identity: string;
  format: RenderFormat;
  source: RenderSource;
  /**
   * How far a decoded file's duration may sit from the planned one: one frame for WAV, codec
   * padding for MP3. The planned duration itself is format-independent.
   */
  durationToleranceSeconds: number;
}

export type RenderRefusalReason = "failed-media" | "overlap" | "invalid-input";

export interface ReplacementRenderRefusal {
  ok: false;
  reason: RenderRefusalReason;
  message: string;
}

export type ReplacementRenderResult = ReplacementRenderPlan | ReplacementRenderRefusal;

/** Slack for times that went through the editor's millisecond rounding, as in web/src/transcript/cuts.ts. */
const EPSILON = 0.0005;

/** MP3 frames carry codec padding, so a decoded MP3 gets a looser duration tolerance than a WAV. */
const MP3_DURATION_TOLERANCE_SECONDS = 0.05;

/** A replacement that passed validation, with its render parameters resolved. */
interface CheckedReplacement {
  id: string;
  takeId: string;
  original: { start: number; end: number };
  trim: { start: number; end: number };
  gain: number;
  fadeInSeconds: number;
  fadeOutSeconds: number;
}

/**
 * The plan for rendering a project's edited audio, or a refusal saying why it cannot be
 * rendered. Never throws.
 */
export function planReplacementRender(input: ReplacementRenderInput): ReplacementRenderResult {
  try {
    return plan(input);
  } catch (error) {
    // Malformed input is a refusal, whatever shape it arrived in.
    return refuse(
      "invalid-input",
      `The render could not be planned: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function refuse(reason: RenderRefusalReason, message: string): ReplacementRenderRefusal {
  return { ok: false, reason, message };
}

function plan(input: ReplacementRenderInput): ReplacementRenderResult {
  const duration = input.durationSeconds;
  const rate = input.sampleRate;
  if (!Number.isFinite(duration) || duration <= 0) {
    return refuse("invalid-input", "The recording's duration must be a positive number of seconds.");
  }
  if (!Number.isFinite(rate) || rate <= 0) {
    return refuse("invalid-input", "The sample rate must be a positive number.");
  }
  if (input.format !== "wav" && input.format !== "mp3") {
    return refuse("invalid-input", `Unknown export format: ${JSON.stringify(input.format)}.`);
  }
  if (input.source !== "raw" && input.source !== "enhanced") {
    return refuse("invalid-input", `Unknown export source: ${JSON.stringify(input.source)}.`);
  }

  // Cuts: clamped to the recording, empty ones dropped, sorted, overlaps merged (as the editor
  // saves them).
  for (const cut of input.cuts ?? []) {
    if (!Number.isFinite(cut.start) || !Number.isFinite(cut.end)) {
      return refuse("invalid-input", "A cut has a time that is not a finite number.");
    }
  }
  const cuts: RenderCut[] = [];
  for (const cut of [...(input.cuts ?? [])].sort((a, b) => a.start - b.start)) {
    const start = Math.min(Math.max(cut.start, 0), duration);
    const end = Math.min(Math.max(cut.end, 0), duration);
    if (end <= start) continue;
    const last = cuts[cuts.length - 1];
    if (last && start <= last.end) last.end = Math.max(last.end, end);
    else cuts.push({ start, end });
  }

  // Replacements: each validated, then checked against each other and the cuts.
  const replacements: CheckedReplacement[] = [];
  for (const replacement of input.replacements ?? []) {
    const label = typeof replacement.id === "string" && replacement.id ? `"${replacement.id}"` : "without an id";
    if (typeof replacement.id !== "string" || !replacement.id) {
      return refuse("invalid-input", "A replacement has no id.");
    }
    const original = replacement.original;
    const trim = replacement.trim;
    if (!original || !trim) {
      return refuse("invalid-input", `Replacement ${label} is missing its original interval or its trim.`);
    }
    if (
      !Number.isFinite(original.start) || !Number.isFinite(original.end) ||
      original.start < 0 || original.end > duration || original.end <= original.start
    ) {
      return refuse("invalid-input", `Replacement ${label} lies outside the recording.`);
    }
    const takeDuration = replacement.takeDurationSeconds;
    if (typeof replacement.takeId !== "string" || !replacement.takeId ||
      takeDuration === undefined || !Number.isFinite(takeDuration) || takeDuration <= 0) {
      return refuse("failed-media", `Replacement ${label} has no take media to render.`);
    }
    if (
      !Number.isFinite(trim.start) || !Number.isFinite(trim.end) ||
      trim.start < 0 || trim.end > takeDuration || trim.end <= trim.start
    ) {
      return refuse("failed-media", `Replacement ${label}'s trim lies outside its take.`);
    }
    for (const [name, value] of [
      ["gainDb", replacement.gainDb],
      ["fadeInSeconds", replacement.fadeInSeconds],
      ["fadeOutSeconds", replacement.fadeOutSeconds],
    ] as const) {
      if (value !== undefined && !Number.isFinite(value)) {
        return refuse("invalid-input", `Replacement ${label} has a ${name} that is not a finite number.`);
      }
    }
    const takeSeconds = trim.end - trim.start;
    replacements.push({
      id: replacement.id,
      takeId: replacement.takeId,
      original: { start: original.start, end: original.end },
      trim: { start: trim.start, end: trim.end },
      gain: 10 ** ((replacement.gainDb ?? 0) / 20),
      fadeInSeconds: clampFade(replacement.fadeInSeconds, takeSeconds),
      fadeOutSeconds: clampFade(replacement.fadeOutSeconds, takeSeconds),
    });
  }

  // Overlaps: replacements against each other and against cuts. Intervals that only touch at
  // an edge do not overlap.
  const byStart = [...replacements].sort((a, b) => a.original.start - b.original.start);
  for (let i = 0; i < byStart.length; i++) {
    const a = byStart[i]!;
    for (let j = i + 1; j < byStart.length; j++) {
      const b = byStart[j]!;
      if (overlaps(a.original, b.original)) {
        return refuse("overlap", `Replacements "${a.id}" and "${b.id}" overlap.`);
      }
    }
    for (const cut of cuts) {
      if (overlaps(a.original, cut)) {
        return refuse("overlap", `Replacement "${a.id}" overlaps a cut.`);
      }
    }
  }

  // Inserts: silence at a point of the source. One strictly inside removed audio is dropped;
  // one within the rounding slack of an edge is treated as sitting at that edge.
  const removed = [
    ...cuts.map((cut) => ({ start: cut.start, end: cut.end })),
    ...byStart.map((replacement) => replacement.original),
  ].sort((a, b) => a.start - b.start);
  const inserts: RenderInsert[] = [];
  for (const insert of input.inserts ?? []) {
    if (!Number.isFinite(insert.at) || !Number.isFinite(insert.duration)) {
      return refuse("invalid-input", "An insert has a time that is not a finite number.");
    }
    if (insert.duration <= 0) continue; // no silence to add, as the export worker already drops these
    let at = Math.min(Math.max(insert.at, 0), duration);
    let dropped = false;
    for (const range of removed) {
      if (at > range.start + EPSILON && at < range.end - EPSILON) { dropped = true; break; }
      if (at > range.start && at < range.end) {
        // Within the slack of an edge: snap to the nearer edge, so it plays there.
        at = at - range.start <= range.end - at ? range.start : range.end;
        break;
      }
    }
    if (!dropped) inserts.push({ at, duration: insert.duration });
  }
  inserts.sort((a, b) => a.at - b.at);

  // The walk: events in source order, an insert before a cut or replacement at the same point
  // (an insert at a cut's start plays first, as in the editor).
  type Event =
    | { kind: "insert"; at: number; duration: number }
    | { kind: "cut"; start: number; end: number }
    | { kind: "take"; start: number; end: number; replacement: CheckedReplacement };
  const events: Event[] = [
    ...inserts.map((insert): Event => ({ kind: "insert", at: insert.at, duration: insert.duration })),
    ...cuts.map((cut): Event => ({ kind: "cut", start: cut.start, end: cut.end })),
    ...byStart.map((replacement): Event => ({
      kind: "take", start: replacement.original.start, end: replacement.original.end, replacement,
    })),
  ];
  const position = (event: Event) => (event.kind === "insert" ? event.at : event.start);
  events.sort((a, b) => position(a) - position(b) || (a.kind === "insert" ? 0 : 1) - (b.kind === "insert" ? 0 : 1));

  const segments: RenderSegment[] = [];
  let source = 0; // source time reached
  let output = 0; // output time reached
  const emit = (
    base: Pick<RenderSegment, "kind" | "sourceStartSeconds" | "sourceEndSeconds" | "gain" | "fadeInSeconds" | "fadeOutSeconds"> & {
      takeId?: string;
      replacementId?: string;
    },
    seconds: number,
  ) => {
    const start = output;
    const end = start + seconds;
    segments.push({
      ...base,
      outputStartSeconds: start,
      outputEndSeconds: end,
      outputStartFrame: Math.round(start * rate),
      outputEndFrame: Math.round(end * rate),
    });
    output = end;
  };

  for (const event of events) {
    const at = position(event);
    if (at > source) {
      emit({ kind: "source", sourceStartSeconds: source, sourceEndSeconds: at, gain: 1, fadeInSeconds: 0, fadeOutSeconds: 0 }, at - source);
      source = at;
    }
    if (event.kind === "insert") {
      emit({ kind: "silence", sourceStartSeconds: event.at, sourceEndSeconds: event.at, gain: 1, fadeInSeconds: 0, fadeOutSeconds: 0 }, event.duration);
    } else if (event.kind === "cut") {
      source = Math.max(source, event.end);
    } else {
      const { replacement } = event;
      emit({
        kind: "take",
        takeId: replacement.takeId,
        replacementId: replacement.id,
        sourceStartSeconds: replacement.trim.start,
        sourceEndSeconds: replacement.trim.end,
        gain: replacement.gain,
        fadeInSeconds: replacement.fadeInSeconds,
        fadeOutSeconds: replacement.fadeOutSeconds,
      }, replacement.trim.end - replacement.trim.start);
      source = Math.max(source, event.end);
    }
  }
  if (source < duration) {
    emit({ kind: "source", sourceStartSeconds: source, sourceEndSeconds: duration, gain: 1, fadeInSeconds: 0, fadeOutSeconds: 0 }, duration - source);
  }

  // The export's identity: a deterministic string over every input that changes the render.
  const identity = JSON.stringify({
    durationSeconds: input.durationSeconds,
    sampleRate: input.sampleRate,
    format: input.format,
    source: input.source,
    cuts: (input.cuts ?? []).map((cut) => [cut.start, cut.end]),
    inserts: (input.inserts ?? []).map((insert) => [insert.at, insert.duration]),
    replacements: (input.replacements ?? []).map((replacement) => ({
      id: replacement.id,
      takeId: replacement.takeId ?? null,
      takeDurationSeconds: replacement.takeDurationSeconds ?? null,
      original: [replacement.original.start, replacement.original.end],
      trim: [replacement.trim.start, replacement.trim.end],
      gainDb: replacement.gainDb ?? null,
      fadeInSeconds: replacement.fadeInSeconds ?? null,
      fadeOutSeconds: replacement.fadeOutSeconds ?? null,
    })),
  });

  return {
    ok: true,
    segments,
    outputDurationSeconds: output,
    outputFrames: Math.round(output * rate),
    identity,
    format: input.format,
    source: input.source,
    durationToleranceSeconds: input.format === "mp3" ? MP3_DURATION_TOLERANCE_SECONDS : 1 / rate,
  };
}

/** Whether two spans share any audio; intervals that only touch at an edge do not overlap. */
function overlaps(a: { start: number; end: number }, b: { start: number; end: number }): boolean {
  return Math.max(a.start, b.start) < Math.min(a.end, b.end);
}

/** A fade clamped to half the segment it plays over (and to zero at the bottom). */
function clampFade(requested: number | undefined, segmentSeconds: number): number {
  return Math.min(Math.max(requested ?? 0, 0), segmentSeconds / 2);
}
