// The pure render plan for punch and roll: what the export worker renders when a project
// replaces stretches of the recording with re-recorded takes. No React, no DOM, no I/O —
// unit tested in renderPlan.test.ts.
//
// The plan walks the source timeline once, emitting segments in output order:
//
// - Cuts remove source. They are clamped at zero and empties dropped, as the renderer does;
//   a cut past the end of the recording removes nothing.
// - Inserts add silence at their source point, before the audio that starts there (the same
//   rule toEditedTime uses for captions, so audio and captions stay aligned). One strictly
//   inside removed audio — a cut or a replaced original interval — is dropped; one at a
//   region's edge is kept and plays at the join. An insert past the end plays at the end.
// - Replacements substitute the trimmed take for the original interval. A take segment's
//   source range is its trim within the take media; a silence segment reports its source
//   point (start == end); a source segment reports its range in the recording. Unequal
//   durations shift everything after.
//
// Segments are sample-accurate: output frames are round(seconds * sampleRate) at shared
// boundaries, so neighbors are contiguous by construction. `gain` is linear from gainDb
// (10 ** (gainDb / 20), default 1); fades clamp to [0, half the take segment].
//
// `identity` is the canonical JSON of the inputs with defaults applied (an absent optional
// equals its default, so old projects that never saved the field match new ones that save
// it empty), keeping the values as given rather than clamped: any change to duration, rate,
// channels, format, source, cuts, inserts or any replacement's id/take/original/trim/gain/
// fades changes it.
//
// Refusals return {ok:false, reason, message} and never throw. The contract names
// "failed-media" (missing take media, trim outside the take) and "overlap" (replacements
// overlapping each other or a cut); this module uses "invalid-input" for malformed input
// (non-positive duration or rate, non-finite numbers) and "out-of-range" for a replacement
// outside the recording, which the contract does not name.

import type { Cut, ExportFormat, ExportSource, Insert } from "../api/types";

/** Slack for times that went through rounding (the API and transcript keep milliseconds). */
const EPSILON = 0.0005;

/** MP3 frames run long by codec padding; WAV is exact to the sample. */
const MP3_TOLERANCE_SECONDS = 0.05;

/** One punch-and-roll replacement: the trimmed take that substitutes an original interval. */
export interface ReplacementInput {
  id: string;
  /** The take media to read; absent means the media is missing (a failed-media refusal). */
  takeId?: string;
  /** Seconds long the take media is; needed to check the trim lies inside it. */
  takeDurationSeconds?: number;
  /** The interval of the recording this replacement substitutes, in seconds. */
  original: { start: number; end: number };
  /** The range of the take media to render, in seconds. */
  trim: { start: number; end: number };
  /** Gain in dB applied to the take; default 0 (linear gain 1). */
  gainDb?: number;
  fadeInSeconds?: number;
  fadeOutSeconds?: number;
}

/** What planReplacementRender plans from. */
export interface RenderPlanInput {
  /** Seconds long the source recording is. */
  durationSeconds: number;
  sampleRate: number;
  /** Default 1; feeds the identity only, the plan's geometry is channel-independent. */
  channels?: number;
  format: ExportFormat;
  source: ExportSource;
  cuts?: Cut[];
  inserts?: Insert[];
  replacements?: ReplacementInput[];
}

/** One stretch of the output: source audio, a trimmed take, or added silence. */
export interface RenderSegment {
  kind: "source" | "take" | "silence";
  /** Present on take segments: the take media and the replacement that placed it. */
  takeId?: string;
  replacementId?: string;
  /** Range in the segment's own media: the recording for source, the take for take, the point for silence. */
  sourceStartSeconds: number;
  sourceEndSeconds: number;
  outputStartSeconds: number;
  outputEndSeconds: number;
  outputStartFrame: number;
  outputEndFrame: number;
  /** Linear gain; 1 for source and silence. */
  gain: number;
  /** Clamped to [0, half the segment]. */
  fadeInSeconds: number;
  fadeOutSeconds: number;
}

/** A renderable plan. */
export interface RenderPlan {
  ok: true;
  segments: RenderSegment[];
  outputDurationSeconds: number;
  outputFrames: number;
  identity: string;
  format: ExportFormat;
  source: ExportSource;
  /** How far a decoded file's duration may drift from the plan: one sample for WAV, codec padding for MP3. */
  durationToleranceSeconds: number;
}

export type RenderRefusalReason = "invalid-input" | "out-of-range" | "failed-media" | "overlap";

/** Why no plan can be rendered. */
export interface RenderRefusal {
  ok: false;
  reason: RenderRefusalReason;
  message: string;
}

export type RenderPlanResult = RenderPlan | RenderRefusal;

const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), high);

/**
 * The plan the export worker renders for one export. Pure and total: every input returns a
 * plan or a refusal, and nothing throws.
 */
export function planReplacementRender(input: RenderPlanInput): RenderPlanResult {
  try {
    return plan(input);
  } catch (error) {
    return { ok: false, reason: "invalid-input", message: `The render plan could not be built: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function plan(input: RenderPlanInput): RenderPlanResult {
  const refuse = (reason: RenderRefusalReason, message: string): RenderRefusal => ({ ok: false, reason, message });

  if (!input || typeof input !== "object") return refuse("invalid-input", "No render input was given.");
  const { durationSeconds, sampleRate } = input;
  if (!isFiniteNumber(durationSeconds) || durationSeconds <= 0) {
    return refuse("invalid-input", `durationSeconds must be a positive number of seconds, got ${durationSeconds}.`);
  }
  if (!isFiniteNumber(sampleRate) || sampleRate <= 0) {
    return refuse("invalid-input", `sampleRate must be a positive number, got ${sampleRate}.`);
  }
  const channels = input.channels ?? 1;
  if (!Number.isInteger(channels) || channels <= 0) {
    return refuse("invalid-input", `channels must be a positive integer, got ${input.channels}.`);
  }
  const { format, source } = input;
  if (format !== "wav" && format !== "mp3") return refuse("invalid-input", `format must be "wav" or "mp3", got ${format}.`);
  if (source !== "raw" && source !== "enhanced") return refuse("invalid-input", `source must be "raw" or "enhanced", got ${source}.`);

  const cuts = input.cuts ?? [];
  const inserts = input.inserts ?? [];
  const replacements = input.replacements ?? [];
  if (!Array.isArray(cuts) || !Array.isArray(inserts) || !Array.isArray(replacements)) {
    return refuse("invalid-input", "cuts, inserts and replacements must be arrays.");
  }
  for (const cut of cuts) {
    if (!cut || !isFiniteNumber(cut.start) || !isFiniteNumber(cut.end)) {
      return refuse("invalid-input", "Every cut needs finite start and end times.");
    }
  }
  for (const insert of inserts) {
    if (!insert || !isFiniteNumber(insert.at) || !isFiniteNumber(insert.duration)) {
      return refuse("invalid-input", "Every insert needs a finite at and duration.");
    }
  }

  // Cuts as the renderer sees them: clamped at zero, empties dropped, sorted. Ends are not
  // clamped to the recording, so an insert past the end still counts as inside a cut that
  // runs past it, as in the renderer's placeInserts.
  const normCuts = cuts
    .map((cut) => ({ start: Math.max(0, cut.start), end: cut.end }))
    .filter((cut) => cut.end > cut.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);

  // Replacements, validated and clamped into the recording and into their take.
  interface NormReplacement {
    id: string;
    takeId: string;
    originalStart: number;
    originalEnd: number;
    trimStart: number;
    trimEnd: number;
    gainDb: number;
    fadeInSeconds: number;
    fadeOutSeconds: number;
  }
  const reps: NormReplacement[] = [];
  for (const replacement of replacements) {
    if (!replacement || typeof replacement !== "object") {
      return refuse("invalid-input", "Every replacement needs an id, an original interval and a trim.");
    }
    const { id, original, trim } = replacement;
    if (typeof id !== "string" || !id) return refuse("invalid-input", "Every replacement needs a non-empty id.");
    if (!original || !isFiniteNumber(original.start) || !isFiniteNumber(original.end)) {
      return refuse("invalid-input", `Replacement ${id} needs a finite original interval.`);
    }
    if (!trim || !isFiniteNumber(trim.start) || !isFiniteNumber(trim.end)) {
      return refuse("invalid-input", `Replacement ${id} needs a finite trim interval.`);
    }
    if (original.start < -EPSILON || original.end > durationSeconds + EPSILON) {
      return refuse("out-of-range", `Replacement ${id} sits outside the recording: original ${original.start}–${original.end} of ${durationSeconds}s.`);
    }
    if (typeof replacement.takeId !== "string" || !replacement.takeId) {
      return refuse("failed-media", `Replacement ${id} has no take media (no takeId).`);
    }
    const takeDuration = replacement.takeDurationSeconds;
    if (!isFiniteNumber(takeDuration) || takeDuration <= 0) {
      return refuse("failed-media", `Replacement ${id} has no usable take duration (takeDurationSeconds).`);
    }
    if (trim.start < -EPSILON || trim.end > takeDuration + EPSILON) {
      return refuse("failed-media", `Replacement ${id}'s trim ${trim.start}–${trim.end} lies outside its ${takeDuration}s take.`);
    }
    const gainDb = replacement.gainDb ?? 0;
    const fadeInSeconds = replacement.fadeInSeconds ?? 0;
    const fadeOutSeconds = replacement.fadeOutSeconds ?? 0;
    if (!isFiniteNumber(gainDb) || !isFiniteNumber(fadeInSeconds) || !isFiniteNumber(fadeOutSeconds)) {
      return refuse("invalid-input", `Replacement ${id} needs finite gainDb and fade times.`);
    }
    const originalStart = clamp(original.start, 0, durationSeconds);
    const originalEnd = clamp(original.end, 0, durationSeconds);
    if (originalEnd <= originalStart) {
      return refuse("out-of-range", `Replacement ${id} has an empty original interval.`);
    }
    const trimStart = clamp(trim.start, 0, takeDuration);
    const trimEnd = clamp(trim.end, 0, takeDuration);
    if (trimEnd <= trimStart) return refuse("failed-media", `Replacement ${id}'s trim is empty.`);
    reps.push({ id, takeId: replacement.takeId, originalStart, originalEnd, trimStart, trimEnd, gainDb, fadeInSeconds, fadeOutSeconds });
  }
  const sortedReps = [...reps].sort((a, b) => a.originalStart - b.originalStart || a.originalEnd - b.originalEnd);

  // Overlapping replacements, or a replacement overlapping a cut, refuse the plan. Touching
  // at an edge is not an overlap. Compared per region, which for non-strict overlap is the
  // same as comparing against their union.
  const overlaps = (aStart: number, aEnd: number, bStart: number, bEnd: number) =>
    aStart < bEnd - EPSILON && bStart < aEnd - EPSILON;
  for (let i = 0; i < sortedReps.length; i++) {
    const a = sortedReps[i]!;
    for (let j = i + 1; j < sortedReps.length; j++) {
      const b = sortedReps[j]!;
      if (overlaps(a.originalStart, a.originalEnd, b.originalStart, b.originalEnd)) {
        return refuse("overlap", `Replacements ${a.id} and ${b.id} overlap: ${a.originalStart}–${a.originalEnd} and ${b.originalStart}–${b.originalEnd}.`);
      }
    }
    for (const cut of normCuts) {
      if (overlaps(a.originalStart, a.originalEnd, cut.start, cut.end)) {
        return refuse("overlap", `Replacement ${a.id} overlaps a cut: ${a.originalStart}–${a.originalEnd} against ${cut.start}–${cut.end}.`);
      }
    }
  }

  // Inserts that play: not strictly inside removed audio (a cut or a replaced original —
  // checked per region, the activeInserts rule captions use, so an insert at a shared edge
  // of touching regions is kept), with a positive duration. Kept at their source point,
  // clamped into the recording: one past the end plays at the end.
  const removed = [...normCuts, ...sortedReps.map((r) => ({ start: r.originalStart, end: r.originalEnd }))];
  const placedInserts = inserts
    .map((insert, order) => ({ insert, order }))
    .filter(({ insert }) => {
      const at = Math.max(0, insert.at);
      return !removed.some((region) => at > region.start + EPSILON && at < region.end - EPSILON);
    })
    .filter(({ insert }) => insert.duration > 0)
    .map(({ insert, order }) => ({ at: clamp(insert.at, 0, durationSeconds), duration: insert.duration, order }))
    .sort((a, b) => a.at - b.at || a.order - b.order);

  // The walk's boundaries: every region edge and every insert point, clamped into the
  // recording. Region edges appear as the very same numbers, so intervals classify exactly.
  const points = new Set<number>([0, durationSeconds]);
  for (const cut of normCuts) {
    points.add(clamp(cut.start, 0, durationSeconds));
    points.add(clamp(cut.end, 0, durationSeconds));
  }
  for (const rep of sortedReps) {
    points.add(rep.originalStart);
    points.add(rep.originalEnd);
  }
  for (const insert of placedInserts) points.add(insert.at);
  const bounds = [...points].sort((a, b) => a - b);

  const segments: RenderSegment[] = [];
  const frames = (seconds: number) => Math.round(seconds * sampleRate);
  let out = 0;
  let nextInsert = 0;
  const push = (
    kind: RenderSegment["kind"],
    sourceStart: number,
    sourceEnd: number,
    duration: number,
    extra: { takeId?: string; replacementId?: string; gain: number; fadeInSeconds: number; fadeOutSeconds: number },
  ): void => {
    const start = out;
    out = start + duration;
    segments.push({
      kind,
      ...extra,
      sourceStartSeconds: sourceStart,
      sourceEndSeconds: sourceEnd,
      outputStartSeconds: start,
      outputEndSeconds: out,
      outputStartFrame: frames(start),
      outputEndFrame: frames(out),
    });
  };

  for (let k = 0; k < bounds.length; k++) {
    const b = bounds[k]!;
    // Silences at this source point go down first, before the audio that starts there.
    while (nextInsert < placedInserts.length && placedInserts[nextInsert]!.at === b) {
      const insert = placedInserts[nextInsert++]!;
      push("silence", insert.at, insert.at, insert.duration, { gain: 1, fadeInSeconds: 0, fadeOutSeconds: 0 });
    }
    const next = k + 1 < bounds.length ? bounds[k + 1]! : undefined;
    if (next === undefined) break;
    const rep = sortedReps.find((r) => r.originalStart === b);
    if (rep) {
      const takeDuration = rep.trimEnd - rep.trimStart;
      push("take", rep.trimStart, rep.trimEnd, takeDuration, {
        takeId: rep.takeId,
        replacementId: rep.id,
        gain: 10 ** (rep.gainDb / 20),
        fadeInSeconds: clamp(rep.fadeInSeconds, 0, takeDuration / 2),
        fadeOutSeconds: clamp(rep.fadeOutSeconds, 0, takeDuration / 2),
      });
    }
    const inside = (start: number, end: number) => start <= b && next <= end;
    if (normCuts.some((cut) => inside(cut.start, cut.end))) continue;
    if (sortedReps.some((r) => inside(r.originalStart, r.originalEnd))) continue;
    push("source", b, next, next - b, { gain: 1, fadeInSeconds: 0, fadeOutSeconds: 0 });
  }

  const outputDurationSeconds = out;
  return {
    ok: true,
    segments,
    outputDurationSeconds,
    outputFrames: frames(outputDurationSeconds),
    identity: identityOf(input, channels),
    format,
    source,
    durationToleranceSeconds: format === "mp3" ? MP3_TOLERANCE_SECONDS : 1 / sampleRate,
  };
}

/**
 * The export identity: the canonical JSON of the inputs, defaults applied, values as given.
 * Deterministic, and any change to a planned input changes it.
 */
function identityOf(input: RenderPlanInput, channels: number): string {
  return JSON.stringify([
    input.durationSeconds,
    input.sampleRate,
    channels,
    input.format,
    input.source,
    (input.cuts ?? []).map((cut) => [cut.start, cut.end]),
    (input.inserts ?? []).map((insert) => [insert.at, insert.duration]),
    (input.replacements ?? []).map((replacement) => [
      replacement.id,
      replacement.takeId ?? null,
      replacement.takeDurationSeconds ?? null,
      replacement.original.start,
      replacement.original.end,
      replacement.trim.start,
      replacement.trim.end,
      replacement.gainDb ?? 0,
      replacement.fadeInSeconds ?? 0,
      replacement.fadeOutSeconds ?? 0,
    ]),
  ]);
}
