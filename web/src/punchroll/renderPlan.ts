// Pure plan for exporting a recording with punch-and-roll replacements: no React, no DOM, no ffmpeg.
// The export worker renders the segments in order; the plan decides what plays, where, and how the
// decoded file is checked. Unit tested in renderPlan.test.ts.
//
// Cuts remove source audio. Inserts add silence at a source point (dropped when strictly inside
// removed or replaced audio). A replacement swaps the trimmed take for its original interval; when
// the durations differ, everything after shifts. Segment boundaries are the rounded cumulative
// times, so frames are contiguous and no rounding error accumulates.
import type { Cut, Insert } from "../api/types";

export type ExportFormat = "wav" | "mp3";
export type ExportSource = "raw" | "enhanced";

export interface ReplacementInput {
  id: string;
  takeId?: string;
  /** Length of the take's media; absent when the media is missing or failed to load. */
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
  format: ExportFormat;
  source: ExportSource;
  cuts?: readonly Cut[];
  inserts?: readonly Insert[];
  replacements?: readonly ReplacementInput[];
}

export interface RenderSegment {
  kind: "source" | "take" | "silence";
  takeId?: string;
  replacementId?: string;
  /** For a take, the trimmed range inside the take; for silence, an empty range at the insert point. */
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

export type RenderPlan =
  | {
      ok: true;
      segments: RenderSegment[];
      outputDurationSeconds: number;
      outputFrames: number;
      identity: string;
      format: ExportFormat;
      source: ExportSource;
      durationToleranceSeconds: number;
    }
  | { ok: false; reason: RenderRefusalReason; message: string };

/** MP3 encoders pad the start and end of the stream, so a decoded file is a little longer. */
const MP3_TOLERANCE_SECONDS = 0.05;
const EPSILON = 1e-9;

const refuse = (reason: RenderRefusalReason, message: string): RenderPlan => ({ ok: false, reason, message });
const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

type Item =
  | { type: "cut"; start: number; end: number }
  | { type: "insert"; start: number; end: number; duration: number }
  | { type: "replace"; start: number; end: number; r: ReplacementInput };

export function planReplacementRender(input: RenderPlanInput): RenderPlan {
  try {
    return plan(input);
  } catch {
    return refuse("invalid-input", "The export inputs could not be read.");
  }
}

function plan(input: RenderPlanInput): RenderPlan {
  const { durationSeconds, sampleRate, format, source } = input;
  if (!finite(durationSeconds) || durationSeconds <= 0) return refuse("invalid-input", "The recording must have a positive duration.");
  if (!finite(sampleRate) || sampleRate <= 0) return refuse("invalid-input", "The sample rate must be positive.");
  if (format !== "wav" && format !== "mp3") return refuse("invalid-input", "The export format must be wav or mp3.");
  if (source !== "raw" && source !== "enhanced") return refuse("invalid-input", "The export source must be raw or enhanced.");
  if (input.channels !== undefined && (!Number.isInteger(input.channels) || input.channels < 1)) {
    return refuse("invalid-input", "The channel count must be a positive whole number.");
  }

  const cuts = [...(input.cuts ?? [])];
  const inserts = [...(input.inserts ?? [])];
  const replacements = [...(input.replacements ?? [])];

  for (const c of cuts) {
    if (!finite(c.start) || !finite(c.end) || c.end < c.start) return refuse("invalid-input", "A cut has an invalid range.");
  }
  for (const i of inserts) {
    if (!finite(i.at) || !finite(i.duration) || i.at < 0 || i.duration < 0) return refuse("invalid-input", "An insert has an invalid position or length.");
  }

  const ids = new Set<string>();
  for (const r of replacements) {
    const { original: o, trim: t } = r;
    if (ids.has(r.id)) return refuse("invalid-input", `Replacement ${r.id} appears more than once.`);
    ids.add(r.id);
    if (!finite(o?.start) || !finite(o?.end) || o.end <= o.start || o.start < 0 || o.end > durationSeconds + EPSILON) {
      return refuse("invalid-input", `Replacement ${r.id} is outside the recording.`);
    }
    if (!r.takeId || !finite(r.takeDurationSeconds) || r.takeDurationSeconds <= 0) {
      return refuse("failed-media", `The take for replacement ${r.id} has no media.`);
    }
    if (!finite(t?.start) || !finite(t?.end) || t.start < 0 || t.end <= t.start || t.end > r.takeDurationSeconds + EPSILON) {
      return refuse("failed-media", `The trim for replacement ${r.id} is outside its take.`);
    }
    for (const v of [r.gainDb, r.fadeInSeconds, r.fadeOutSeconds]) {
      if (v !== undefined && !finite(v)) return refuse("invalid-input", `Replacement ${r.id} has an invalid gain or fade.`);
    }
    if ((r.fadeInSeconds ?? 0) < 0 || (r.fadeOutSeconds ?? 0) < 0) return refuse("invalid-input", `Replacement ${r.id} has a negative fade.`);
  }

  const sortedR = [...replacements].sort((a, b) => a.original.start - b.original.start);
  for (let k = 1; k < sortedR.length; k++) {
    if (sortedR[k]!.original.start < sortedR[k - 1]!.original.end - EPSILON) {
      return refuse("overlap", `Replacements ${sortedR[k - 1]!.id} and ${sortedR[k]!.id} overlap.`);
    }
  }
  for (const r of sortedR) {
    for (const c of cuts) {
      if (c.end > c.start && c.start < r.original.end - EPSILON && c.end > r.original.start + EPSILON) {
        return refuse("overlap", `Replacement ${r.id} overlaps a cut.`);
      }
    }
  }

  // Cuts clamped to the recording, sorted and merged.
  const merged: { start: number; end: number }[] = [];
  for (const c of cuts.map((c) => ({ start: Math.max(0, c.start), end: Math.min(durationSeconds, c.end) })).filter((c) => c.end > c.start).sort((a, b) => a.start - b.start)) {
    const last = merged[merged.length - 1];
    if (last && c.start <= last.end) last.end = Math.max(last.end, c.end);
    else merged.push({ ...c });
  }

  const items: Item[] = merged.map((c) => ({ type: "cut", ...c }));
  for (const r of sortedR) items.push({ type: "replace", start: r.original.start, end: r.original.end, r });
  for (const i of inserts) {
    if (i.at > durationSeconds || i.duration <= 0) continue;
    const removed = [...merged, ...sortedR.map((r) => r.original)].some((x) => i.at > x.start + EPSILON && i.at < x.end - EPSILON);
    if (!removed) items.push({ type: "insert", start: i.at, end: i.at, duration: i.duration });
  }
  // At the same point an insert plays before the audio that starts there.
  items.sort((a, b) => a.start - b.start || (a.type === "insert" ? -1 : 0) - (b.type === "insert" ? -1 : 0));

  const segments: RenderSegment[] = [];
  let out = 0;
  const add = (seg: Omit<RenderSegment, "outputStartSeconds" | "outputEndSeconds" | "outputStartFrame" | "outputEndFrame">, length: number) => {
    if (length <= 0) return;
    const startFrame = segments.length ? segments[segments.length - 1]!.outputEndFrame : 0;
    const endFrame = Math.round((out + length) * sampleRate);
    const next = { ...seg, outputStartSeconds: out, outputEndSeconds: out + length, outputStartFrame: startFrame, outputEndFrame: endFrame };
    out += length;
    if (endFrame <= startFrame) return;
    segments.push(next);
  };
  const plain = { gain: 1, fadeInSeconds: 0, fadeOutSeconds: 0 };
  let cursor = 0;
  const play = (to: number) => {
    if (to > cursor) add({ kind: "source", sourceStartSeconds: cursor, sourceEndSeconds: to, ...plain }, to - cursor);
  };

  for (const item of items) {
    if (item.type === "insert") {
      play(item.start);
      cursor = Math.max(cursor, item.start);
      add({ kind: "silence", sourceStartSeconds: item.start, sourceEndSeconds: item.start, ...plain }, item.duration);
    } else if (item.type === "cut") {
      play(item.start);
      cursor = Math.max(cursor, item.end);
    } else {
      play(item.start);
      const { r } = item;
      const length = r.trim.end - r.trim.start;
      const half = length / 2;
      add({
        kind: "take", takeId: r.takeId, replacementId: r.id,
        sourceStartSeconds: r.trim.start, sourceEndSeconds: r.trim.end,
        gain: Math.pow(10, (r.gainDb ?? 0) / 20),
        fadeInSeconds: Math.min(r.fadeInSeconds ?? 0, half),
        fadeOutSeconds: Math.min(r.fadeOutSeconds ?? 0, half),
      }, length);
      cursor = Math.max(cursor, item.end);
    }
  }
  play(durationSeconds);

  const outputFrames = segments.length ? segments[segments.length - 1]!.outputEndFrame : 0;
  return {
    ok: true,
    segments,
    outputDurationSeconds: out,
    outputFrames,
    identity: identityOf(input, merged, inserts, sortedR),
    format,
    source,
    durationToleranceSeconds: format === "wav" ? 1 / sampleRate : MP3_TOLERANCE_SECONDS,
  };
}

/** Everything that changes the rendered file, in a fixed order, so equal inputs give equal strings. */
function identityOf(input: RenderPlanInput, cuts: readonly Cut[], inserts: readonly Insert[], replacements: readonly ReplacementInput[]): string {
  const insertsSorted = [...inserts].sort((a, b) => a.at - b.at || a.duration - b.duration);
  return JSON.stringify([
    "punchroll-v1",
    input.durationSeconds, input.sampleRate, input.channels ?? null, input.format, input.source,
    cuts.map((c) => [c.start, c.end]),
    insertsSorted.map((i) => [i.at, i.duration]),
    replacements.map((r) => [
      r.id, r.takeId ?? null, r.takeDurationSeconds ?? null,
      r.original.start, r.original.end, r.trim.start, r.trim.end,
      r.gainDb ?? 0, r.fadeInSeconds ?? 0, r.fadeOutSeconds ?? 0,
    ]),
  ]);
}
