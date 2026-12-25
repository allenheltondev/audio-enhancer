// Replacements ("punch and roll"): stretches of the recording that play a newly recorded take instead.
// Pure logic: no React, no DOM. Unit tested in replacement.test.ts.
//
// A replacement names a take, the interval of the original audio it stands in for and the part of the
// take that plays there (its trim). The two need not be equally long, and neither recording is changed:
// without the edit the original plays again. Replacements sit beside the cuts and added pauses of
// transcript/cuts.ts, which keep their meaning.
//
// There are three clocks, all in seconds:
//   source    the original recording; cuts, added pauses and replaced intervals are placed on it
//   take      the new recording
//   rendered  the edited audio: the source without its cuts, with each added pause at its point and
//             each replaced interval played from its take
//
// Times are rounded to milliseconds before they are checked or mapped, so edits made at the same spot
// touch instead of overlapping by a rounding error. Edits may touch: two replacements can share an
// edge, a cut can start where one ends, and a pause added at either edge plays before or after the take.
// They may not overlap, because that is ambiguous: the audio would be both cut and replaced, or a pause
// would have no place in the take. validateReplacements turns those down and says what to change.
import type { Cut, Insert } from "../api/types";
import { preciseTime } from "../timeline/geometry";
import { activeInserts, mergeCuts, toEditedTime } from "../transcript/cuts";

/** A stretch of a recording, in seconds. */
interface Span { start: number; end: number }

export interface ReplacementEdit {
  /** The shape of the edit, so a later one can be told apart. */
  version: 1;
  id: string;
  /** The take that plays. */
  takeId: string;
  /** The interval of the original audio it replaces. */
  source: Span;
  /** The part of the take that plays there. */
  take: Span;
}

/** The recording the replacements are made on, and its other edits. */
export interface ReplacementContext {
  /** Length of the original audio. */
  sourceDuration: number;
  cuts?: readonly Cut[];
  inserts?: readonly Insert[];
}

export type ReplacementError = {
  /**
   * What is wrong, for code: unsupported-version, invalid-interval, invalid-id, out-of-bounds, duplicate-id,
   * overlap, cut-intersection or insert-intersection; in a save also invalid-insert or invalid-save.
   */
  code: string;
  /** What is wrong and what to do about it, for people. */
  message: string;
  /** The replacement it is about, when it has an id to name it by. */
  editId?: string;
};

/** All the edits of a recording, as saved. */
export interface ReplacementSave {
  version: 1;
  edits: ReplacementEdit[];
  cuts: Cut[];
  inserts: Insert[];
}

/** What plays at a point of the edited audio: the original, a take, or the pause added at `at`, `offset` seconds in. */
export type RenderedPoint =
  | { kind: "source"; time: number }
  | { kind: "take"; editId: string; takeId: string; takeTime: number }
  | { kind: "insert"; at: number; offset: number };

type Failure = { ok: false; errors: ReplacementError[] };

/** A saved time, rounded to the millisecond (+ 0 so that it is never -0). NaN for anything but a number. */
const ms = (seconds: unknown) => (typeof seconds === "number" ? Math.round(seconds * 1000) / 1000 + 0 : NaN);
/**
 * Takes the float error off a sum of times (3.3 - 1.1 is 2.1999999999999997), so that times that should
 * be equal are. A nanosecond is thousands of times shorter than a sample of audio.
 */
const tidy = (seconds: number) => Math.round(seconds * 1e9) / 1e9 + 0;
const lengthOf = (span: Span) => span.end - span.start;
/** Whether two spans share more than an edge. */
const overlap = (a: Span, b: Span) => Math.min(a.end, b.end) > Math.max(a.start, b.start);
const inside = (time: number, span: Span) => time > span.start && time < span.end;
const bySource = (a: ReplacementEdit, b: ReplacementEdit) => a.source.start - b.source.start;

/** The fields of any value, which has none if it is not an object. */
const fields = (value: unknown) => (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
/** The items of any value, which has none if it is not a list. */
const items = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const roundSpan = (value: unknown): Span => { const { start, end } = fields(value); return { start: ms(start), end: ms(end) }; };
const roundInsert = (value: unknown): Insert => { const { at, duration } = fields(value); return { at: ms(at), duration: ms(duration) }; };
const isName = (value: unknown): value is string => typeof value === "string" && value !== "";
const isTime = (value: unknown): value is number => typeof value === "number" && value >= 0 && value < Infinity;
const isSpan = ({ start, end }: Span) => isTime(start) && isTime(end) && end > start;

// ---------------------------------------------------------------------------------------------
// Making, checking and loading replacements. None of this throws: problems come back as errors.

/** A new replacement of `source` by `take`, rounded to milliseconds. validateReplacements says whether it fits among the others. */
export function createReplacement(input: Omit<ReplacementEdit, "version">): { ok: true; edit: ReplacementEdit } | Failure {
  const errors: ReplacementError[] = [];
  const edit = readEdit({ ...input, version: 1 }, errors);
  return edit ? { ok: true, edit } : { ok: false, errors };
}

/**
 * Checks that replacements can be used together, on this recording and beside its cuts and added pauses.
 * Returns them rounded to milliseconds and in the order they play, or everything that is in the way.
 */
export function validateReplacements(edits: readonly ReplacementEdit[], ctx: ReplacementContext): { ok: true; edits: ReplacementEdit[] } | Failure {
  const errors: ReplacementError[] = [];
  const read = readEdits(edits, errors);
  errors.push(...conflicts(read, ctx));
  return errors.length ? { ok: false, errors } : { ok: true, edits: read };
}

/**
 * Loads a save of any age as a version 1 save, rounded and sorted: one with only cuts and added pauses,
 * one whose replacements had no version yet, or a version 1 save. Anything it does not recognize is an
 * error rather than a guess. Whether the edits fit together is for validateReplacements to say: a save with
 * a conflict in it still loads, so that the conflict can be shown and fixed.
 */
export function migrateLegacySave(legacy: unknown): { ok: true; save: ReplacementSave } | Failure {
  const { version, edits, replacements, cuts, inserts } = fields(legacy);
  const fail = (code: string, message: string): Failure => ({ ok: false, errors: [{ code, message }] });
  let list: unknown;
  if (version === 1) list = edits;
  else if (version !== undefined || edits !== undefined) {
    return fail("unsupported-version", unreadable("These edits were", version));
  } else if (replacements !== undefined) list = Array.isArray(replacements) ? upgrade(replacements) : replacements;
  else if (cuts !== undefined || inserts !== undefined) list = [];
  else return fail("invalid-save", "These are not saved edits: there are no cuts, added pauses or replacements in them.");

  const errors: ReplacementError[] = [];
  const save: ReplacementSave = { version: 1, edits: readEdits(list, errors), cuts: readCuts(cuts, errors), inserts: readInserts(inserts, errors) };
  return errors.length ? { ok: false, errors } : { ok: true, save };
}

/** Reads one replacement, rounding its times, or adds what is wrong with it to `errors`. */
function readEdit(value: unknown, errors: ReplacementError[]): ReplacementEdit | undefined {
  const { version, id, takeId, source, take } = fields(value);
  const report = (code: string, message: string) => { errors.push({ code, message, ...(isName(id) ? { editId: id } : {}) }); };
  if (version !== 1) { // the rest may mean something else in another version, so it is not checked
    report("unsupported-version", unreadable("This replacement was", version));
    return undefined;
  }
  if (!isName(id) || !isName(takeId)) {
    report("invalid-id", "A replacement needs an id of its own and the id of the take it plays.");
    return undefined;
  }
  const edit: ReplacementEdit = { version, id, takeId, source: roundSpan(source), take: roundSpan(take) };
  const rule = "must start at 0 or later and end at least a millisecond after it starts.";
  if (!isSpan(edit.source)) report("invalid-interval", `The part of the recording to replace ${rule} Select it again.`);
  if (!isSpan(edit.take)) report("invalid-interval", `The part of the take to play ${rule} Trim the take again.`);
  return isSpan(edit.source) && isSpan(edit.take) ? edit : undefined;
}

/** Reads a list of replacements, in the order they play. */
function readEdits(value: unknown, errors: ReplacementError[]): ReplacementEdit[] {
  if (!Array.isArray(value)) errors.push({ code: "invalid-save", message: "The replacements must be a list." });
  return items(value).flatMap((item) => readEdit(item, errors) ?? []).sort(bySource);
}

/** Reads saved cuts by the API's rules and puts them in the form the editor loads: rounded, sorted, overlapping ones merged. */
function readCuts(value: unknown, errors: ReplacementError[]): Cut[] {
  return mergeCuts(readList("cuts", value, errors).flatMap((item, i) => {
    const { start, end } = fields(item);
    if (isTime(start) && isTime(end) && end > start) return roundSpan(item); // mergeCuts drops one that rounds to nothing
    errors.push({ code: "invalid-interval", message: `cuts[${i}] must have 0 <= start < end (seconds).` });
    return [];
  }));
}

/** Reads saved pauses. One inside a cut is kept, though it does not play: restoring the cut brings it back. */
function readInserts(value: unknown, errors: ReplacementError[]): Insert[] {
  return readList("inserts", value, errors).flatMap((item, i) => {
    const insert = roundInsert(item);
    if (isTime(insert.at) && isTime(insert.duration) && insert.duration > 0) return insert;
    errors.push({ code: "invalid-insert", message: `inserts[${i}] must have at >= 0 and a duration of at least a millisecond (seconds).` });
    return [];
  }).sort((a, b) => a.at - b.at);
}

/** A list from a save. Missing means none: there are saves from before added pauses. */
function readList(name: string, value: unknown, errors: ReplacementError[]): readonly unknown[] {
  if (value !== undefined && !Array.isArray(value)) errors.push({ code: "invalid-save", message: `${name} must be a list.` });
  return items(value);
}

/**
 * Replacements from before they had a version, in the shape they have now (not checked yet). One without
 * an id is named after the interval it replaces, so it gets the same id each time the save is loaded.
 */
function upgrade(replacements: readonly unknown[]): unknown[] {
  const old = replacements.map((item) => fields(item));
  const taken = new Set(old.map(({ id }) => id));
  return old.map(({ id, takeId, from, to, takeStart, takeEnd }) => {
    const source = roundSpan({ start: from, end: to });
    let name = id;
    if (name === undefined || name === null || name === "") {
      const base = `replacement:${source.start}:${source.end}`;
      name = base;
      for (let n = 2; taken.has(name); n++) name = `${base}:${n}`;
      taken.add(name);
    }
    return { version: 1, id: name, takeId, source, take: { start: takeStart, end: takeEnd } };
  });
}

/** The message for anything that is not version 1. Most likely a newer app saved it, so that is what to get. */
const unreadable = (what: string, version: unknown) =>
  `${what} saved in a format this app cannot read (${typeof version === "number" ? `version ${version}` : "no known version"}; it reads version 1). `
  + "Reload the page to get the latest app, then try again.";
const spanName = ({ start, end }: Span) => `from ${preciseTime(start)} to ${preciseTime(end)}`;

/** What keeps these replacements (rounded and sorted) from being used together, one error for each thing to fix. */
function conflicts(edits: readonly ReplacementEdit[], ctx: ReplacementContext): ReplacementError[] {
  const { sourceDuration, cuts, inserts } = fields(ctx);
  const sourceEnd = ms(sourceDuration);
  const removed = items(cuts).map(roundSpan);
  const pauses = items(inserts).map(roundInsert);
  const errors: ReplacementError[] = [];
  const ids = new Set<string>();
  let furthest: ReplacementEdit | undefined; // of the replacements so far, the one that ends last
  for (const edit of edits) {
    const { id, source } = edit;
    const report = (code: string, message: string) => { errors.push({ code, message, editId: id }); };
    const name = `The replacement ${spanName(source)}`;
    if (ids.has(id)) report("duplicate-id", `${name} has the same id as another one ("${id}"). Give it an id of its own.`);
    ids.add(id);
    if (Number.isNaN(sourceEnd)) {
      report("out-of-bounds", `${name} cannot be checked: the length of the recording is not known. Try again once the audio has loaded.`);
    } else if (source.end > sourceEnd) {
      report("out-of-bounds", `${name} runs past the end of the recording, at ${preciseTime(sourceEnd)}. End it there or earlier.`);
    }
    if (furthest && overlap(source, furthest.source)) {
      report("overlap", `${name} overlaps the one ${spanName(furthest.source)}. Remove one of them, or change them so that one starts where the other ends.`);
    }
    if (!furthest || source.end > furthest.source.end) furthest = edit;
    for (const cut of removed) {
      if (!overlap(source, cut)) continue;
      report("cut-intersection", `${name} overlaps the cut ${spanName(cut)}. Restore the cut, or replace a part of the recording that only touches it.`);
    }
    for (const { at } of pauses) {
      if (!inside(at, source)) continue;
      report("insert-intersection", `${name} has an added pause inside it, at ${preciseTime(at)}. Remove the pause, or start or end the replacement there.`);
    }
  }
  return errors;
}

// ---------------------------------------------------------------------------------------------
// Mapping times. These take a set that validateReplacements accepts, in any order.

/** The edits as the mapping needs them: rounded, cuts and pauses in order, and none past the end of the recording. */
function prepare(edits: readonly ReplacementEdit[], { sourceDuration, cuts, inserts }: ReplacementContext) {
  const end = tidy(sourceDuration);
  // A recording is rarely a whole number of milliseconds long, so an edge at its end may have been rounded past it.
  const clip = (span: Span): Span => ({ start: Math.min(ms(span.start), end), end: Math.min(ms(span.end), end) });
  return {
    end,
    edits: edits.map((edit) => ({ ...edit, source: clip(edit.source), take: roundSpan(edit.take) })),
    cuts: mergeCuts((cuts ?? []).map(clip)),
    inserts: (inserts ?? []).map(roundInsert).filter(({ at }) => at <= ms(end))
      .map(({ at, duration }) => ({ at: Math.min(at, end), duration })).sort((a, b) => a.at - b.at),
  };
}
type Prepared = ReturnType<typeof prepare>;

/**
 * Where the source goes on from `time` in the edited audio. toEditedTime accounts for the cuts and added
 * pauses; each take before `time` then moves it by how much longer (or shorter) it is than what it replaces.
 */
function positionOf(time: number, { edits, cuts, inserts }: Prepared): number {
  let position = toEditedTime(cuts, time, inserts);
  for (const { source, take } of edits) {
    if (source.end <= time) position += lengthOf(take) - lengthOf(source);
  }
  return tidy(position);
}

/** Where a time of a replacement's take is in the edited audio. */
const takePosition = ({ source, take }: ReplacementEdit, takeTime: number, set: Prepared) => tidy(positionOf(source.start, set) + takeTime - take.start);

/** How long the edited audio is: the source minus its cuts, plus its added pauses, with each take in place of what it replaces. */
export function renderedDuration(edits: readonly ReplacementEdit[], ctx: ReplacementContext): number {
  const set = prepare(edits, ctx);
  return positionOf(set.end, set);
}

/**
 * Source time -> rendered time, or null for audio that does not play: inside a cut or a replaced
 * interval, or outside the recording. Edges are not inside: a replaced interval starts and ends where
 * its take does. A pause added at `time` comes before the time returned, as in toEditedTime, except at the
 * end of a replaced interval: the take ends there, and the pause follows. (Where two replacements share
 * that edge it is the start of the second one, after the pause.)
 */
export function mapSourceToRendered(time: number, edits: readonly ReplacementEdit[], ctx: ReplacementContext): number | null {
  const set = prepare(edits, ctx);
  const given = tidy(time);
  if (!(given >= 0 && given <= Math.max(set.end, ms(set.end)))) return null;
  const at = Math.min(given, set.end); // the end of an edit that runs to the end may have been rounded past it
  if (set.cuts.some((cut) => inside(at, cut)) || set.edits.some(({ source }) => inside(at, source))) return null;
  const ending = set.edits.find(({ source }) => source.end === at);
  const starting = set.edits.some(({ source }) => source.start === at);
  return ending && !starting ? takePosition(ending, ending.take.end, set) : positionOf(at, set);
}

/**
 * Rendered time -> what plays there, or null outside the edited audio. At a join it is what plays next,
 * so the end of a take is already the source (or pause, or take) after it, and the point where a cut
 * was is just after the cut. The very end of the edited audio is the end of the source.
 */
export function mapRenderedToSource(time: number, edits: readonly ReplacementEdit[], ctx: ReplacementContext): RenderedPoint | null {
  const set = prepare(edits, ctx);
  const at = tidy(time);
  if (!(at >= 0)) return null;
  /** Where the source stops and goes on again, and what plays in between (nothing, at a cut). */
  type Stop = Span & { plays: number; point?: (offset: number) => RenderedPoint };
  const stops: Stop[] = [
    ...activeInserts(set.cuts, set.inserts).map((insert): Stop => ({
      start: insert.at, end: insert.at, plays: insert.duration, point: (offset) => ({ kind: "insert", at: insert.at, offset }),
    })),
    ...set.cuts.map((cut): Stop => ({ ...cut, plays: 0 })),
    ...set.edits.map(({ id, takeId, source, take }): Stop => ({
      ...source, plays: lengthOf(take), point: (offset) => ({ kind: "take", editId: id, takeId, takeTime: tidy(take.start + offset) }),
    })),
  ].sort((a, b) => a.start - b.start || a.end - b.end); // a pause plays before the cut or take that starts at its point
  let source = 0; // source time reached
  let rendered = 0; // rendered time it corresponds to
  for (const stop of stops) {
    const reached = tidy(rendered + stop.start - source);
    if (at < reached) break;
    const left = tidy(reached + stop.plays);
    if (stop.point && at < left) return stop.point(tidy(at - reached));
    rendered = left;
    source = stop.end;
  }
  const sourceTime = tidy(source + at - rendered);
  if (sourceTime > set.end) return null;
  return { kind: "source", time: sourceTime === set.end ? ctx.sourceDuration : sourceTime };
}

/** Take time -> rendered time, for the take of one replacement. Null for a time outside its trim or a replacement that is not there. */
export function mapTakeToRendered(editId: string, takeTime: number, edits: readonly ReplacementEdit[], ctx: ReplacementContext): number | null {
  const set = prepare(edits, ctx);
  const edit = set.edits.find(({ id }) => id === editId);
  const at = tidy(takeTime);
  return edit && at >= edit.take.start && at <= edit.take.end ? takePosition(edit, at, set) : null;
}
