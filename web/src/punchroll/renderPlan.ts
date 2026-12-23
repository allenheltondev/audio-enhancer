// The pure plan the export worker renders when a recording has punch-and-roll replacements: which
// pieces of which media, in output order, with sample-accurate frame positions. Cuts remove source,
// inserts add silence, and a replacement swaps the trimmed take in for the original interval.
import type { Cut, Insert } from "../api/types";

export type RenderFormat = "wav" | "mp3";
export type RenderSource = "raw" | "enhanced";

export interface RenderReplacement {
  id: string;
  takeId?: string;
  /** Length of the take's media. Missing or non-positive means the media is not available. */
  takeDurationSeconds?: number;
  original: { start: number; end: number };
  trim: { start: number; end: number };
  gainDb?: number;
  fadeInSeconds?: number;
  fadeOutSeconds?: number;
}

export interface ReplacementRenderInput {
  durationSeconds: number;
  sampleRate: number;
  channels?: number;
  format: RenderFormat;
  source: RenderSource;
  cuts?: readonly Cut[];
  inserts?: readonly Insert[];
  replacements?: readonly RenderReplacement[];
}

export interface RenderSegment {
  kind: "source" | "take" | "silence";
  takeId?: string;
  replacementId?: string;
  /** Range read from the media: the recording for "source", the take (its trim) for "take". */
  sourceStartSeconds: number;
  sourceEndSeconds: number;
  outputStartSeconds: number;
  outputEndSeconds: number;
  outputStartFrame: number;
  outputEndFrame: number;
  gain: number;
  fadeInSeconds: number;
  fadeOutSeconds: number;
}

export type RenderRefusalReason = "failed-media" | "overlap" | "invalid-input";

export type ReplacementRenderPlan =
  | {
      ok: true;
      segments: RenderSegment[];
      outputDurationSeconds: number;
      outputFrames: number;
      identity: string;
      format: RenderFormat;
      source: RenderSource;
      durationToleranceSeconds: number;
    }
  | { ok: false; reason: RenderRefusalReason; message: string };

const EPSILON = 1e-9;
const MP3_TOLERANCE_SECONDS = 0.05;

const refuse = (reason: RenderRefusalReason, message: string): ReplacementRenderPlan => ({ ok: false, reason, message });
const isNum = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

type Range = { start: number; end: number; replacement?: RenderReplacement };

export function planReplacementRender(input: ReplacementRenderInput): ReplacementRenderPlan {
  try {
    return plan(input);
  } catch {
    return refuse("invalid-input", "The render inputs could not be read.");
  }
}

function plan(input: ReplacementRenderInput): ReplacementRenderPlan {
  const { durationSeconds: duration, sampleRate: rate, format, source } = input;
  if (!isNum(duration) || duration <= 0) return refuse("invalid-input", "The recording must have a positive duration.");
  if (!isNum(rate) || rate <= 0) return refuse("invalid-input", "The sample rate must be positive.");
  if (format !== "wav" && format !== "mp3") return refuse("invalid-input", "The format must be wav or mp3.");
  if (source !== "raw" && source !== "enhanced") return refuse("invalid-input", "The source must be raw or enhanced.");

  const cuts: Cut[] = [];
  for (const cut of input.cuts ?? []) {
    if (!isNum(cut.start) || !isNum(cut.end)) return refuse("invalid-input", "A cut has a bad time.");
    const start = Math.max(0, cut.start);
    const end = Math.min(duration, cut.end);
    if (end - start > EPSILON) cuts.push({ start, end });
  }
  cuts.sort((a, b) => a.start - b.start || a.end - b.end);
  const inserts: Insert[] = [];
  for (const insert of input.inserts ?? []) {
    if (!isNum(insert.at) || !isNum(insert.duration)) return refuse("invalid-input", "An insert has a bad time.");
    if (insert.duration > 0 && insert.at >= 0 && insert.at <= duration) inserts.push({ at: insert.at, duration: insert.duration });
  }
  inserts.sort((a, b) => a.at - b.at);

  const replacements = [...(input.replacements ?? [])].sort((a, b) => a.original.start - b.original.start);
  for (const r of replacements) {
    const { original, trim } = r;
    if (!isNum(original?.start) || !isNum(original?.end) || !isNum(trim?.start) || !isNum(trim?.end)) {
      return refuse("invalid-input", `Replacement ${r.id} has a bad time.`);
    }
    for (const value of [r.gainDb, r.fadeInSeconds, r.fadeOutSeconds]) {
      if (value !== undefined && !isNum(value)) return refuse("invalid-input", `Replacement ${r.id} has a bad gain or fade.`);
    }
    if (original.start < 0 || original.end > duration + EPSILON || original.end - original.start <= EPSILON) {
      return refuse("invalid-input", `Replacement ${r.id} is outside the recording.`);
    }
    if (!r.takeId || !isNum(r.takeDurationSeconds) || r.takeDurationSeconds <= 0) {
      return refuse("failed-media", `The take for replacement ${r.id} has no media.`);
    }
    if (trim.start < 0 || trim.end - trim.start <= EPSILON || trim.end > r.takeDurationSeconds + EPSILON) {
      return refuse("failed-media", `The trim for replacement ${r.id} is outside its take.`);
    }
  }

  const ranges: Range[] = [...cuts.map((c): Range => ({ start: c.start, end: c.end })), ...replacements.map((r): Range => ({ start: r.original.start, end: r.original.end, replacement: r }))];
  ranges.sort((a, b) => a.start - b.start || a.end - b.end);
  // Cuts may overlap one another (they merge); a replacement may not overlap anything.
  let reach = -Infinity;
  let reachIsCut = false;
  for (const range of ranges) {
    if (range.start < reach - EPSILON && (range.replacement || !reachIsCut)) {
      return refuse("overlap", range.replacement ? `Replacement ${range.replacement.id} overlaps a cut or another replacement.` : "A cut overlaps a replacement.");
    }
    if (range.end > reach) {
      reach = range.end;
      reachIsCut = !range.replacement;
    }
  }

  type Piece = Omit<RenderSegment, "outputStartSeconds" | "outputEndSeconds" | "outputStartFrame" | "outputEndFrame"> & { length: number };
  const pieces: Piece[] = [];
  const fades = (r: RenderReplacement | undefined, length: number) => ({
    fadeInSeconds: Math.min(Math.max(r?.fadeInSeconds ?? 0, 0), length / 2),
    fadeOutSeconds: Math.min(Math.max(r?.fadeOutSeconds ?? 0, 0), length / 2),
  });
  const source_ = (start: number, end: number) => {
    if (end - start > EPSILON) pieces.push({ kind: "source", sourceStartSeconds: start, sourceEndSeconds: end, length: end - start, gain: 1, fadeInSeconds: 0, fadeOutSeconds: 0 });
  };
  let next = 0; // next insert not yet placed
  const gap = (from: number, to: number) => {
    let at = from;
    while (next < inserts.length && inserts[next]!.at <= to + EPSILON) {
      const insert = inserts[next++]!;
      const point = Math.min(Math.max(insert.at, at), to);
      source_(at, point);
      at = point;
      pieces.push({ kind: "silence", sourceStartSeconds: point, sourceEndSeconds: point, length: insert.duration, gain: 1, fadeInSeconds: 0, fadeOutSeconds: 0 });
    }
    source_(at, to);
  };

  let cursor = 0;
  for (const range of ranges) {
    if (range.start > cursor) gap(cursor, range.start);
    // Inserts strictly inside removed or replaced audio are dropped.
    while (next < inserts.length && inserts[next]!.at < range.end - EPSILON && inserts[next]!.at > range.start + EPSILON) next++;
    const r = range.replacement;
    if (r) {
      const length = r.trim.end - r.trim.start;
      pieces.push({
        kind: "take",
        takeId: r.takeId,
        replacementId: r.id,
        sourceStartSeconds: r.trim.start,
        sourceEndSeconds: r.trim.end,
        length,
        gain: Math.pow(10, (r.gainDb ?? 0) / 20),
        ...fades(r, length),
      });
    }
    cursor = Math.max(cursor, range.end);
  }
  if (cursor < duration) gap(cursor, duration);
  else while (next < inserts.length && inserts[next]!.at <= duration + EPSILON) {
    const insert = inserts[next++]!;
    pieces.push({ kind: "silence", sourceStartSeconds: duration, sourceEndSeconds: duration, length: insert.duration, gain: 1, fadeInSeconds: 0, fadeOutSeconds: 0 });
  }

  const segments: RenderSegment[] = [];
  let seconds = 0;
  let frame = 0;
  for (const { length, ...piece } of pieces) {
    const outputStartSeconds = seconds;
    seconds += length;
    const outputEndFrame = Math.round(seconds * rate);
    segments.push({ ...piece, outputStartSeconds, outputEndSeconds: seconds, outputStartFrame: frame, outputEndFrame });
    frame = outputEndFrame;
  }

  const identity = JSON.stringify({
    duration,
    rate,
    channels: input.channels ?? null,
    format,
    source,
    cuts: input.cuts?.map((c) => [c.start, c.end]) ?? [],
    inserts: input.inserts?.map((i) => [i.at, i.duration]) ?? [],
    replacements: replacements.map((r) => [
      r.id, r.takeId, r.original.start, r.original.end, r.trim.start, r.trim.end, r.gainDb ?? 0, r.fadeInSeconds ?? 0, r.fadeOutSeconds ?? 0,
    ]),
  });

  return {
    ok: true,
    segments,
    outputDurationSeconds: seconds,
    outputFrames: frame,
    identity,
    format,
    source,
    durationToleranceSeconds: format === "wav" ? 1 / rate : MP3_TOLERANCE_SECONDS,
  };
}
