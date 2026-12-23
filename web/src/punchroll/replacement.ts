// Pure punch-and-roll edit logic: no React, no DOM. Unit tested in replacement.test.ts.
//
// A replacement (punch and roll) re-records one interval of the source: the source
// interval [source.start, source.end) plays back as the take trim [take.start,
// take.end) instead. The two may have different lengths, so everything after the
// replacement shifts on the rendered timeline. Replacements sit alongside the
// existing cuts and inserts (../transcript/cuts): the rendered timeline is the
// source with cuts removed, inserted pauses added at their point, and each
// replacement's source interval substituted by its take trim.
//
// All times are seconds, normalized to the nearest millisecond when an edit is
// created, validated or migrated. Validation never throws: it returns
// ReplacementError values, each with a code and a human-readable message.
//
// Mapping assumes a set that passed validateReplacements. The rendered timeline is
// a run of half-open segments [start, end) — source audio, inserted pauses, take
// trims — and a point on a boundary belongs to the later segment, which is what
// makes mapRenderedToSource invert mapSourceToRendered:
// - mapSourceToRendered returns null strictly inside a cut or a replaced source
//   interval, and outside [0, sourceDuration]. At a replacement's edges it returns
//   the take's rendered start and end; anywhere else the rendered position of the
//   source segment starting there, after any insert at that point (the toEditedTime
//   convention in ../transcript/cuts). When a point is both an end and a start
//   (adjacent replacements, or a cut starting at a replacement's end), the start
//   wins. The source end maps to the rendered end.
// - mapRenderedToSource reports the segment a rendered point falls in: "take" with
//   the take time, "insert" with the pause's point and the offset into it, otherwise
//   "source". Out of range returns null; the exact rendered duration maps to the
//   source end.
// - mapTakeToRendered treats the trim as closed: take.start and take.end both map.
// - An insert at a cut's or replacement's start plays before what follows there; at
//   a replacement's end it plays after the take. One deliberate deviation from
//   toOriginalTime: at the single rendered point exactly at the end of an insert
//   sitting exactly at a cut's start, this module maps to the source segment after
//   the cut, while toOriginalTime maps to the insert point.

/** A versioned non-destructive replacement of one source interval by a take trim. */
export interface ReplacementEdit {
  version: 1;
  id: string;
  takeId: string;
  /** Original interval replaced, seconds. */
  source: { start: number; end: number };
  /** Trim inside the take, seconds. */
  take: { start: number; end: number };
}

/** The source and the edits already made to it, for validating and mapping replacements. */
export interface ReplacementContext {
  sourceDuration: number;
  cuts?: readonly { start: number; end: number }[];
  inserts?: readonly { at: number; duration: number }[];
}

export type ReplacementError = { code: string; message: string; editId?: string };

/** What migrateLegacySave produces. */
export interface MigratedSave {
  version: 1;
  edits: ReplacementEdit[];
  cuts: { start: number; end: number }[];
  inserts: { at: number; duration: number }[];
}

/** Where a rendered time comes from. */
export type RenderedPoint =
  | { kind: "source"; time: number }
  | { kind: "take"; editId: string; takeId: string; takeTime: number }
  | { kind: "insert"; at: number; offset: number };

const ms = (x: number) => Math.round(x * 1000) / 1000;
/** Float noise around a millisecond value: queries and results snap to it. */
const TOL = 1e-9;
const near = (a: number, b: number) => Math.abs(a - b) <= TOL;
/** Kills float noise on the way out; everything valid is millisecond-aligned anyway. */
const snap = (x: number) => (near(x, ms(x)) ? ms(x) : x);
/** A query time, with float noise around a millisecond value removed. */
const query = (t: number) => (near(t, ms(t)) ? ms(t) : t);

/**
 * Millisecond-rounded interval, or null after pushing an `invalid-interval` error.
 * Raw values must be finite and non-negative; the rounded interval must keep a
 * positive length (rounding can collapse a sub-millisecond interval).
 */
function checkedInterval(
  raw: unknown,
  subject: string,
  errors: ReplacementError[],
  editId?: string,
): { start: number; end: number } | null {
  const fail = (why: string) => {
    errors.push({ code: "invalid-interval", message: `${subject}: ${why}.`, ...(editId ? { editId } : {}) });
    return null;
  };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return fail("expected { start, end } in seconds");
  const { start, end } = raw as { start: unknown; end: unknown };
  if (typeof start !== "number" || !Number.isFinite(start) || typeof end !== "number" || !Number.isFinite(end)) {
    return fail("start and end must be finite numbers");
  }
  if (start < 0 || end < 0) return fail("times cannot be negative");
  const rounded = { start: ms(start), end: ms(end) };
  if (rounded.end <= rounded.start) {
    return fail(`end ${rounded.end} is not after start ${rounded.start} once rounded to milliseconds`);
  }
  return rounded;
}

/** One raw edit rounded and checked on its own; cross-edit checks happen in crossCheck. */
function normalizeEdit(raw: unknown, index: number): { edit: ReplacementEdit | null; errors: ReplacementError[] } {
  const errors: ReplacementError[] = [];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { edit: null, errors: [{ code: "invalid-edit", message: `Edit at index ${index} is not an object.` }] };
  }
  const candidate = raw as Record<string, unknown>;
  const id = typeof candidate.id === "string" && candidate.id.length > 0 ? candidate.id : undefined;
  const who = id ? `Replacement "${id}"` : `Edit at index ${index}`;
  if (candidate.version !== 1) {
    return {
      edit: null,
      errors: [
        {
          code: "unsupported-version",
          message: `${who} has version ${JSON.stringify(candidate.version)}; only version 1 is supported.`,
          ...(id ? { editId: id } : {}),
        },
      ],
    };
  }
  if (id === undefined) errors.push({ code: "invalid-edit", message: `${who} needs a non-empty string id.` });
  const takeId = typeof candidate.takeId === "string" && candidate.takeId.length > 0 ? candidate.takeId : undefined;
  if (takeId === undefined) {
    errors.push({
      code: "invalid-edit",
      message: `${who} needs a non-empty string takeId.`,
      ...(id ? { editId: id } : {}),
    });
  }
  const source = checkedInterval(candidate.source, `${who} source interval`, errors, id);
  const take = checkedInterval(candidate.take, `${who} take interval`, errors, id);
  if (errors.length > 0 || id === undefined || takeId === undefined || source === null || take === null) {
    return { edit: null, errors };
  }
  return { edit: { version: 1, id, takeId, source, take }, errors: [] };
}

/** Cuts rounded to milliseconds; unusable ones dropped (they cannot intersect anything). */
function checkedCuts(raw: unknown): { start: number; end: number }[] {
  if (!Array.isArray(raw)) return [];
  const out: { start: number; end: number }[] = [];
  for (const c of raw) {
    if (typeof c !== "object" || c === null || Array.isArray(c)) continue;
    const { start, end } = c as { start: unknown; end: unknown };
    if (typeof start !== "number" || !Number.isFinite(start) || typeof end !== "number" || !Number.isFinite(end)) continue;
    const rounded = { start: ms(start), end: ms(end) };
    if (rounded.end > rounded.start) out.push(rounded);
  }
  return out;
}

/** Inserts rounded to milliseconds; unusable ones dropped. */
function checkedInserts(raw: unknown): { at: number; duration: number }[] {
  if (!Array.isArray(raw)) return [];
  const out: { at: number; duration: number }[] = [];
  for (const i of raw) {
    if (typeof i !== "object" || i === null || Array.isArray(i)) continue;
    const { at, duration } = i as { at: unknown; duration: unknown };
    if (typeof at !== "number" || !Number.isFinite(at) || typeof duration !== "number" || !Number.isFinite(duration)) continue;
    out.push({ at: ms(at), duration: ms(duration) });
  }
  return out;
}

/** Checks that need the whole set: duplicate ids, overlaps, intersections with cuts and inserts. */
function crossCheck(
  edits: readonly ReplacementEdit[],
  cuts: readonly { start: number; end: number }[],
  inserts: readonly { at: number; duration: number }[],
): ReplacementError[] {
  const errors: ReplacementError[] = [];
  const count = new Map<string, number>();
  for (const edit of edits) count.set(edit.id, (count.get(edit.id) ?? 0) + 1);
  for (const [id, n] of count) {
    if (n > 1) {
      errors.push({ code: "duplicate-id", message: `${n} replacements share the id "${id}"; ids must be unique.`, editId: id });
    }
  }

  const byStart = [...edits].sort((a, b) => a.source.start - b.source.start || a.source.end - b.source.end);
  for (let i = 0; i < byStart.length; i++) {
    const a = byStart[i]!;
    for (let j = i + 1; j < byStart.length; j++) {
      const b = byStart[j]!;
      // Sorted by start, so once b starts at or after a's end, neither it nor
      // anything later overlaps a; sharing an endpoint is allowed.
      if (b.source.start >= a.source.end) break;
      errors.push({
        code: "overlap",
        message: `Replacements "${a.id}" ([${a.source.start}, ${a.source.end})) and "${b.id}" ([${b.source.start}, ${b.source.end})) overlap in the source; overlapping replacements are ambiguous.`,
        editId: b.id,
      });
    }
  }

  for (const edit of edits) {
    for (const cut of cuts) {
      const overlap = Math.min(edit.source.end, cut.end) - Math.max(edit.source.start, cut.start);
      if (overlap > 0) {
        errors.push({
          code: "cut-intersection",
          message: `Replacement "${edit.id}" overlaps the cut [${cut.start}, ${cut.end}) by ${overlap}s; move the cut or the replacement so they only touch.`,
          editId: edit.id,
        });
      }
    }
    for (const insert of inserts) {
      if (insert.at > edit.source.start && insert.at < edit.source.end) {
        errors.push({
          code: "insert-intersection",
          message: `Replacement "${edit.id}" has an inserted pause at ${insert.at}s strictly inside its source interval [${edit.source.start}, ${edit.source.end}); move the pause to an edge or outside.`,
          editId: edit.id,
        });
      }
    }
  }
  return errors;
}

const sortEdits = (edits: readonly ReplacementEdit[]): ReplacementEdit[] =>
  [...edits].sort(
    (a, b) => a.source.start - b.source.start || a.source.end - b.source.end || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );

/** A validated, millisecond-rounded version-1 edit. */
export function createReplacement(input: {
  id: string;
  takeId: string;
  source: { start: number; end: number };
  take: { start: number; end: number };
}): { ok: true; edit: ReplacementEdit } | { ok: false; errors: ReplacementError[] } {
  const { edit, errors } = normalizeEdit({ ...input, version: 1 }, 0);
  return edit ? { ok: true, edit } : { ok: false, errors };
}

/**
 * Validates a set of replacements against the source and the existing cuts and
 * inserts. Never throws. On success returns the edits sorted by source start,
 * rounded to milliseconds, without mutating the input.
 */
export function validateReplacements(
  edits: readonly ReplacementEdit[],
  ctx: ReplacementContext,
): { ok: true; edits: ReplacementEdit[] } | { ok: false; errors: ReplacementError[] } {
  if (!Array.isArray(edits)) {
    return { ok: false, errors: [{ code: "invalid-edit", message: "Replacements must be an array." }] };
  }
  const errors: ReplacementError[] = [];
  const duration =
    ctx && typeof ctx.sourceDuration === "number" && Number.isFinite(ctx.sourceDuration)
      ? Math.max(0, ms(ctx.sourceDuration))
      : null;
  const cuts = checkedCuts(ctx?.cuts);
  const inserts = checkedInserts(ctx?.inserts);
  const normalized: ReplacementEdit[] = [];
  edits.forEach((raw, index) => {
    const { edit, errors: own } = normalizeEdit(raw, index);
    errors.push(...own);
    if (!edit) return;
    if (duration !== null && edit.source.end > duration) {
      errors.push({
        code: "out-of-bounds",
        message: `Replacement "${edit.id}" replaces source up to ${edit.source.end}s, past the source duration of ${duration}s.`,
        editId: edit.id,
      });
      return;
    }
    normalized.push(edit);
  });
  errors.push(...crossCheck(normalized, cuts, inserts));
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, edits: sortEdits(normalized) };
}

type Segment =
  | { kind: "source"; srcStart: number; srcEnd: number; rStart: number; rEnd: number }
  | { kind: "insert"; at: number; rStart: number; rEnd: number }
  | { kind: "take"; edit: TimelineEdit; rStart: number; rEnd: number };

interface TimelineEdit extends ReplacementEdit {
  takeRenderedStart: number;
  takeRenderedEnd: number;
}

interface Timeline {
  sourceDuration: number;
  duration: number;
  segments: Segment[];
  edits: TimelineEdit[];
  cuts: { start: number; end: number }[];
  editStarting: Map<number, TimelineEdit>;
  editEnding: Map<number, TimelineEdit>;
  cutStarting: Map<number, { start: number; end: number }>;
  /** Source point -> rendered position after the inserts at that point. */
  postInsert: Map<number, number>;
}

/**
 * The rendered timeline for a set of replacements: contiguous half-open segments
 * tiling [0, duration). Defensive about the input (times rounded, cuts clipped to
 * the source and merged, inserts inside cuts dropped, edits clamped); mapping
 * assumes validateReplacements passed.
 */
function buildTimeline(edits: readonly ReplacementEdit[], ctx: ReplacementContext): Timeline {
  const rawDuration = ctx?.sourceDuration;
  const sourceDuration =
    typeof rawDuration === "number" && Number.isFinite(rawDuration) ? Math.max(0, ms(rawDuration)) : 0;

  const cuts: { start: number; end: number }[] = [];
  const sortedCuts = checkedCuts(ctx?.cuts).sort((a, b) => a.start - b.start || a.end - b.end);
  for (const c of sortedCuts) {
    const start = Math.max(0, Math.min(c.start, sourceDuration));
    const end = Math.max(0, Math.min(c.end, sourceDuration));
    if (end <= start) continue;
    const previous = cuts[cuts.length - 1];
    if (previous && start < previous.end) {
      if (end > previous.end) cuts[cuts.length - 1] = { start: previous.start, end };
    } else {
      cuts.push({ start, end });
    }
  }

  const inserts: { at: number; duration: number }[] = [];
  for (const i of checkedInserts(ctx?.inserts)) {
    if (i.duration <= 0 || i.at < 0 || i.at > sourceDuration) continue;
    // Strictly inside a cut the pause would sit in removed audio: dropped, as in activeInserts.
    if (cuts.some((c) => i.at > c.start && i.at < c.end)) continue;
    inserts.push(i);
  }
  inserts.sort((a, b) => a.at - b.at);

  const tlEdits: TimelineEdit[] = [];
  for (const raw of Array.isArray(edits) ? edits : []) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
    const e = raw as ReplacementEdit;
    const ss = e.source?.start;
    const se = e.source?.end;
    const ts = e.take?.start;
    const te = e.take?.end;
    if (
      typeof ss !== "number" || !Number.isFinite(ss) ||
      typeof se !== "number" || !Number.isFinite(se) ||
      typeof ts !== "number" || !Number.isFinite(ts) ||
      typeof te !== "number" || !Number.isFinite(te)
    ) continue;
    const source = {
      start: Math.max(0, Math.min(ms(ss), sourceDuration)),
      end: Math.max(0, Math.min(ms(se), sourceDuration)),
    };
    const take = { start: ms(ts), end: ms(te) };
    if (source.end <= source.start || take.end <= take.start) continue;
    tlEdits.push({ ...e, version: 1, source, take, takeRenderedStart: 0, takeRenderedEnd: 0 });
  }
  tlEdits.sort((a, b) => a.source.start - b.source.start || a.source.end - b.source.end);

  const points = new Set<number>([0, sourceDuration]);
  for (const c of cuts) {
    points.add(c.start);
    points.add(c.end);
  }
  for (const e of tlEdits) {
    points.add(e.source.start);
    points.add(e.source.end);
  }
  for (const i of inserts) points.add(i.at);

  const cutStarting = new Map<number, { start: number; end: number }>();
  for (const c of cuts) cutStarting.set(c.start, c);
  const editStarting = new Map<number, TimelineEdit>();
  const editEnding = new Map<number, TimelineEdit>();
  for (const e of tlEdits) {
    editStarting.set(e.source.start, e);
    editEnding.set(e.source.end, e);
  }
  const insertsAt = new Map<number, number>();
  for (const i of inserts) insertsAt.set(i.at, (insertsAt.get(i.at) ?? 0) + i.duration);

  const segments: Segment[] = [];
  const postInsert = new Map<number, number>();
  let s = 0; // source cursor
  let r = 0; // rendered cursor
  for (const p of [...points].sort((a, b) => a - b)) {
    if (p < s) continue; // inside a cut or replaced interval already skipped
    if (p > s) {
      segments.push({ kind: "source", srcStart: s, srcEnd: p, rStart: r, rEnd: snap(r + (p - s)) });
      r = snap(r + (p - s));
      s = p;
    }
    const added = insertsAt.get(p);
    if (added) {
      segments.push({ kind: "insert", at: p, rStart: r, rEnd: snap(r + added) });
      r = snap(r + added);
    }
    postInsert.set(p, r);
    const edit = editStarting.get(p);
    const cut = cutStarting.get(p);
    if (edit) {
      const takeDuration = edit.take.end - edit.take.start;
      edit.takeRenderedStart = r;
      edit.takeRenderedEnd = snap(r + takeDuration);
      segments.push({ kind: "take", edit, rStart: r, rEnd: edit.takeRenderedEnd });
      r = edit.takeRenderedEnd;
      s = edit.source.end;
    } else if (cut) {
      s = cut.end;
    }
  }
  return { sourceDuration, duration: r, segments, edits: tlEdits, cuts, editStarting, editEnding, cutStarting, postInsert };
}

/** How long the audio is once cuts, inserts and replacements are applied. */
export function renderedDuration(edits: readonly ReplacementEdit[], ctx: ReplacementContext): number {
  return buildTimeline(edits, ctx).duration;
}

/**
 * Source time -> rendered time. Null strictly inside a cut or a replaced source
 * interval, and outside [0, sourceDuration]. A replacement's start maps to its
 * take's rendered start and its end to the take's rendered end; any other point
 * maps to the rendered position of the source segment starting there, after any
 * insert at that point.
 */
export function mapSourceToRendered(
  time: number,
  edits: readonly ReplacementEdit[],
  ctx: ReplacementContext,
): number | null {
  const tl = buildTimeline(edits, ctx);
  if (typeof time !== "number" || !Number.isFinite(time)) return null;
  const t = query(time);
  if (t < 0 || t > tl.sourceDuration) return null;
  for (const c of tl.cuts) if (t > c.start && t < c.end) return null;
  for (const e of tl.edits) if (t > e.source.start && t < e.source.end) return null;
  if (t === tl.sourceDuration) return tl.duration;
  const post = tl.postInsert.get(t);
  if (post !== undefined) {
    // A point where something starts belongs to what starts there. Otherwise a
    // replacement's end maps to the take's rendered end (before any insert at
    // that point); every other point maps after its own inserts.
    if (!tl.editStarting.has(t) && !tl.cutStarting.has(t)) {
      const ending = tl.editEnding.get(t);
      if (ending) return ending.takeRenderedEnd;
    }
    return post;
  }
  for (const seg of tl.segments) {
    if (seg.kind === "source" && t > seg.srcStart && t < seg.srcEnd) return snap(seg.rStart + (t - seg.srcStart));
  }
  return null;
}

/**
 * Rendered time -> where it comes from: the source time, the take and take time,
 * or the inserted pause and the offset into it. Null out of range; the exact
 * rendered duration maps to the source end.
 */
export function mapRenderedToSource(
  time: number,
  edits: readonly ReplacementEdit[],
  ctx: ReplacementContext,
): RenderedPoint | null {
  const tl = buildTimeline(edits, ctx);
  if (typeof time !== "number" || !Number.isFinite(time)) return null;
  const t = query(time);
  if (t < 0 || t > tl.duration) return null;
  if (t === tl.duration) return { kind: "source", time: tl.sourceDuration };
  for (const seg of tl.segments) {
    if (t < seg.rStart || t >= seg.rEnd) continue;
    if (seg.kind === "source") return { kind: "source", time: snap(seg.srcStart + (t - seg.rStart)) };
    if (seg.kind === "insert") return { kind: "insert", at: seg.at, offset: snap(t - seg.rStart) };
    return {
      kind: "take",
      editId: seg.edit.id,
      takeId: seg.edit.takeId,
      takeTime: snap(seg.edit.take.start + (t - seg.rStart)),
    };
  }
  return null;
}

/**
 * Take time -> rendered time, for one replacement. The trim is closed: both
 * take.start and take.end map. Null for an unknown edit or a take time outside
 * the trim.
 */
export function mapTakeToRendered(
  editId: string,
  takeTime: number,
  edits: readonly ReplacementEdit[],
  ctx: ReplacementContext,
): number | null {
  const tl = buildTimeline(edits, ctx);
  if (typeof takeTime !== "number" || !Number.isFinite(takeTime)) return null;
  const edit = tl.edits.find((e) => e.id === editId);
  if (!edit) return null;
  const t = query(takeTime);
  if (t < edit.take.start || t > edit.take.end) return null;
  return snap(edit.takeRenderedStart + (t - edit.take.start));
}

/** One legacy `{ id?, takeId, from, to, takeStart, takeEnd }` entry as a raw version-1 edit. */
function legacyReplacement(raw: unknown, index: number): unknown {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "string" && r.id.length > 0 ? r.id : `legacy-${index}`;
  return {
    version: 1,
    id,
    takeId: r.takeId,
    source: { start: r.from, end: r.to },
    take: { start: r.takeStart, end: r.takeEnd },
  };
}

/**
 * Migrates an older save to a version-1 save: `{ cuts, inserts }` gains empty
 * edits, `{ replacements: [{ id?, takeId, from, to, takeStart, takeEnd }], cuts?,
 * inserts? }` has each replacement become a version-1 edit (a missing id gets a
 * deterministic non-empty one), and a version-1 save passes through normalized.
 * Anything else is rejected. Content is validated like validateReplacements,
 * except out-of-bounds (a save carries no source duration).
 */
export function migrateLegacySave(
  legacy: unknown,
): { ok: true; save: MigratedSave } | { ok: false; errors: ReplacementError[] } {
  if (typeof legacy !== "object" || legacy === null || Array.isArray(legacy)) {
    return {
      ok: false,
      errors: [
        { code: "invalid-save", message: "A save must be an object with cuts and inserts, optionally replacements or edits." },
      ],
    };
  }
  const save = legacy as Record<string, unknown>;
  if (save.version !== undefined && save.version !== 1) {
    return {
      ok: false,
      errors: [
        {
          code: "unsupported-version",
          message: `Save version ${JSON.stringify(save.version)} is not supported; only version 1 saves migrate.`,
        },
      ],
    };
  }
  const notArray = (field: string): { ok: false; errors: ReplacementError[] } => ({
    ok: false,
    errors: [{ code: "invalid-save", message: `Save field "${field}" must be an array.` }],
  });
  let rawEdits: unknown[] = [];
  let isLegacy = false;
  if (save.version === 1) {
    if (save.edits !== undefined) {
      if (!Array.isArray(save.edits)) return notArray("edits");
      rawEdits = save.edits;
    }
  } else if (save.replacements !== undefined) {
    if (!Array.isArray(save.replacements)) return notArray("replacements");
    rawEdits = save.replacements;
    isLegacy = true;
  } else if (save.cuts === undefined && save.inserts === undefined) {
    return {
      ok: false,
      errors: [
        {
          code: "invalid-save",
          message: "Unrecognized save: expected cuts/inserts, a replacements list, or a version 1 save with edits.",
        },
      ],
    };
  }
  if (save.cuts !== undefined && !Array.isArray(save.cuts)) return notArray("cuts");
  if (save.inserts !== undefined && !Array.isArray(save.inserts)) return notArray("inserts");

  const errors: ReplacementError[] = [];
  const edits: ReplacementEdit[] = [];
  rawEdits.forEach((raw, index) => {
    const candidate = isLegacy ? legacyReplacement(raw, index) : raw;
    if (candidate === null) {
      errors.push({
        code: "invalid-edit",
        message: `Replacement at index ${index} is not an object with takeId, from, to, takeStart and takeEnd.`,
      });
      return;
    }
    const { edit, errors: own } = normalizeEdit(candidate, index);
    errors.push(...own);
    if (edit) edits.push(edit);
  });

  const cuts: { start: number; end: number }[] = [];
  ((save.cuts as unknown[] | undefined) ?? []).forEach((raw, index) => {
    const interval = checkedInterval(raw, `Cut at index ${index}`, errors);
    if (interval) cuts.push(interval);
  });
  const inserts: { at: number; duration: number }[] = [];
  ((save.inserts as unknown[] | undefined) ?? []).forEach((raw, index) => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      errors.push({ code: "invalid-interval", message: `Insert at index ${index}: expected { at, duration } in seconds.` });
      return;
    }
    const { at, duration } = raw as { at: unknown; duration: unknown };
    if (typeof at !== "number" || !Number.isFinite(at) || typeof duration !== "number" || !Number.isFinite(duration)) {
      errors.push({ code: "invalid-interval", message: `Insert at index ${index}: at and duration must be finite numbers.` });
      return;
    }
    if (at < 0 || duration <= 0) {
      errors.push({
        code: "invalid-interval",
        message: `Insert at index ${index}: at cannot be negative and duration must be positive.`,
      });
      return;
    }
    inserts.push({ at: ms(at), duration: ms(duration) });
  });

  errors.push(...crossCheck(edits, cuts, inserts));
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    save: {
      version: 1,
      edits: sortEdits(edits),
      cuts: cuts.sort((a, b) => a.start - b.start || a.end - b.end),
      inserts: inserts.sort((a, b) => a.at - b.at || a.duration - b.duration),
    },
  };
}
