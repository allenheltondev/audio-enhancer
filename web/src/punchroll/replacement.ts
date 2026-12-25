// Punch and roll: stretches of a recording replaced by parts of other takes. Pure logic: no React, no
// DOM. Unit tested in replacement.test.ts.
//
// A replacement is an edit, like a cut: nothing that was recorded changes. It names a take, the
// interval of the original audio the take stands in for (`source`) and the part of the take that plays
// there (`take`, its trim). The two need not be equally long; what follows moves to fit.
//
// Times are seconds on one of three timelines:
// - source: the original audio. Cuts, added pauses and replaced intervals are all placed on it.
// - take: one take's own audio, from its start.
// - rendered: what plays. The source without its cuts, with each added pause at its point and each
//   replaced interval swapped for its take's trim.
//
// Saved times are whole milliseconds, so edges are rounded before they are compared. Replacements may
// share an edge, and a cut or an added pause may touch one: a pause at a replacement's start plays
// before the take, one at its end after it. A cut or pause that reaches inside a replaced interval is
// refused: it was placed on audio that no longer plays, and nothing says where in the take it belongs.
import type { Cut, Insert } from "../api/types";
import { preciseTime } from "../timeline/geometry";
import { activeInserts, mergeCuts } from "../transcript/cuts";

/** A stretch of audio, in seconds. */
export interface Interval {
  start: number;
  end: number;
}

export interface ReplacementEdit {
  /** The version of this shape. An edit of any other is refused rather than guessed at. */
  version: 1;
  id: string;
  /** The take that plays instead. */
  takeId: string;
  /** The interval of the original audio that is replaced. */
  source: Interval;
  /** The trim: the part of the take that plays there, in the take's own time. */
  take: Interval;
}

/** The recording the edits are for, with its other edits. */
export interface ReplacementContext {
  /** Length of the original audio, in seconds. */
  sourceDuration: number;
  cuts?: readonly Cut[];
  inserts?: readonly Insert[];
}

type ErrorCode =
  | "unsupported-version" // not version 1
  | "invalid-interval" // `source` or `take` is not a stretch of audio: not finite, negative or empty
  | "out-of-bounds" // runs past the end of the recording
  | "duplicate-id"
  | "overlap" // two edits replace some of the same audio
  | "cut-intersection" // a cut reaches inside a replaced interval
  | "insert-intersection" // an added pause is inside a replaced interval
  | "malformed"; // not an edit, a list or a save at all, or one with parts missing

export type ReplacementError = {
  /** One of ErrorCode, for code to tell problems apart. */
  code: string;
  /** What is wrong and what to do about it, for the user. */
  message: string;
  /** The edit it is about, when it is about one that has an id. */
  editId?: string;
};

/** Everything saved for a recording: its replacements next to its cuts and added pauses. */
export interface ReplacementSave {
  version: 1;
  edits: ReplacementEdit[];
  cuts: Cut[];
  inserts: Insert[];
}

/** What plays at a point of the rendered timeline. `offset` is how far into the added pause it is. */
export type RenderedPoint =
  | { kind: "source"; time: number }
  | { kind: "take"; editId: string; takeId: string; takeTime: number }
  | { kind: "insert"; at: number; offset: number };

type Refused = { ok: false; errors: ReplacementError[] };

const problem = (code: ErrorCode, message: string, editId?: string): ReplacementError => ({ code, message, editId });
const refuse = (...errors: ReplacementError[]): Refused => ({ ok: false, errors });

/** Rounds to a whole number, and never to -0. */
const whole = (x: number) => Math.round(x) + 0;
/** A time to the nearest millisecond, or NaN for what is not a number. */
const ms = (time: unknown) => (typeof time === "number" ? whole(time * 1000) / 1000 : NaN);

/** The fields of a value read from storage, which may turn out to be anything. */
const fields = (value: unknown) => (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
const list = (value: unknown): unknown[] => (Array.isArray(value) ? Array.from(value) : []);
const rounded = (value: unknown): Interval => ({ start: ms(fields(value).start), end: ms(fields(value).end) });

/** Whether two intervals share more than an edge. */
const overlap = (a: Interval, b: Interval) => Math.min(a.end, b.end) > Math.max(a.start, b.start);
/** "0:02.000–0:04.500", as the timeline writes a range. */
const range = ({ start, end }: Interval) => `${preciseTime(start)}–${preciseTime(end)}`;

const wrongVersion = (what: string, version: unknown, editId?: string) => {
  const saved = Number.isFinite(version) ? `version ${version}` : "an unknown version";
  return problem("unsupported-version", `${what} saved as ${saved}, and this page only reads version 1. Reload the page to update the app.`, editId);
};

// ---------------------------------------------------------------------------------------------
// Making and checking edits.

/** An interval to the millisecond, or what is wrong with it. `what` names it in the message. */
function parseInterval(value: unknown, what: string): Interval | string {
  const { start, end } = rounded(value);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return `${what} needs a start and an end, in seconds.`;
  if (start < 0) return `${what} starts before 0:00. Start it at 0:00 or later.`;
  if (end <= start) return `${what} must end after it starts. Make it at least a millisecond long.`;
  return { start, end };
}

/** One edit with its times rounded, or everything that is wrong with it on its own. */
function parseEdit(value: unknown): { ok: true; edit: ReplacementEdit } | Refused {
  const edit = fields(value);
  const id = typeof edit.id === "string" && edit.id ? edit.id : undefined;
  if (edit.version !== 1) return refuse(wrongVersion("This replacement was", edit.version, id));
  const takeId = typeof edit.takeId === "string" && edit.takeId ? edit.takeId : undefined;
  const source = parseInterval(edit.source, "The part of the recording to replace");
  const take = parseInterval(edit.take, "The part of the take to play");
  const name = typeof source === "string" ? "This replacement" : `The replacement at ${range(source)}`;
  const errors: ReplacementError[] = [];
  if (!id) errors.push(problem("malformed", `${name} has no id. Remove it and record it again.`));
  if (!takeId) errors.push(problem("malformed", `${name} does not say which take plays. Choose a take for it.`, id));
  if (typeof source === "string") errors.push(problem("invalid-interval", source, id));
  if (typeof take === "string") errors.push(problem("invalid-interval", take, id));
  if (!id || !takeId || typeof source === "string" || typeof take === "string") return refuse(...errors);
  return { ok: true, edit: { version: 1, id, takeId, source, take } };
}

/** The edits that are good on their own, sorted by where they start, and what is wrong with the rest. */
function parseEdits(values: readonly unknown[]): { edits: ReplacementEdit[]; errors: ReplacementError[] } {
  const edits: ReplacementEdit[] = [];
  const errors: ReplacementError[] = [];
  for (const value of values) {
    const result = parseEdit(value);
    if (result.ok) edits.push(result.edit);
    else errors.push(...result.errors);
  }
  return { edits: edits.sort((a, b) => a.source.start - b.source.start), errors };
}

/** Makes an edit, with its times rounded to milliseconds. Whether it fits the recording is for validateReplacements. */
export function createReplacement(input: Omit<ReplacementEdit, "version">): { ok: true; edit: ReplacementEdit } | Refused {
  return parseEdit({ ...input, version: 1 });
}

/**
 * Checks edits on their own, against each other and against the recording's cuts and added pauses.
 * Reports everything that is wrong, so it can be fixed in one go. Never throws, whatever it is given.
 * The edits come back as new objects, rounded to milliseconds and sorted by where they start.
 */
export function validateReplacements(edits: readonly ReplacementEdit[], ctx: ReplacementContext): { ok: true; edits: ReplacementEdit[] } | Refused {
  if (!Array.isArray(edits)) return refuse(problem("malformed", "The replacements are not a list."));
  const { edits: sorted, errors } = parseEdits(edits);
  const context = fields(ctx);
  const duration = ms(context.sourceDuration); // rounded like the edges, so a replacement can run to the very end
  const cuts = list(context.cuts).map(rounded); // one that is not a range overlaps nothing
  const pauses = list(context.inserts).map((insert) => ms(fields(insert).at));
  const ids = new Set<string>();
  let last: ReplacementEdit | undefined; // of the ones before, the one that ends last
  for (const edit of sorted) {
    const { id, source } = edit;
    const report = (code: ErrorCode, what: string) => errors.push(problem(code, `The replacement at ${range(source)} ${what}`, id));
    if (ids.has(id)) report("duplicate-id", `has the same id as another one, "${id}". Remove one of them, or give it an id of its own.`);
    ids.add(id);
    if (Number.isNaN(duration)) {
      report("out-of-bounds", "cannot be checked until the recording's length is known. Try again once it has loaded.");
    } else if (source.end > duration) {
      report("out-of-bounds", `runs past the end of the recording. End it at ${preciseTime(duration)} or earlier.`);
    }
    if (last && overlap(source, last.source)) {
      report("overlap", `overlaps the one at ${range(last.source)}. Shorten one so that they only touch, or remove one.`);
    }
    if (!last || source.end > last.source.end) last = edit;
    for (const cut of cuts) {
      if (overlap(source, cut)) report("cut-intersection", `overlaps the cut at ${range(cut)}. Restore the cut, or move the replacement so that they only touch.`);
    }
    for (const at of pauses) {
      if (!(at > source.start && at < source.end)) continue;
      report("insert-intersection", `has the added pause at ${preciseTime(at)} inside it. Remove the pause, or move the replacement so that it starts or ends there.`);
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true, edits: sorted };
}

// ---------------------------------------------------------------------------------------------
// Mapping times. All of it reads one layout of the rendered timeline. Edits must be a valid set, in any order.

/** Whole nanoseconds. Sums of them are exact, so edges that coincide compare equal however they were reached. */
const ns = (time: number) => whole(time * 1e9);
const toSeconds = (time: number) => time / 1e9;

/** A piece of the source and what becomes of it, in nanoseconds. */
type Piece = {
  /** Where it is on the source. An added pause is at one point of it. */
  start: number;
  end: number;
  /** How long it plays. A cut does not. */
  plays: number;
} & ({ kind: "source" | "cut" } | { kind: "take"; edit: ReplacementEdit } | { kind: "insert"; insert: Insert });

/** A piece with where it plays on the rendered timeline. */
type Span = Piece & { from: number; to: number };

/**
 * The whole source in order, piece by piece. The last piece is an empty one at the very end of the
 * source, after any pause added there.
 */
function layOut(edits: readonly ReplacementEdit[], ctx: ReplacementContext): Span[] {
  const length = ns(ctx.sourceDuration);
  // Validation compares by the millisecond, so a cut or pause it let touch a replacement may be a fraction
  // of one off its edge. Those go exactly there; other times stay as they are, up to the end of the recording.
  const edges = new Set(edits.flatMap(({ source }) => [ms(source.start), ms(source.end)]));
  const place = (time: number) => Math.min(ns(edges.has(ms(time)) ? ms(time) : time), length);
  const cuts = mergeCuts(ctx.cuts ?? []);
  const inserts = activeInserts(cuts, [...(ctx.inserts ?? [])].sort((a, b) => a.at - b.at))
    .filter((insert) => ms(insert.at) <= ms(ctx.sourceDuration));
  const pieces: Piece[] = [
    ...inserts.map((insert): Piece => ({ kind: "insert", insert, start: place(insert.at), end: place(insert.at), plays: ns(insert.duration) })),
    ...cuts.map((cut): Piece => ({ kind: "cut", start: place(cut.start), end: place(cut.end), plays: 0 })),
    ...edits.map((edit): Piece => (
      { kind: "take", edit, start: place(edit.source.start), end: place(edit.source.end), plays: ns(edit.take.end) - ns(edit.take.start) })),
    { kind: "source", start: length, end: length, plays: 0 },
  ];
  pieces.sort((a, b) => a.start - b.start); // stable, so a pause stays before the cut or take that starts at its point

  const spans: Span[] = [];
  let reached = 0; // on the source
  let played = 0; // on the rendered timeline
  const add = (piece: Piece) => {
    spans.push({ ...piece, from: played, to: played + piece.plays });
    reached = Math.max(reached, piece.end);
    played += piece.plays;
  };
  for (const piece of pieces) {
    if (piece.start > reached) add({ kind: "source", start: reached, end: piece.start, plays: piece.start - reached });
    add(piece);
  }
  return spans;
}

const lengthOf = (spans: readonly Span[]) => spans[spans.length - 1]!.to;

/** How long the audio is once cuts, added pauses and replacements are applied. */
export function renderedDuration(edits: readonly ReplacementEdit[], ctx: ReplacementContext): number {
  return toSeconds(lengthOf(layOut(edits, ctx)));
}

/** How far before a pause a time can be and still mean the pause's point, after rounding. toEditedTime allows the same. */
const SLACK = ns(0.0005);

/**
 * Where a time of the original audio plays, or null if it does not: it is inside a cut or a replaced
 * interval, or outside the recording. Edges do play. Both edges of a cut are where it was taken out; a
 * replacement's are where its take starts and ends. As in toEditedTime, a time where a pause was added
 * is after the pause, except at the end of a replacement: the take ends before the pause. An edge two
 * replacements share is the start of the second.
 */
export function mapSourceToRendered(time: number, edits: readonly ReplacementEdit[], ctx: ReplacementContext): number | null {
  const length = ns(ctx.sourceDuration);
  let t = ns(time);
  if (t > length && t <= ns(ms(ctx.sourceDuration))) t = length; // the end, rounded up as a replacement's edge there is
  if (!(t >= 0 && t <= length)) return null;
  const spans = layOut(edits, ctx);
  if (spans.some(({ kind, start, end }) => kind !== "source" && start < t && t < end)) return null;
  const here = spans.filter(({ kind, start }) => kind !== "insert" && start <= t + SLACK).pop()!; // what the source goes on with
  const ending = spans.find(({ kind, end }) => kind === "take" && end === t);
  return toSeconds(ending && here.kind !== "take" ? ending.to : here.from + (t - here.start));
}

/**
 * What plays at a rendered time, or null outside the rendered timeline. Where two pieces meet it is the
 * one that starts there; the exact end, where nothing starts, is the end of the original audio.
 */
export function mapRenderedToSource(time: number, edits: readonly ReplacementEdit[], ctx: ReplacementContext): RenderedPoint | null {
  const spans = layOut(edits, ctx);
  const t = ns(time);
  if (!(t >= 0 && t <= lengthOf(spans))) return null;
  const span = spans.find(({ to }) => t < to);
  if (!span) return { kind: "source", time: ctx.sourceDuration };
  const offset = t - span.from;
  if (span.kind === "take") {
    const { id, takeId, take } = span.edit;
    return { kind: "take", editId: id, takeId, takeTime: toSeconds(ns(take.start) + offset) };
  }
  if (span.kind === "insert") return { kind: "insert", at: span.insert.at, offset: toSeconds(offset) };
  return { kind: "source", time: toSeconds(span.start + offset) };
}

/** Where a time of a replacement's take plays, or null if it does not: there is no such edit, or its trim leaves that time out. */
export function mapTakeToRendered(editId: string, takeTime: number, edits: readonly ReplacementEdit[], ctx: ReplacementContext): number | null {
  const span = layOut(edits, ctx).find((piece) => piece.kind === "take" && piece.edit.id === editId);
  if (span?.kind !== "take") return null;
  const t = span.from + ns(takeTime) - ns(span.edit.take.start);
  return t >= span.from && t <= span.to ? toSeconds(t) : null;
}

// ---------------------------------------------------------------------------------------------
// Saves.

/** A saved cut list to the millisecond, sorted, or what is wrong with it. Missing means none. */
function parseCuts(value: unknown = []): Cut[] | string {
  if (!Array.isArray(value)) return "The saved cuts are not a list.";
  const bad = value.findIndex((cut) => {
    const { start, end } = rounded(cut);
    return !(start >= 0 && end < Infinity && cut.end > cut.start);
  });
  if (bad >= 0) return `cuts[${bad}] must have 0 <= start < end, in seconds.`;
  return mergeCuts(value.map(rounded)); // leaves out any that rounding made empty
}

/** The same for saved pauses. Saves from before there were any have no list of them. */
function parseInserts(value: unknown = []): Insert[] | string {
  if (!Array.isArray(value)) return "The saved pauses are not a list.";
  const inserts = Array.from(value, (insert) => ({ at: ms(fields(insert).at), duration: ms(fields(insert).duration) }));
  const bad = inserts.findIndex(({ at, duration }) => !(at >= 0 && at < Infinity && duration > 0 && duration < Infinity));
  if (bad >= 0) return `inserts[${bad}] must have a time of 0 or later and a length above 0, in seconds.`;
  return inserts.sort((a, b) => a.at - b.at);
}

/**
 * Replacements from before saves had a version, in the shape of version 1. One saved without an id is
 * called legacy-1, legacy-2 and so on in the order of the save, so it is the same on every load.
 */
function upgrade(replacements: readonly unknown[]): unknown[] {
  const old = Array.from(replacements, fields);
  const taken = new Set(old.map(({ id }) => id));
  let n = 0;
  const nextId = () => {
    do n++; while (taken.has(`legacy-${n}`));
    return `legacy-${n}`;
  };
  return old.map(({ id, takeId, from, to, takeStart, takeEnd }) => ({
    version: 1, id: (id ?? "") === "" ? nextId() : id, takeId, source: { start: from, end: to }, take: { start: takeStart, end: takeEnd },
  }));
}

/**
 * Reads a save of any age as version 1: one with only cuts and added pauses, one with replacements but
 * no version, or one that already is version 1. Times are rounded to milliseconds and lists sorted.
 * It only converts: whether the edits fit together and fit the recording is for validateReplacements, so
 * that a save with a conflict in it still opens and the conflict can be fixed.
 */
export function migrateLegacySave(legacy: unknown): { ok: true; save: ReplacementSave } | Refused {
  const { version, edits, replacements, cuts, inserts } = fields(legacy);
  const versioned = version !== undefined || edits !== undefined;
  if (versioned && version !== 1) return refuse(wrongVersion("These edits were", version));
  if (!versioned && replacements === undefined && cuts === undefined && inserts === undefined) {
    return refuse(problem("malformed", "These are not saved edits: there are no cuts, pauses or replacements in them."));
  }
  const saved = versioned ? edits : replacements === undefined ? [] : replacements;
  if (!Array.isArray(saved)) return refuse(problem("malformed", "The saved replacements are not a list."));

  const parsed = parseEdits(versioned ? saved : upgrade(saved));
  const savedCuts = parseCuts(cuts);
  const savedInserts = parseInserts(inserts);
  if (typeof savedCuts === "string") parsed.errors.push(problem("malformed", savedCuts));
  if (typeof savedInserts === "string") parsed.errors.push(problem("malformed", savedInserts));
  if (parsed.errors.length || typeof savedCuts === "string" || typeof savedInserts === "string") return refuse(...parsed.errors);
  return { ok: true, save: { version: 1, edits: parsed.edits, cuts: savedCuts, inserts: savedInserts } };
}
