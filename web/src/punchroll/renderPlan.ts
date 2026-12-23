// Punch and roll: the pure plan for an export that substitutes re-recorded takes
// ("punches") for passages of the source recording, on top of the usual cuts and
// added pauses. The export worker renders exactly these segments, and the editor
// compares the plan's identity with the one an export recorded to tell whether that
// export still matches the project.
//
// Everything is planned on the sample grid: a time in seconds becomes a frame with
// round(seconds * sampleRate), and the seconds in the plan are frames / sampleRate.
// Segment frames are therefore exact and contiguous (each segment starts where the
// previous one ended, the first at frame 0), and the planned duration does not depend
// on the format — what a codec adds or drops (MP3's padding) is what
// durationToleranceSeconds covers.
//
// The segments, in output order:
// - "source": a stretch of the recording that plays as it is; sourceStartSeconds and
//   sourceEndSeconds are its interval in the recording.
// - "take": a replacement's trimmed take, playing in place of the replacement's
//   original interval. sourceStartSeconds and sourceEndSeconds are the trim interval
//   in the take's own media (takeId names the media, replacementId the replacement),
//   gain is the linear gain for gainDb (10 ** (gainDb / 20); 1 when absent), and the
//   fades are the replacement's, each clamped to half the segment. A take longer or
//   shorter than the interval it replaces shifts everything after it by the difference.
// - "silence": an added pause (an insert); sourceStartSeconds and sourceEndSeconds are
//   the point in the recording it was added at. An insert strictly inside removed
//   audio — a cut or a replaced interval — is dropped; one at an edge plays at the
//   join, before the take or the audio that follows. That is the cut-and-insert rule
//   of transcript/cuts.ts and the export renderer, extended to replaced intervals.
//
// Refusals, never a throw: a replacement with no take media (no takeId, or no usable
// takeDurationSeconds to check its trim against) or a trim outside its take is
// "failed-media"; replacements that overlap each other or a cut are "overlap"; a
// non-positive duration or sample rate and any malformed interval are "invalid-input";
// a replacement whose original interval lies outside the recording is "out-of-range".
// A time within half a sample of a bound is clamped to it.
//
// identity fingerprints the inputs as given — duration, sample rate, format, source,
// cuts, inserts, and every replacement's id, take, original interval, trim, gain and
// fades — so any change to them changes it. channels does not affect the plan's
// timing and is not fingerprinted. Old projects, which have no replacements, plan as
// plain source with their cuts and inserts.

export type RenderFormat = "wav" | "mp3";
export type RenderSource = "raw" | "enhanced";

/** A removed range of the source recording, in seconds (the shape api/types calls Cut). */
export interface RenderCut {
  start: number;
  end: number;
}

/** Silence added at a point of the source recording, in seconds (the shape api/types calls Insert). */
export interface RenderInsert {
  at: number;
  duration: number;
}

/** One punch: the trimmed take that plays in place of an interval of the source recording. */
export interface RenderReplacement {
  id: string;
  /** The take's media. Absent means the media is missing, and the plan refuses. */
  takeId?: string;
  /** The take media's length in seconds, to check the trim against. Absent means unknown, and the plan refuses. */
  takeDurationSeconds?: number;
  /** The interval of the source recording the take replaces, in seconds. */
  original: { start: number; end: number };
  /** The interval of the take that plays, in seconds of the take's own media. */
  trim: { start: number; end: number };
  gainDb?: number;
  fadeInSeconds?: number;
  fadeOutSeconds?: number;
}

export interface ReplacementRenderInput {
  /** The source recording's length in seconds. */
  durationSeconds: number;
  sampleRate: number;
  /** Accepted for the worker's benefit; it does not affect the plan or its identity. */
  channels?: number;
  format: RenderFormat;
  source: RenderSource;
  cuts?: RenderCut[];
  inserts?: RenderInsert[];
  replacements?: RenderReplacement[];
}

/** One stretch of the output — source audio, a take or silence — and where it lands. */
export interface RenderSegment {
  kind: "source" | "take" | "silence";
  /** Present on "take" segments: the take's media and the replacement it belongs to. */
  takeId?: string;
  replacementId?: string;
  /** The segment's interval in its source media (the recording, or the take for "take"). */
  sourceStartSeconds: number;
  sourceEndSeconds: number;
  outputStartSeconds: number;
  outputEndSeconds: number;
  outputStartFrame: number;
  outputEndFrame: number;
  /** Linear gain; 1 except on "take" segments whose replacement has a gainDb. */
  gain: number;
  fadeInSeconds: number;
  fadeOutSeconds: number;
}

export type RenderRefusalReason = "invalid-input" | "out-of-range" | "failed-media" | "overlap";

export type ReplacementRenderPlan =
  | {
      ok: true;
      segments: RenderSegment[];
      outputDurationSeconds: number;
      outputFrames: number;
      identity: string;
      format: RenderFormat;
      source: RenderSource;
      /** What a decode of the rendered file may differ by: one sample for WAV, MP3's codec padding. */
      durationToleranceSeconds: number;
    }
  | { ok: false; reason: RenderRefusalReason; message: string };

/** MP3 frames run long by the codec's padding; this is what a decode check allows. */
const MP3_TOLERANCE_SECONDS = 0.05;

const refuse = (reason: RenderRefusalReason, message: string) => ({ ok: false as const, reason, message });

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** Optional numeric input: anything that is not a finite number reads as absent. */
const optionalNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

/**
 * The plan the export worker renders for one export: the source recording (raw or
 * enhanced) with its cuts, added pauses and take replacements, as contiguous
 * sample-accurate segments, or a refusal saying why it cannot be planned.
 */
export function planReplacementRender(input: ReplacementRenderInput): ReplacementRenderPlan {
  try {
    return plan(input);
  } catch (error) {
    // The plan is total: malformed input is a refusal, never an exception.
    return refuse("invalid-input", `The render plan could not be built: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function plan(input: ReplacementRenderInput): ReplacementRenderPlan {
  const durationSeconds = input?.durationSeconds;
  const sampleRate = input?.sampleRate;
  if (typeof durationSeconds !== "number" || !Number.isFinite(durationSeconds) || durationSeconds <= 0)
    return refuse("invalid-input", "The recording's duration must be a positive number of seconds.");
  if (typeof sampleRate !== "number" || !Number.isFinite(sampleRate) || sampleRate <= 0)
    return refuse("invalid-input", "The sample rate must be a positive number.");
  const format = input.format;
  if (format !== "wav" && format !== "mp3")
    return refuse("invalid-input", `The export format must be "wav" or "mp3", not ${JSON.stringify(format)}.`);
  const source = input.source;
  if (source !== "raw" && source !== "enhanced")
    return refuse("invalid-input", `The export source must be "raw" or "enhanced", not ${JSON.stringify(source)}.`);

  const totalFrames = Math.round(durationSeconds * sampleRate);
  const toFrames = (seconds: number) => Math.round(seconds * sampleRate);

  // Cuts: clamped to the recording, empty ones dropped, sorted. Overlapping ones merge
  // (touching ones stay separate, so an insert where they meet is at an edge, not inside).
  const rawCuts = input.cuts ?? [];
  if (!Array.isArray(rawCuts)) return refuse("invalid-input", "Cuts must be a list of ranges.");
  const cutFrames: { start: number; end: number }[] = [];
  for (const cut of rawCuts) {
    const start = optionalNumber(cut?.start);
    const end = optionalNumber(cut?.end);
    if (start === undefined || end === undefined)
      return refuse("invalid-input", "Every cut needs finite start and end times.");
    const from = clamp(toFrames(start), 0, totalFrames);
    const to = clamp(toFrames(end), 0, totalFrames);
    if (to > from) cutFrames.push({ start: from, end: to });
  }
  cutFrames.sort((a, b) => a.start - b.start || a.end - b.end);
  const cuts: { start: number; end: number }[] = [];
  for (const cut of cutFrames) {
    const last = cuts[cuts.length - 1];
    if (last && cut.start < last.end) last.end = Math.max(last.end, cut.end);
    else cuts.push({ ...cut });
  }

  // Inserts: clamped to the recording, silent ones dropped, sorted by their point.
  const rawInserts = input.inserts ?? [];
  if (!Array.isArray(rawInserts)) return refuse("invalid-input", "Inserts must be a list.");
  const inserts: { at: number; frames: number }[] = [];
  for (const insert of rawInserts) {
    const at = optionalNumber(insert?.at);
    const duration = optionalNumber(insert?.duration);
    if (at === undefined || duration === undefined)
      return refuse("invalid-input", "Every insert needs a finite point and duration.");
    const frames = toFrames(duration);
    if (frames <= 0) continue;
    inserts.push({ at: clamp(toFrames(at), 0, totalFrames), frames });
  }
  inserts.sort((a, b) => a.at - b.at);

  interface PlannedReplacement {
    id: string;
    takeId: string;
    originalStart: number; // frames, clamped to the recording
    originalEnd: number;
    trimStart: number; // frames in the take's own media
    trimEnd: number;
    gain: number;
    fadeInSeconds: number;
    fadeOutSeconds: number;
  }

  const rawReplacements = input.replacements ?? [];
  if (!Array.isArray(rawReplacements)) return refuse("invalid-input", "Replacements must be a list.");
  const replacements: PlannedReplacement[] = [];
  for (const replacement of rawReplacements) {
    const id = replacement?.id;
    if (typeof id !== "string" || id.length === 0)
      return refuse("invalid-input", "Every replacement needs a non-empty id.");
    const originalStart = optionalNumber(replacement.original?.start);
    const originalEnd = optionalNumber(replacement.original?.end);
    if (originalStart === undefined || originalEnd === undefined)
      return refuse("invalid-input", `Replacement ${id} needs a finite original interval.`);
    if (toFrames(originalStart) < 0 || toFrames(originalEnd) > totalFrames)
      return refuse("out-of-range", `Replacement ${id} lies outside the ${durationSeconds}-second recording.`);
    const start = clamp(toFrames(originalStart), 0, totalFrames);
    const end = clamp(toFrames(originalEnd), 0, totalFrames);
    if (end <= start) return refuse("invalid-input", `Replacement ${id}'s original interval is empty.`);
    const takeId = replacement.takeId;
    if (typeof takeId !== "string" || takeId.length === 0)
      return refuse("failed-media", `Replacement ${id} has no take media.`);
    const takeDuration = optionalNumber(replacement.takeDurationSeconds);
    if (takeDuration === undefined || takeDuration <= 0)
      return refuse("failed-media", `Replacement ${id}'s take media has no usable duration.`);
    const takeFrames = toFrames(takeDuration);
    const trimStart = optionalNumber(replacement.trim?.start);
    const trimEnd = optionalNumber(replacement.trim?.end);
    if (trimStart === undefined || trimEnd === undefined)
      return refuse("failed-media", `Replacement ${id} needs a finite trim interval.`);
    if (toFrames(trimStart) < 0 || toFrames(trimEnd) > takeFrames)
      return refuse("failed-media", `Replacement ${id}'s trim lies outside its take.`);
    const from = clamp(toFrames(trimStart), 0, takeFrames);
    const to = clamp(toFrames(trimEnd), 0, takeFrames);
    if (to <= from) return refuse("failed-media", `Replacement ${id}'s trim is empty.`);
    const takeSeconds = (to - from) / sampleRate;
    replacements.push({
      id,
      takeId,
      originalStart: start,
      originalEnd: end,
      trimStart: from,
      trimEnd: to,
      gain: 10 ** ((optionalNumber(replacement.gainDb) ?? 0) / 20),
      fadeInSeconds: clamp(optionalNumber(replacement.fadeInSeconds) ?? 0, 0, takeSeconds / 2),
      fadeOutSeconds: clamp(optionalNumber(replacement.fadeOutSeconds) ?? 0, 0, takeSeconds / 2),
    });
  }

  // Replacements must not overlap each other or a cut (cuts may overlap each other;
  // those merged above). Touching intervals are not overlapping.
  for (let i = 0; i < replacements.length; i++) {
    const a = replacements[i]!;
    for (let j = i + 1; j < replacements.length; j++) {
      const b = replacements[j]!;
      if (a.originalStart < b.originalEnd && b.originalStart < a.originalEnd)
        return refuse("overlap", `Replacements ${a.id} and ${b.id} overlap.`);
    }
    for (const cut of cuts) {
      if (a.originalStart < cut.end && cut.start < a.originalEnd)
        return refuse("overlap", `Replacement ${a.id} overlaps a cut.`);
    }
  }

  // Removed audio: the cuts and the replaced intervals. An insert strictly inside any
  // of them is dropped; one at an edge plays at the join.
  const removed = [...cuts, ...replacements.map((r) => ({ start: r.originalStart, end: r.originalEnd }))];
  const kept = inserts.filter((insert) => !removed.some((r) => insert.at > r.start && insert.at < r.end));

  type SweepEvent =
    | { at: number; kind: "insert"; insert: { at: number; frames: number } }
    | { at: number; kind: "cut"; end: number }
    | { at: number; kind: "take"; replacement: PlannedReplacement };
  const events: SweepEvent[] = [
    ...kept.map((insert): SweepEvent => ({ at: insert.at, kind: "insert", insert })),
    ...cuts.map((cut): SweepEvent => ({ at: cut.start, kind: "cut", end: cut.end })),
    ...replacements.map((r): SweepEvent => ({ at: r.originalStart, kind: "take", replacement: r })),
  ];
  // An insert at a point plays before whatever starts there: the take, or the audio
  // after a cut. (For a cut the order changes nothing — a cut emits no output.)
  events.sort((a, b) => a.at - b.at || (a.kind === "insert" ? 0 : 1) - (b.kind === "insert" ? 0 : 1));

  const segments: RenderSegment[] = [];
  let src = 0; // source frame cursor
  let out = 0; // output frame cursor
  const emitSource = (from: number, to: number) => {
    if (to <= from) return;
    segments.push({
      kind: "source",
      sourceStartSeconds: from / sampleRate,
      sourceEndSeconds: to / sampleRate,
      outputStartSeconds: out / sampleRate,
      outputEndSeconds: (out + (to - from)) / sampleRate,
      outputStartFrame: out,
      outputEndFrame: out + (to - from),
      gain: 1,
      fadeInSeconds: 0,
      fadeOutSeconds: 0,
    });
    out += to - from;
  };

  for (const event of events) {
    if (event.at > src) {
      emitSource(src, event.at);
      src = event.at;
    }
    if (event.kind === "insert") {
      const frames = event.insert.frames;
      segments.push({
        kind: "silence",
        sourceStartSeconds: event.insert.at / sampleRate,
        sourceEndSeconds: event.insert.at / sampleRate,
        outputStartSeconds: out / sampleRate,
        outputEndSeconds: (out + frames) / sampleRate,
        outputStartFrame: out,
        outputEndFrame: out + frames,
        gain: 1,
        fadeInSeconds: 0,
        fadeOutSeconds: 0,
      });
      out += frames;
    } else if (event.kind === "cut") {
      src = Math.max(src, event.end);
    } else {
      const r = event.replacement;
      const frames = r.trimEnd - r.trimStart;
      segments.push({
        kind: "take",
        takeId: r.takeId,
        replacementId: r.id,
        sourceStartSeconds: r.trimStart / sampleRate,
        sourceEndSeconds: r.trimEnd / sampleRate,
        outputStartSeconds: out / sampleRate,
        outputEndSeconds: (out + frames) / sampleRate,
        outputStartFrame: out,
        outputEndFrame: out + frames,
        gain: r.gain,
        fadeInSeconds: r.fadeInSeconds,
        fadeOutSeconds: r.fadeOutSeconds,
      });
      out += frames;
      src = Math.max(src, r.originalEnd);
    }
  }
  if (src < totalFrames) emitSource(src, totalFrames);

  return {
    ok: true,
    segments,
    outputDurationSeconds: out / sampleRate,
    outputFrames: out,
    identity: identityOf(input),
    format,
    source,
    durationToleranceSeconds: format === "wav" ? 1 / sampleRate : MP3_TOLERANCE_SECONDS,
  };
}

/** FNV-1a, 64 bit, over the canonical JSON of the inputs: stable across runs and platforms. */
function fnv1a64(text: string): string {
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < text.length; i++) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(text.charCodeAt(i))) * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, "0");
}

/**
 * The fingerprint of the inputs as given: duration, sample rate, format, source, cuts,
 * inserts, and every replacement's id, take, original interval, trim, gain and fades.
 * Any change to them changes the identity; channels is not part of it.
 */
function identityOf(input: ReplacementRenderInput): string {
  const canonical = JSON.stringify([
    input.durationSeconds,
    input.sampleRate,
    input.format,
    input.source,
    (input.cuts ?? []).map((cut) => [cut?.start ?? null, cut?.end ?? null]),
    (input.inserts ?? []).map((insert) => [insert?.at ?? null, insert?.duration ?? null]),
    (input.replacements ?? []).map((r) => [
      r?.id ?? null,
      r?.takeId ?? null,
      r?.takeDurationSeconds ?? null,
      r?.original?.start ?? null,
      r?.original?.end ?? null,
      r?.trim?.start ?? null,
      r?.trim?.end ?? null,
      r?.gainDb ?? null,
      r?.fadeInSeconds ?? null,
      r?.fadeOutSeconds ?? null,
    ]),
  ]);
  return fnv1a64(canonical);
}
