// The pure plan the export worker renders for punch and roll: which stretches of the source, which
// takes and which silences make up the output, in order and to the sample. It decides nothing about
// codecs beyond how far a decoded file may drift from the plan.
import type { Cut, Insert } from "../api/types";

export type RenderFormat = "wav" | "mp3";
export type RenderSource = "raw" | "enhanced";

export interface ReplacementInput {
  id: string;
  takeId?: string;
  takeDurationSeconds?: number;
  original: { start: number; end: number };
  trim: { start: number; end: number };
  gainDb?: number;
  fadeInSeconds?: number;
  fadeOutSeconds?: number;
}

export interface RenderPlanInput {
  durationSeconds: number;
  sampleRate: number;
  channels?: number;
  format: RenderFormat;
  source: RenderSource;
  cuts?: readonly Cut[];
  inserts?: readonly Insert[];
  replacements?: readonly ReplacementInput[];
}

export interface RenderSegment {
  kind: "source" | "take" | "silence";
  takeId?: string;
  replacementId?: string;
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

export interface RenderPlan {
  ok: true;
  segments: RenderSegment[];
  outputDurationSeconds: number;
  outputFrames: number;
  identity: string;
  format: RenderFormat;
  source: RenderSource;
  durationToleranceSeconds: number;
}

export type RenderRefusalReason = "failed-media" | "overlap" | "invalid-input";
export interface RenderRefusal {
  ok: false;
  reason: RenderRefusalReason;
  message: string;
}

/** Codec padding a decoded MP3 may add or drop. */
export const MP3_DURATION_TOLERANCE_SECONDS = 0.05;

const refuse = (reason: RenderRefusalReason, message: string): RenderRefusal => ({ ok: false, reason, message });
const num = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
const EPS = 1e-9;

interface Removed { start: number; end: number; replacement?: ReplacementInput }

export function planReplacementRender(input: RenderPlanInput): RenderPlan | RenderRefusal {
  try {
    return plan(input);
  } catch (error) {
    return refuse("invalid-input", error instanceof Error ? error.message : "The render input is not valid.");
  }
}

function plan(input: RenderPlanInput): RenderPlan | RenderRefusal {
  const { durationSeconds: duration, sampleRate: rate, format, source } = input;
  if (!num(duration) || duration <= 0) return refuse("invalid-input", "The recording duration must be positive.");
  if (!num(rate) || rate <= 0) return refuse("invalid-input", "The sample rate must be positive.");
  if (format !== "wav" && format !== "mp3") return refuse("invalid-input", "The format must be wav or mp3.");
  if (source !== "raw" && source !== "enhanced") return refuse("invalid-input", "The source must be raw or enhanced.");

  const cuts = [...(input.cuts ?? [])].sort((a, b) => a.start - b.start || a.end - b.end);
  for (const c of cuts) {
    if (!num(c.start) || !num(c.end) || c.end < c.start) return refuse("invalid-input", "A cut has an invalid range.");
  }
  const inserts = [...(input.inserts ?? [])].sort((a, b) => a.at - b.at);
  for (const i of inserts) {
    if (!num(i.at) || !num(i.duration) || i.at < 0 || i.at > duration || i.duration < 0) {
      return refuse("invalid-input", "An insert has an invalid position or duration.");
    }
  }
  const replacements = [...(input.replacements ?? [])].sort((a, b) => a.original.start - b.original.start);

  for (const r of replacements) {
    const { start, end } = r.original;
    if (!num(start) || !num(end) || start < 0 || end > duration || end <= start) {
      return refuse("invalid-input", `Replacement ${r.id} is outside the recording.`);
    }
    if (!r.takeId || !num(r.takeDurationSeconds) || r.takeDurationSeconds <= 0) {
      return refuse("failed-media", `Replacement ${r.id} has no take media to render.`);
    }
    const { start: ts, end: te } = r.trim;
    if (!num(ts) || !num(te) || ts < 0 || te <= ts || te > r.takeDurationSeconds + EPS) {
      return refuse("failed-media", `Replacement ${r.id} trims outside its take.`);
    }
    for (const v of [r.gainDb, r.fadeInSeconds, r.fadeOutSeconds]) {
      if (v !== undefined && !num(v)) return refuse("invalid-input", `Replacement ${r.id} has an invalid gain or fade.`);
    }
    if ((r.fadeInSeconds ?? 0) < 0 || (r.fadeOutSeconds ?? 0) < 0) {
      return refuse("invalid-input", `Replacement ${r.id} has a negative fade.`);
    }
  }
  for (let i = 1; i < replacements.length; i++) {
    if (replacements[i]!.original.start < replacements[i - 1]!.original.end - EPS) {
      return refuse("overlap", `Replacements ${replacements[i - 1]!.id} and ${replacements[i]!.id} overlap.`);
    }
  }
  for (const r of replacements) {
    for (const c of cuts) {
      if (c.end > c.start && r.original.start < c.end - EPS && c.start < r.original.end - EPS) {
        return refuse("overlap", `Replacement ${r.id} overlaps a cut.`);
      }
    }
  }

  // Everything removed from the source, in order; cuts merge, replacements stand in their own range.
  const removed: Removed[] = [];
  for (const c of cuts) {
    if (c.end <= c.start) continue;
    const last = removed[removed.length - 1];
    if (last && !last.replacement && c.start <= last.end) last.end = Math.max(last.end, c.end);
    else removed.push({ start: Math.max(0, c.start), end: Math.min(duration, c.end) });
  }
  for (const r of replacements) removed.push({ start: r.original.start, end: r.original.end, replacement: r });
  removed.sort((a, b) => a.start - b.start);

  type Piece = Omit<RenderSegment, "outputStartSeconds" | "outputEndSeconds" | "outputStartFrame" | "outputEndFrame"> & { length: number };
  const pieces: Piece[] = [];
  const silence = (at: number, length: number) => {
    if (length > 0) pieces.push({ kind: "silence", sourceStartSeconds: at, sourceEndSeconds: at, gain: 1, fadeInSeconds: 0, fadeOutSeconds: 0, length });
  };
  let nextInsert = 0;
  const copy = (from: number, to: number) => {
    // inserts at or before `to`, never before `from`, split the stretch
    let cursor = from;
    while (nextInsert < inserts.length && inserts[nextInsert]!.at <= to + EPS) {
      const ins = inserts[nextInsert++]!;
      const at = Math.min(Math.max(ins.at, cursor), to);
      if (at > cursor) pieces.push(sourcePiece(cursor, at));
      cursor = at;
      silence(at, ins.duration);
    }
    if (to > cursor) pieces.push(sourcePiece(cursor, to));
  };
  const skipTo = (end: number) => {
    while (nextInsert < inserts.length && inserts[nextInsert]!.at < end - EPS) nextInsert++;
  };

  let cursor = 0;
  for (const r of removed) {
    copy(cursor, r.start);
    skipTo(r.end);
    if (r.replacement) {
      const rep = r.replacement;
      const length = rep.trim.end - rep.trim.start;
      const gain = Math.pow(10, (rep.gainDb ?? 0) / 20);
      pieces.push({
        kind: "take", takeId: rep.takeId, replacementId: rep.id,
        sourceStartSeconds: rep.original.start, sourceEndSeconds: rep.original.end,
        gain, fadeInSeconds: Math.min(rep.fadeInSeconds ?? 0, length / 2), fadeOutSeconds: Math.min(rep.fadeOutSeconds ?? 0, length / 2),
        length,
      });
    }
    cursor = Math.max(cursor, r.end);
  }
  copy(cursor, duration);

  const segments: RenderSegment[] = [];
  let seconds = 0;
  let frame = 0;
  for (const piece of pieces) {
    const { length, ...rest } = piece;
    const endSeconds = seconds + length;
    const endFrame = Math.round(endSeconds * rate);
    if (endFrame > frame) {
      segments.push({ ...rest, outputStartSeconds: seconds, outputEndSeconds: endSeconds, outputStartFrame: frame, outputEndFrame: endFrame });
      frame = endFrame;
    }
    seconds = endSeconds;
  }

  return {
    ok: true,
    segments,
    outputDurationSeconds: seconds,
    outputFrames: frame,
    identity: identityOf(input, cuts, inserts, replacements),
    format,
    source,
    durationToleranceSeconds: format === "wav" ? 1 / rate : MP3_DURATION_TOLERANCE_SECONDS,
  };
}

function sourcePiece(start: number, end: number) {
  return { kind: "source" as const, sourceStartSeconds: start, sourceEndSeconds: end, gain: 1, fadeInSeconds: 0, fadeOutSeconds: 0, length: end - start };
}

function identityOf(input: RenderPlanInput, cuts: readonly Cut[], inserts: readonly Insert[], replacements: readonly ReplacementInput[]): string {
  return JSON.stringify({
    d: input.durationSeconds,
    r: input.sampleRate,
    c: input.channels ?? 1,
    f: input.format,
    s: input.source,
    cuts: cuts.map((c) => [c.start, c.end]),
    inserts: inserts.map((i) => [i.at, i.duration]),
    reps: replacements.map((r) => [
      r.id, r.takeId ?? null, r.takeDurationSeconds ?? null, r.original.start, r.original.end, r.trim.start, r.trim.end,
      r.gainDb ?? 0, r.fadeInSeconds ?? 0, r.fadeOutSeconds ?? 0,
    ]),
  });
}
