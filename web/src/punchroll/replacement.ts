// Punch and roll, the edit model: part of a recording replaced by part of a new take. Pure: no
// React, no DOM. Unit tested in replacement.test.ts.
//
// No audio is changed. A replacement only points at some: `source` is the interval of the original
// recording that stops playing, `take` the part of the take that plays in its place. The two can
// differ in length, and then everything after them moves. Times are seconds, rounded to the
// millisecond on creating, validating and loading, so spans that meet share exactly one edge.
//
// Three clocks are involved: source time runs through the original recording (cuts, inserts and the
// transcript use it), take time through a take, and rendered time through what is heard in the end.
// renderedSegments lays the last one out and every mapping reads from it, so they cannot disagree.
// Without replacements it is the edited time of toEditedTime and toOriginalTime in cuts.ts.
//
// Cuts and added pauses may touch a replacement but not reach into it: the audio they belong to no
// longer plays there, so what they should do is ambiguous and validateReplacements refuses them. A
// pause at a replacement's start plays before the take, one at its end after it.
import type { Cut, Insert } from "../api/types";
import { preciseTime } from "../timeline/geometry";
import { EPSILON, activeInserts, mergeCuts } from "../transcript/cuts";

interface Interval {
  start: number;
  end: number;
}

/** A stretch of the original recording that plays part of a take instead. */
export interface ReplacementEdit {
  version: 1;
  id: string;
  takeId: string;
  /** The interval of the original recording that is replaced (seconds). */
  source: Interval;
  /** The part of the take that plays there (seconds into the take): its trim. */
  take: Interval;
}

/** The recording that replacements are made in, and its other edits. */
export interface ReplacementContext {
  /** Length of the original recording (seconds). */
  sourceDuration: number;
  cuts?: readonly Cut[];
  inserts?: readonly Insert[];
}

/**
 * Why replacements or a save were refused: a code for the program to act on, and a message that tells
 * the user what to do about it.
 *
 * - `unsupported-version`: a replacement or a save that is not version 1
 * - `invalid-id`: a replacement without an id, or without the id of a take
 * - `invalid-interval`: a source or take interval that is not finite, is negative or does not end after its start
 * - `out-of-bounds`: a source interval that ends after the recording does
 * - `duplicate-id`, `overlap`: replacements that share an id, or part of the recording
 * - `cut-intersection`, `insert-intersection`: a cut that overlaps a replaced interval, an added pause inside one
 * - `invalid-save`: something that is no save at all, or a list in one that cannot be read
 */
export type ReplacementError = { code: string; message: string; editId?: string };

/** What is saved for a recording: its replacements next to its cuts and added pauses. */
export interface ReplacementSave {
  version: 1;
  edits: ReplacementEdit[];
  cuts: Cut[];
  inserts: Insert[];
}

/** What plays at a point of the rendered timeline. */
export type RenderedPoint =
  | { kind: "source"; time: number }
  | { kind: "take"; editId: string; takeId: string; takeTime: number }
  /** An added pause: the source time it was added at, and how far into it the point is. */
  | { kind: "insert"; at: number; offset: number };

type Result<T> = ({ ok: true } & T) | { ok: false; errors: ReplacementError[] };

/** A time rounded to the millisecond. Adding 0 turns the -0 that a hair below zero rounds to into 0. */
const ms = (time: number) => Math.round(time * 1000) / 1000 + 0;

/** Makes a replacement. Whether it fits the recording and its other edits is for validateReplacements to say. */
export function createReplacement(input: Omit<ReplacementEdit, "version">): Result<{ edit: ReplacementEdit }> {
  const errors: ReplacementError[] = [];
  const edit = parseEdit({ ...input, version: 1 }, errors);
  return edit ? { ok: true, edit } : { ok: false, errors };
}

/**
 * Checks replacements against each other, the recording and its other edits. Returns them sorted by
 * where they start and rounded to the millisecond, or everything that is wrong with them. Leaves its
 * input alone and never throws, whatever it is given.
 */
export function validateReplacements(edits: readonly ReplacementEdit[], ctx: ReplacementContext): Result<{ edits: ReplacementEdit[] }> {
  if (!Array.isArray(edits)) return { ok: false, errors: [{ code: "invalid-save", message: "The replacements must be an array." }] };
  const errors: ReplacementError[] = [];
  const valid = edits.map((edit) => parseEdit(edit, errors)).filter((edit) => edit !== undefined)
    .sort((a, b) => a.source.start - b.source.start);

  // Everything is compared to the millisecond. What is not a number is NaN, which conflicts with nothing.
  const { sourceDuration, cuts, inserts } = fields(ctx);
  const duration = parseTime(sourceDuration);
  const removed = (Array.isArray(cuts) ? cuts : []).map(roundInterval).filter((cut) => cut.end > cut.start);
  const pauses = (Array.isArray(inserts) ? inserts : []).map((insert) => parseTime(fields(insert).at));

  const ids = new Set<string>();
  let furthest: Interval | undefined; // of the replacements so far, the interval that ends last
  for (const { id, source } of valid) {
    const where = `The replacement at ${range(source)}`;
    const fail = (code: string, message: string) => errors.push({ code, message, editId: id });
    if (ids.has(id)) fail("duplicate-id", `Two replacements have the same id, "${id}". Give one of them another.`);
    ids.add(id);
    if (!(duration > 0)) {
      fail("out-of-bounds", `${where} can't be checked: the length of the recording is not known. Try again once it has loaded.`);
    } else if (source.end > duration) {
      fail("out-of-bounds", `${where} runs past the end of the recording. Choose a part that ends at ${preciseTime(duration)} or earlier.`);
    }
    if (furthest && source.start < furthest.end) {
      fail("overlap", `${where} overlaps the one at ${range(furthest)}. Remove or shorten one of them; one can start right where the other ends.`);
    }
    if (!furthest || source.end > furthest.end) furthest = source;
    for (const cut of removed.filter(({ start, end }) => start < source.end && end > source.start)) {
      fail("cut-intersection", `${where} overlaps the cut at ${range(cut)}, so it is not clear what should play. `
        + "Restore the cut, or change the replacement to end before it or start after it.");
    }
    for (const at of pauses.filter((time) => time > source.start && time < source.end)) {
      fail("insert-intersection", `${where} has an added pause inside it, at ${preciseTime(at)}, and it is not clear where in the take that goes. `
        + "Remove the pause, or change the replacement to end or start there.");
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true, edits: valid };
}

/**
 * Reads the edits saved for a recording, whatever their age, as a version 1 save: cuts and inserts from
 * before there were replacements (or cuts alone, from before there were inserts), replacements from
 * before they had a version, or a version 1 save. Times are rounded to the millisecond and the lists
 * sorted. Anything else is refused, and so are replacements that conflict. A save does not say how long
 * the recording is, so a replacement that runs past its end is left for validateReplacements to find.
 */
export function migrateLegacySave(legacy: unknown): Result<{ save: ReplacementSave }> {
  const saved = fields(legacy);
  if (saved.version !== undefined && saved.version !== 1) return { ok: false, errors: [unsupportedVersion("These edits were", saved.version)] };
  const edits = savedReplacements(saved);
  if (!Array.isArray(edits)) {
    const message = "This is not a save this app can read. A save has a list of cuts, a list of replacements, or version 1 and a list of edits.";
    return { ok: false, errors: [{ code: "invalid-save", message }] };
  }

  const errors: ReplacementError[] = [];
  const others = { cuts: savedCuts(saved.cuts, errors), inserts: savedInserts(saved.inserts, errors) };
  const result = validateReplacements(edits, { sourceDuration: Infinity, ...others });
  if (!result.ok) errors.push(...result.errors);
  return result.ok && !errors.length ? { ok: true, save: { version: 1, edits: result.edits, ...others } } : { ok: false, errors };
}

/** The replacements in a save, in today's shape though not checked yet. Not a list when it is no save. */
function savedReplacements({ version, edits, replacements, cuts }: Record<string, unknown>): unknown {
  if (version === 1) return edits;
  if (edits !== undefined) return undefined; // they come with a version: refuse a save that lost it, don't drop them
  if (replacements !== undefined) return Array.isArray(replacements) ? fromLegacy(replacements) : undefined;
  return cuts === undefined ? undefined : [];
}

/**
 * Replacements saved before they had a version, in today's shape. One without an id gets one that
 * depends only on the save, so loading it again gives the same id.
 */
function fromLegacy(replacements: readonly unknown[]): unknown[] {
  const items = replacements.map(fields);
  const taken = new Set(items.map((item) => item.id));
  let n = 0;
  const nextId = () => {
    do n++; while (taken.has(`legacy-${n}`));
    return `legacy-${n}`;
  };
  return items.map(({ id, takeId, from, to, takeStart, takeEnd }) => ({
    version: 1, id: (id ?? "") === "" ? nextId() : id, takeId, source: { start: from, end: to }, take: { start: takeStart, end: takeEnd },
  }));
}

/** 2 to 4.5 s -> "0:02.000–0:04.500", as the timeline shows a cut. */
const range = ({ start, end }: Interval) => `${preciseTime(start)}–${preciseTime(end)}`;

const unsupportedVersion = (what: string, version: unknown): ReplacementError => ({
  code: "unsupported-version",
  message: `${what} saved in a format${typeof version === "number" ? ` (version ${version})` : ""} that this version of the app can't read. `
    + "Reload the page to get the latest version.",
});

/** The properties of a value that can be anything. */
const fields = (value: unknown) => (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;

/** A time that can be anything, rounded to the millisecond. NaN when it is not a number. */
const parseTime = (value: unknown) => (typeof value === "number" ? ms(value) : NaN);

/** An interval that can be anything, its times rounded to the millisecond. */
function roundInterval(value: unknown): Interval {
  const { start, end } = fields(value);
  return { start: parseTime(start), end: parseTime(end) };
}

/** An interval of a replacement, or undefined when it is not finite, is negative or is empty to the millisecond. */
function parseInterval(value: unknown): Interval | undefined {
  const interval = roundInterval(value);
  return interval.start >= 0 && interval.end > interval.start && interval.end < Infinity ? interval : undefined;
}

/** One replacement, rounded to the millisecond, or undefined after adding what is wrong with it to `errors`. */
function parseEdit(value: unknown, errors: ReplacementError[]): ReplacementEdit | undefined {
  const { version, id, takeId, source, take } = fields(value);
  const editId = typeof id === "string" && id ? { editId: id } : {};
  if (version !== 1) {
    errors.push({ ...unsupportedVersion("This replacement was", version), ...editId });
    return undefined;
  }
  const fail = (code: string, message: string): undefined => { errors.push({ code, message, ...editId }); };
  const ids = typeof id === "string" && id && typeof takeId === "string" && takeId ? { id, takeId }
    : fail("invalid-id", "A replacement needs an id of its own and the id of the take it plays.");
  const replaced = parseInterval(source) ?? fail("invalid-interval",
    "The part of the recording to replace must start at 0 or later and end at least a millisecond after that. Select it again.");
  const trim = parseInterval(take) ?? fail("invalid-interval",
    "The part of the take to play must start at 0 or later and end at least a millisecond after that. Trim the take again.");
  return ids && replaced && trim ? { version: 1, ...ids, source: replaced, take: trim } : undefined;
}

/** A list in a save. Missing means empty (saves from before it existed); anything else that is no list is an error. */
function savedList(value: unknown, name: string, errors: ReplacementError[]): readonly unknown[] {
  if (Array.isArray(value)) return value;
  if (value !== undefined) errors.push({ code: "invalid-save", message: `${name} must be an array.` });
  return [];
}

/** The cuts in a save, rounded, sorted and merged where they overlap. Adds the ones that make no sense to `errors`. */
function savedCuts(value: unknown, errors: ReplacementError[]): Cut[] {
  const cuts: Cut[] = [];
  for (const [i, item] of savedList(value, "cuts", errors).entries()) {
    const { start, end } = fields(item) as unknown as Cut;
    const cut = roundInterval(item);
    if (cut.start >= 0 && cut.end < Infinity && end > start) cuts.push(cut);
    else errors.push({ code: "invalid-save", message: `cuts[${i}] must have 0 <= start < end (seconds).` });
  }
  return mergeCuts(cuts); // leaves out one that rounding left nothing of
}

/** The added pauses in a save, rounded and sorted. Adds the ones that make no sense to `errors`. */
function savedInserts(value: unknown, errors: ReplacementError[]): Insert[] {
  const inserts: Insert[] = [];
  for (const [i, item] of savedList(value, "inserts", errors).entries()) {
    const at = parseTime(fields(item).at);
    const duration = parseTime(fields(item).duration);
    if (at >= 0 && at < Infinity && duration > 0 && duration < Infinity) inserts.push({ at, duration });
    else errors.push({ code: "invalid-save", message: `inserts[${i}] must have at >= 0 and duration > 0 (seconds).` });
  }
  return inserts.sort((a, b) => a.at - b.at);
}

// ---------------------------------------------------------------------------------------------
// The rendered timeline. These take a valid set of replacements (validateReplacements), in any order.

/** A stretch of the rendered timeline, start to end, that plays from..to of the source, of a take or of a pause. */
type Segment = Interval & { from: number; to: number } & Played;
type Played =
  | { kind: "source" }
  | { kind: "insert"; at: number }
  | { kind: "take"; edit: ReplacementEdit };

/**
 * `time` on another clock, which shows `to` when its own shows `from`. A whole millisecond comes out as
 * one, without the noise of floating-point sums (0.1 + 0.2) that would put it on the wrong side of an
 * edge. Any other time is moved as it is, so one a hair before an edge stays before it.
 */
function moveTime(time: number, from: number, to: number): number {
  const moved = to + (time - from);
  return time === ms(time) && Math.abs(moved - ms(moved)) < 1e-9 ? ms(moved) : moved;
}

/**
 * Everything that plays, in order and without gaps: the source with its cuts removed, its added pauses
 * at their points and its replaced intervals swapped for their takes. A pause where a cut or a
 * replacement starts plays before it. Source segments can be empty: there is one on every edge, so
 * that a time where two cuts touch, or where the recording ends in one, still has a place.
 */
function renderedSegments(edits: readonly ReplacementEdit[], { sourceDuration, cuts = [], inserts = [] }: ReplacementContext): Segment[] {
  const removed = mergeCuts(cuts);
  const pauses = activeInserts(removed, [...inserts].sort((a, b) => a.at - b.at))
    .filter((insert) => insert.at <= sourceDuration + EPSILON);
  const events: (Interval & { insert?: Insert; edit?: ReplacementEdit })[] = [
    ...removed,
    ...pauses.map((insert) => ({ start: insert.at, end: insert.at, insert })),
    ...edits.map((edit) => ({ ...edit.source, edit })),
  ];
  events.sort((a, b) => a.start - b.start || a.end - b.end);

  const segments: Segment[] = [];
  let position = 0; // source time reached
  let rendered = 0; // rendered time it corresponds to
  const play = (played: Played, from: number, to: number) => {
    const start = rendered;
    rendered = moveTime(to, from, start);
    segments.push({ ...played, from, to, start, end: rendered });
  };
  const playSource = (until: number) => {
    const from = position;
    position = Math.max(from, Math.min(until, sourceDuration));
    play({ kind: "source" }, from, position);
  };
  for (const { start, end, insert, edit } of events) {
    playSource(start);
    if (insert) play({ kind: "insert", at: insert.at }, 0, insert.duration);
    if (edit) play({ kind: "take", edit }, edit.take.start, edit.take.end);
    position = Math.max(position, Math.min(end, sourceDuration));
  }
  playSource(sourceDuration);
  return segments;
}

/** How long the audio is with every edit applied. */
export function renderedDuration(edits: readonly ReplacementEdit[], ctx: ReplacementContext): number {
  const segments = renderedSegments(edits, ctx);
  return segments[segments.length - 1]!.end;
}

/**
 * Source time -> rendered time. Null inside a cut or a replaced interval, where the source does not
 * play, and outside the recording. The edges do have a place: a cut's are where the cut was, a
 * replacement's are the start and end of its take (the start of the second one where two meet). As in
 * toEditedTime, any other time where a pause was added comes after the pause.
 */
export function mapSourceToRendered(time: number, edits: readonly ReplacementEdit[], ctx: ReplacementContext): number | null {
  let takeEnd: number | null = null;
  let rendered: number | null = null;
  for (const segment of renderedSegments(edits, ctx)) {
    const { from, to, start, end } = segment;
    if (segment.kind === "take") {
      if (time === segment.edit.source.start) return start;
      if (time === segment.edit.source.end) takeEnd = end;
    } else if (segment.kind === "source" && time <= to) {
      // The last one to reach `time` counts: the one after the pause. Like toEditedTime, let one that
      // follows on another start a hair early, for times that went through rounding.
      if (time >= (rendered === null ? from : from - EPSILON)) rendered = moveTime(Math.max(time, from), from, start);
    }
  }
  return takeEnd ?? rendered;
}

/**
 * Rendered time -> what plays from there on. Where two things meet that is the second one, so the place
 * of a cut is the audio after it. The very end is the end of the source; null outside the rendered audio.
 */
export function mapRenderedToSource(time: number, edits: readonly ReplacementEdit[], ctx: ReplacementContext): RenderedPoint | null {
  const segments = renderedSegments(edits, ctx);
  if (time === segments[segments.length - 1]!.end) return { kind: "source", time: ctx.sourceDuration };
  const segment = segments.find(({ start, end }) => time >= start && time < end);
  if (!segment) return null;
  const played = moveTime(time, segment.start, segment.from);
  if (segment.kind === "source") return { kind: "source", time: played };
  if (segment.kind === "insert") return { kind: "insert", at: segment.at, offset: played };
  return { kind: "take", editId: segment.edit.id, takeId: segment.edit.takeId, takeTime: played };
}

/** Take time -> rendered time, for one replacement. Null when there is no such replacement or its trim leaves that time out. */
export function mapTakeToRendered(editId: string, takeTime: number, edits: readonly ReplacementEdit[], ctx: ReplacementContext): number | null {
  for (const segment of renderedSegments(edits, ctx)) {
    if (segment.kind !== "take" || segment.edit.id !== editId) continue;
    return takeTime >= segment.from && takeTime <= segment.to ? moveTime(takeTime, segment.from, segment.start) : null;
  }
  return null;
}
