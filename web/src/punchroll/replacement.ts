// Pure edit logic: no React, no DOM. Unit tested in replacement.test.ts.
//
// Punch and roll: a replacement re-records a stretch of the source and swaps it in.
// What gets saved is a versioned list of replacement edits next to the cut and
// insert lists. Each edit names the take it comes from, the interval of the
// original audio it replaces, and the trim inside the take that plays instead.
// Nothing is destructive: the source audio and the takes stay untouched, and
// removing an edit brings the original stretch back.
//
// Times are seconds, normalized to the nearest millisecond when an edit is
// created, validated or migrated, so saves stay stable. Validation never throws:
// it collects every problem it finds, each with a code and a human-readable
// message. Replacements may touch (one ends where the next starts) but may not
// overlap, and they may not cross a cut or swallow an inserted pause; an insert
// at a replacement's edge plays just outside the take.
//
// The rendered timeline is the source with the cuts removed, the inserts added
// at their point, and each replaced interval substituted by its take trim, whose
// length may differ from the interval it replaces. The mapping functions move
// between source, take and rendered times in both directions. They assume a valid
// set of edits; validateReplacements checks one.
import type { Cut, Insert } from "../api/types";

/** A versioned, non-destructive replacement of a source interval by a trim of a take. */
export interface ReplacementEdit {
  version: 1;
  id: string;
  takeId: string;
  /** Original interval replaced, seconds. */
  source: { start: number; end: number };
  /** Trim inside the take, seconds. */
  take: { start: number; end: number };
}

/** What the mappings need besides the edits: the source and the cuts and inserts already saved. */
export interface ReplacementContext {
  sourceDuration: number;
  cuts?: readonly { start: number; end: number }[];
  inserts?: readonly { at: number; duration: number }[];
}

/** One problem with an edit or a save. `code` is stable; `message` is for humans. */
export type ReplacementError = { code: string; message: string; editId?: string };

export type ReplacementResult = { ok: true; edit: ReplacementEdit } | { ok: false; errors: ReplacementError[] };

export type ValidateResult = { ok: true; edits: ReplacementEdit[] } | { ok: false; errors: ReplacementError[] };

/** Where a rendered time lies: in the source, in a take, or in an inserted pause. */
export type RenderedMapping =
  | { kind: "source"; time: number }
  | { kind: "take"; editId: string; takeId: string; takeTime: number }
  | { kind: "insert"; at: number; offset: number };

/** The current save shape: version 1, with replacements next to cuts and inserts. */
export interface ReplacementSave {
  version: 1;
  edits: ReplacementEdit[];
  cuts: Cut[];
  inserts: Insert[];
}

export type MigrateResult = { ok: true; save: ReplacementSave } | { ok: false; errors: ReplacementError[] };

// ---------------------------------------------------------------------------------------------
// Reading and normalizing times. Everything saved is rounded to the nearest millisecond.

/** Rounds to the nearest millisecond; -0 becomes 0 so two saves of the same point compare equal. */
const ms = (x: number): number => {
  const rounded = Math.round(x * 1000) / 1000;
  return rounded === 0 ? 0 : rounded;
};

const clamp = (x: number, lo: number, hi: number): number => Math.min(Math.max(x, lo), hi);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A name for messages: the edit's id when it has one, or where it sits. */
const label = (id: unknown, fallback: string): string => (typeof id === "string" && id ? `"${id}"` : fallback);

/** The editId field of an error, present only when the edit has a usable id. */
const withId = (id: unknown): { editId?: string } => (typeof id === "string" && id ? { editId: id } : {});

const asString = (value: unknown): string =>
  typeof value === "string" ? value : value === undefined || value === null ? "" : String(value);

/**
 * An interval read from unknown input: both ends finite numbers, rounded to milliseconds,
 * non-negative, and end after start. Anything else is undefined.
 */
function readPairInterval(startRaw: unknown, endRaw: unknown): { start: number; end: number } | undefined {
  if (typeof startRaw !== "number" || !Number.isFinite(startRaw)) return undefined;
  if (typeof endRaw !== "number" || !Number.isFinite(endRaw)) return undefined;
  const start = ms(startRaw);
  const end = ms(endRaw);
  if (start < 0 || end < 0 || end <= start) return undefined;
  return { start, end };
}

function readEditInterval(raw: unknown): { start: number; end: number } | undefined {
  return isObject(raw) ? readPairInterval(raw.start, raw.end) : undefined;
}

/**
 * Cuts read from unknown input: rounded, clamped to [0, limit], empties dropped, sorted, and
 * positive overlaps merged. Cuts that only touch stay separate. Malformed entries are dropped.
 */
function normCuts(raw: unknown, limit: number): Cut[] {
  if (!Array.isArray(raw)) return [];
  const cleaned: Cut[] = [];
  for (const entry of raw) {
    if (!isObject(entry)) continue;
    const startRaw = entry.start;
    const endRaw = entry.end;
    if (typeof startRaw !== "number" || !Number.isFinite(startRaw)) continue;
    if (typeof endRaw !== "number" || !Number.isFinite(endRaw)) continue;
    const start = clamp(ms(startRaw), 0, limit);
    const end = clamp(ms(endRaw), 0, limit);
    if (end > start) cleaned.push({ start, end });
  }
  cleaned.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Cut[] = [];
  for (const cut of cleaned) {
    const previous = merged[merged.length - 1];
    if (previous && cut.start < previous.end) {
      if (cut.end > previous.end) merged[merged.length - 1] = { start: previous.start, end: cut.end };
    } else {
      merged.push(cut);
    }
  }
  return merged;
}

/**
 * Inserts read from unknown input: rounded, dropped when malformed, negative, past `limit` or
 * empty, summed when several share a point, and sorted by point.
 */
function normInserts(raw: unknown, limit: number): Insert[] {
  if (!Array.isArray(raw)) return [];
  const byPoint = new Map<number, number>();
  for (const entry of raw) {
    if (!isObject(entry)) continue;
    const atRaw = entry.at;
    const durationRaw = entry.duration;
    if (typeof atRaw !== "number" || !Number.isFinite(atRaw)) continue;
    if (typeof durationRaw !== "number" || !Number.isFinite(durationRaw)) continue;
    const at = ms(atRaw);
    const duration = ms(durationRaw);
    if (at < 0 || at > limit || duration <= 0) continue;
    byPoint.set(at, (byPoint.get(at) ?? 0) + duration);
  }
  return [...byPoint]
    .map(([at, duration]) => ({ at, duration: ms(duration) }))
    .sort((a, b) => a.at - b.at);
}

/** Edits read from unknown input for the mappings: well-formed intervals only, sorted. */
function readEdits(raw: unknown): ReplacementEdit[] {
  if (!Array.isArray(raw)) return [];
  const edits: ReplacementEdit[] = [];
  for (const entry of raw) {
    if (!isObject(entry)) continue;
    const source = readEditInterval(entry.source);
    const take = readEditInterval(entry.take);
    if (!source || !take) continue;
    edits.push({ version: 1, id: asString(entry.id), takeId: asString(entry.takeId), source, take });
  }
  return edits.sort(compareEdits);
}

/** The inserts that play: those not strictly inside a cut or a replaced interval. Edges are kept. */
function playingInserts(
  cuts: readonly Cut[],
  edits: readonly ReplacementEdit[],
  inserts: readonly Insert[],
): Insert[] {
  return inserts.filter((insert) => {
    for (const cut of cuts) {
      if (cut.start < insert.at && insert.at < cut.end) return false;
    }
    for (const edit of edits) {
      if (edit.source.start < insert.at && insert.at < edit.source.end) return false;
    }
    return true;
  });
}

const compareEdits = (a: ReplacementEdit, b: ReplacementEdit): number =>
  a.source.start - b.source.start ||
  a.source.end - b.source.end ||
  (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

// ---------------------------------------------------------------------------------------------
// Validation. Never throws: every problem is collected into `errors`.

/** One edit read from unknown input, with a problem reported for each bad field. */
function readEditEntry(raw: unknown, index: number, errors: ReplacementError[]): ReplacementEdit | undefined {
  const where = `at index ${index}`;
  if (!isObject(raw)) {
    errors.push({ code: "invalid-interval", message: `Replacement ${where} is not an object.` });
    return undefined;
  }
  if (raw.version !== 1) {
    errors.push({
      code: "unsupported-version",
      message: `Replacement ${where} has version ${String(raw.version)}; only version 1 is supported.`,
      ...withId(raw.id),
    });
    return undefined;
  }
  const id = typeof raw.id === "string" && raw.id ? raw.id : undefined;
  const takeId = typeof raw.takeId === "string" && raw.takeId ? raw.takeId : undefined;
  const source = readEditInterval(raw.source);
  const take = readEditInterval(raw.take);
  if (id === undefined) {
    errors.push({ code: "invalid-interval", message: `Replacement ${where} needs a non-empty string id.` });
  }
  if (takeId === undefined) {
    errors.push({
      code: "invalid-interval",
      message: `Replacement ${label(id, where)} needs a non-empty string takeId.`,
      ...withId(id),
    });
  }
  if (!source) {
    errors.push({
      code: "invalid-interval",
      message: `Replacement ${label(id, where)} needs a source interval with finite, non-negative start < end, in seconds.`,
      ...withId(id),
    });
  }
  if (!take) {
    errors.push({
      code: "invalid-interval",
      message: `Replacement ${label(id, where)} needs a take interval with finite, non-negative start < end, in seconds.`,
      ...withId(id),
    });
  }
  if (id === undefined || takeId === undefined || !source || !take) return undefined;
  return { version: 1, id, takeId, source, take };
}

/** Builds a version-1 edit from raw input, rounded to milliseconds. Never throws. */
export function createReplacement(input: {
  id: string;
  takeId: string;
  source: { start: number; end: number };
  take: { start: number; end: number };
}): ReplacementResult {
  const errors: ReplacementError[] = [];
  const raw: unknown = input;
  if (!isObject(raw)) {
    return {
      ok: false,
      errors: [
        {
          code: "invalid-interval",
          message: "A replacement needs an id, a takeId, and source and take intervals.",
        },
      ],
    };
  }
  const id = typeof raw.id === "string" && raw.id ? raw.id : undefined;
  const takeId = typeof raw.takeId === "string" && raw.takeId ? raw.takeId : undefined;
  const source = readEditInterval(raw.source);
  const take = readEditInterval(raw.take);
  if (id === undefined) {
    errors.push({ code: "invalid-interval", message: "A replacement needs a non-empty string id." });
  }
  if (takeId === undefined) {
    errors.push({
      code: "invalid-interval",
      message: `Replacement ${label(id, "without an id")} needs a non-empty string takeId.`,
      ...withId(id),
    });
  }
  if (!source) {
    errors.push({
      code: "invalid-interval",
      message: `Replacement ${label(id, "without an id")} needs a source interval with finite, non-negative start < end, in seconds.`,
      ...withId(id),
    });
  }
  if (!take) {
    errors.push({
      code: "invalid-interval",
      message: `Replacement ${label(id, "without an id")} needs a take interval with finite, non-negative start < end, in seconds.`,
      ...withId(id),
    });
  }
  if (id === undefined || takeId === undefined || !source || !take) return { ok: false, errors };
  return { ok: true, edit: { version: 1, id, takeId, source, take } };
}

/**
 * Checks a set of edits against each other and against the context's cuts and inserts, and
 * returns them sorted by source start, rounded, as fresh copies. Adjacent spans that share an
 * endpoint are allowed; overlaps, cut crossings and inserts strictly inside a replacement are not.
 */
export function validateReplacements(edits: readonly ReplacementEdit[], ctx: ReplacementContext): ValidateResult {
  const errors: ReplacementError[] = [];
  const list: unknown = edits;
  if (!Array.isArray(list)) {
    return {
      ok: false,
      errors: [{ code: "invalid-interval", message: "Replacements must be an array of edits." }],
    };
  }
  const rawCtx: unknown = ctx;
  const context: Record<string, unknown> = isObject(rawCtx) ? rawCtx : {};
  const durationRaw = context.sourceDuration;
  const sourceDuration = typeof durationRaw === "number" ? durationRaw : NaN;
  const checkBounds = Number.isFinite(sourceDuration) && sourceDuration >= 0;
  const limit = checkBounds ? sourceDuration : Infinity;

  const usable: ReplacementEdit[] = [];
  const seen = new Set<string>();
  list.forEach((raw: unknown, index: number) => {
    const edit = readEditEntry(raw, index, errors);
    if (!edit) return;
    if (checkBounds && edit.source.end > sourceDuration) {
      errors.push({
        code: "out-of-bounds",
        message: `Replacement "${edit.id}" replaces source up to ${edit.source.end}s, past the source duration of ${sourceDuration}s.`,
        editId: edit.id,
      });
    }
    if (seen.has(edit.id)) {
      errors.push({
        code: "duplicate-id",
        message: `Replacement id "${edit.id}" is used more than once; give each replacement its own id.`,
        editId: edit.id,
      });
    }
    seen.add(edit.id);
    usable.push(edit);
  });

  for (let i = 0; i < usable.length; i++) {
    for (let j = i + 1; j < usable.length; j++) {
      const a = usable[i]!;
      const b = usable[j]!;
      if (Math.min(a.source.end, b.source.end) - Math.max(a.source.start, b.source.start) > 0) {
        errors.push({
          code: "overlap",
          message: `Replacements "${a.id}" and "${b.id}" replace overlapping source intervals; adjacent replacements may share an endpoint but not overlap.`,
          editId: b.id,
        });
      }
    }
  }

  const cuts = normCuts(context.cuts, limit);
  for (const edit of usable) {
    for (const cut of cuts) {
      if (Math.min(edit.source.end, cut.end) - Math.max(edit.source.start, cut.start) > 0) {
        errors.push({
          code: "cut-intersection",
          message: `Replacement "${edit.id}" overlaps the cut from ${cut.start}s to ${cut.end}s; a replacement may touch a cut's edge but not cross it.`,
          editId: edit.id,
        });
      }
    }
  }

  const inserts = normInserts(context.inserts, limit);
  for (const edit of usable) {
    for (const insert of inserts) {
      if (edit.source.start < insert.at && insert.at < edit.source.end) {
        errors.push({
          code: "insert-intersection",
          message: `Replacement "${edit.id}" contains the inserted pause at ${insert.at}s; move the pause to an edge of the replacement or outside it.`,
          editId: edit.id,
        });
      }
    }
  }

  if (errors.length) return { ok: false, errors };
  const sorted: ReplacementEdit[] = usable.sort(compareEdits).map(
    (edit): ReplacementEdit => ({
      version: 1,
      id: edit.id,
      takeId: edit.takeId,
      source: { start: edit.source.start, end: edit.source.end },
      take: { start: edit.take.start, end: edit.take.end },
    }),
  );
  return { ok: true, edits: sorted };
}

// ---------------------------------------------------------------------------------------------
// The rendered timeline. One walk over the source produces contiguous blocks covering
// [0, duration); every mapping is answered from them.

type Block =
  | { kind: "source"; start: number; end: number; rendered: number }
  | { kind: "insert"; at: number; duration: number; rendered: number }
  | { kind: "take"; edit: ReplacementEdit; rendered: number };

type Item =
  | { at: number; order: 0; insert: Insert }
  | { at: number; order: 1; cut: Cut; index: number }
  | { at: number; order: 2; edit: ReplacementEdit };

interface Timeline {
  sourceDuration: number;
  cuts: Cut[];
  inserts: Insert[];
  edits: ReplacementEdit[];
  blocks: Block[];
  duration: number;
  /** Rendered time each cut's start maps to, by index into `cuts`. */
  cutRendered: number[];
  /** Rendered start of each edit's take, by edit id. */
  takeStarts: Map<string, number>;
}

/**
 * The rendered timeline as a walk over the source. Items are visited in source order; at the
 * same point an insert plays before a cut, which plays before a replacement's take (an insert at
 * a cut's start plays first, as in cuts.ts). Reading is defensive: malformed input is dropped
 * rather than thrown on, since the mappings assume a valid set but must not crash on one.
 */
function buildTimeline(rawEdits: unknown, rawCtx: unknown): Timeline {
  const context: Record<string, unknown> = isObject(rawCtx) ? rawCtx : {};
  const durationRaw = context.sourceDuration;
  const sourceDuration =
    typeof durationRaw === "number" && Number.isFinite(durationRaw) && durationRaw > 0 ? durationRaw : 0;
  const cuts = normCuts(context.cuts, sourceDuration);
  const edits = readEdits(rawEdits);
  const inserts = playingInserts(cuts, edits, normInserts(context.inserts, sourceDuration));

  const items: Item[] = [];
  for (const insert of inserts) items.push({ at: insert.at, order: 0, insert });
  cuts.forEach((cut, index) => {
    items.push({ at: cut.start, order: 1, cut, index });
  });
  for (const edit of edits) items.push({ at: edit.source.start, order: 2, edit });
  items.sort((a, b) => a.at - b.at || a.order - b.order);

  const blocks: Block[] = [];
  const cutRendered: number[] = [];
  const takeStarts = new Map<string, number>();
  let source = 0;
  let rendered = 0;
  for (const item of items) {
    const at = clamp(item.at, source, sourceDuration);
    if (at > source) {
      blocks.push({ kind: "source", start: source, end: at, rendered });
      rendered += at - source;
      source = at;
    }
    if (item.order === 0) {
      blocks.push({ kind: "insert", at, duration: item.insert.duration, rendered });
      rendered += item.insert.duration;
    } else if (item.order === 1) {
      cutRendered[item.index] = rendered;
      source = clamp(Math.max(source, item.cut.end), 0, sourceDuration);
    } else {
      blocks.push({ kind: "take", edit: item.edit, rendered });
      if (!takeStarts.has(item.edit.id)) takeStarts.set(item.edit.id, rendered);
      rendered += item.edit.take.end - item.edit.take.start;
      source = clamp(Math.max(source, item.edit.source.end), 0, sourceDuration);
    }
  }
  if (source < sourceDuration) {
    blocks.push({ kind: "source", start: source, end: sourceDuration, rendered });
    rendered += sourceDuration - source;
  }
  return { sourceDuration, cuts, inserts, edits, blocks, duration: rendered, cutRendered, takeStarts };
}

/** How long the audio is once cuts, inserts and replacements are applied. */
export function renderedDuration(edits: readonly ReplacementEdit[], ctx: ReplacementContext): number {
  return buildTimeline(edits, ctx).duration;
}

/**
 * Source time -> rendered time. Null outside the source, strictly inside a cut, or strictly
 * inside a replaced interval. A replacement's start maps to the rendered start of its take and
 * its end to the rendered end; where two edits share an endpoint, the start rule wins. The
 * source's end maps to the rendered duration.
 */
export function mapSourceToRendered(
  time: number,
  edits: readonly ReplacementEdit[],
  ctx: ReplacementContext,
): number | null {
  const timeline = buildTimeline(edits, ctx);
  const sourceDuration = timeline.sourceDuration;
  if (!Number.isFinite(time) || time < 0 || time > sourceDuration) return null;
  if (time === sourceDuration) return timeline.duration;
  for (let i = 0; i < timeline.cuts.length; i++) {
    const cut = timeline.cuts[i]!;
    if (cut.start < time && time < cut.end) return null;
  }
  for (const edit of timeline.edits) {
    if (time === edit.source.start) return timeline.takeStarts.get(edit.id) ?? null;
  }
  for (const edit of timeline.edits) {
    if (time === edit.source.end) {
      const start = timeline.takeStarts.get(edit.id);
      return start === undefined ? null : start + (edit.take.end - edit.take.start);
    }
  }
  for (const edit of timeline.edits) {
    if (edit.source.start < time && time < edit.source.end) return null;
  }
  for (let i = 0; i < timeline.cuts.length; i++) {
    const cut = timeline.cuts[i]!;
    if (time === cut.start) return timeline.cutRendered[i] ?? null;
  }
  for (const block of timeline.blocks) {
    if (block.kind === "source" && block.start <= time && time < block.end) {
      return block.rendered + (time - block.start);
    }
  }
  return null;
}

/**
 * Rendered time -> where it lies. Points in a take report the take and the take time, points in
 * an inserted pause report the pause, everything else reports the source time. Out of range is
 * null; the exact rendered duration maps to the source's end.
 */
export function mapRenderedToSource(
  time: number,
  edits: readonly ReplacementEdit[],
  ctx: ReplacementContext,
): RenderedMapping | null {
  const timeline = buildTimeline(edits, ctx);
  if (!Number.isFinite(time) || time < 0 || time > timeline.duration) return null;
  if (time === timeline.duration) return { kind: "source", time: timeline.sourceDuration };
  for (const block of timeline.blocks) {
    let length: number;
    if (block.kind === "source") length = block.end - block.start;
    else if (block.kind === "insert") length = block.duration;
    else length = block.edit.take.end - block.edit.take.start;
    if (time < block.rendered || time >= block.rendered + length) continue;
    if (block.kind === "source") return { kind: "source", time: block.start + (time - block.rendered) };
    if (block.kind === "insert") return { kind: "insert", at: block.at, offset: time - block.rendered };
    return {
      kind: "take",
      editId: block.edit.id,
      takeId: block.edit.takeId,
      takeTime: block.edit.take.start + (time - block.rendered),
    };
  }
  return null;
}

/** Take time -> rendered time. Null for an unknown edit or a take time outside the trim. */
export function mapTakeToRendered(
  editId: string,
  takeTime: number,
  edits: readonly ReplacementEdit[],
  ctx: ReplacementContext,
): number | null {
  const timeline = buildTimeline(edits, ctx);
  if (!Number.isFinite(takeTime)) return null;
  const edit = timeline.edits.find((candidate) => candidate.id === editId);
  if (!edit) return null;
  if (takeTime < edit.take.start || takeTime > edit.take.end) return null;
  const start = timeline.takeStarts.get(edit.id);
  if (start === undefined) return null;
  return start + (takeTime - edit.take.start);
}

// ---------------------------------------------------------------------------------------------
// Loading saves.

/** The edits of a version-1 save, each read like a validation entry. */
function readSaveEdits(raw: unknown, errors: ReplacementError[]): ReplacementEdit[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    errors.push({
      code: "invalid-save",
      message: "Save field edits must be an array of version-1 replacements.",
    });
    return [];
  }
  const edits: ReplacementEdit[] = [];
  raw.forEach((entry: unknown, index: number) => {
    // A save that declares version 1 carries version-1 edits; accept one that omits the field.
    const normalized = isObject(entry) && entry.version === undefined ? { ...entry, version: 1 } : entry;
    const edit = readEditEntry(normalized, index, errors);
    if (edit) edits.push(edit);
  });
  return edits;
}

function readCutsField(raw: unknown, errors: ReplacementError[]): Cut[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    errors.push({ code: "invalid-save", message: "Save field cuts must be an array of {start, end} ranges." });
    return [];
  }
  return normCuts(raw, Infinity);
}

function readInsertsField(raw: unknown, errors: ReplacementError[]): Insert[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    errors.push({
      code: "invalid-save",
      message: "Save field inserts must be an array of {at, duration} pauses.",
    });
    return [];
  }
  return normInserts(raw, Infinity);
}

/**
 * Brings an older save to version 1. `{cuts, inserts}` gains an empty edit list; a
 * `replacements` list of `{id?, takeId, from, to, takeStart, takeEnd}` becomes version-1 edits
 * (a missing id gets a deterministic one); an already-version-1 save passes through normalized.
 * Anything else is rejected. Only intervals are checked here, not how edits relate to each other.
 */
export function migrateLegacySave(legacy: unknown): MigrateResult {
  const errors: ReplacementError[] = [];
  if (!isObject(legacy)) {
    return {
      ok: false,
      errors: [
        {
          code: "invalid-save",
          message: "A save must be an object with cuts and inserts, plus replacements or edits.",
        },
      ],
    };
  }
  const version = legacy.version;
  const replacements = legacy.replacements;
  let edits: ReplacementEdit[] = [];
  if (version !== undefined) {
    if (version !== 1) {
      return {
        ok: false,
        errors: [
          {
            code: "unsupported-version",
            message: `Save version ${String(version)} is not supported; only version 1 is.`,
          },
        ],
      };
    }
    edits = readSaveEdits(legacy.edits, errors);
  } else if (replacements !== undefined) {
    if (!Array.isArray(replacements)) {
      errors.push({
        code: "invalid-save",
        message: "Save field replacements must be an array of legacy replacements.",
      });
    } else {
      replacements.forEach((entry: unknown, index: number) => {
        if (!isObject(entry)) {
          errors.push({
            code: "invalid-save",
            message: `Legacy replacement at index ${index} is not an object.`,
          });
          return;
        }
        const takeId = typeof entry.takeId === "string" && entry.takeId ? entry.takeId : undefined;
        if (takeId === undefined) {
          errors.push({
            code: "invalid-save",
            message: `Legacy replacement at index ${index} needs a non-empty string takeId.`,
          });
          return;
        }
        const id = typeof entry.id === "string" && entry.id ? entry.id : `legacy-replacement-${index + 1}`;
        const source = readPairInterval(entry.from, entry.to);
        const take = readPairInterval(entry.takeStart, entry.takeEnd);
        if (!source) {
          errors.push({
            code: "invalid-interval",
            message: `Legacy replacement ${label(entry.id, `at index ${index}`)} needs from < to, both finite and non-negative, in seconds.`,
            ...withId(entry.id),
          });
        }
        if (!take) {
          errors.push({
            code: "invalid-interval",
            message: `Legacy replacement ${label(entry.id, `at index ${index}`)} needs takeStart < takeEnd, both finite and non-negative, in seconds.`,
            ...withId(entry.id),
          });
        }
        if (!source || !take) return;
        edits.push({ version: 1, id, takeId, source, take });
      });
    }
  } else if (legacy.cuts === undefined && legacy.inserts === undefined) {
    return {
      ok: false,
      errors: [
        {
          code: "invalid-save",
          message: "A save needs cuts or inserts, and optionally replacements; found none of them.",
        },
      ],
    };
  }
  const cuts = readCutsField(legacy.cuts, errors);
  const inserts = readInsertsField(legacy.inserts, errors);
  if (errors.length) return { ok: false, errors };
  return { ok: true, save: { version: 1, edits: edits.sort(compareEdits), cuts, inserts } };
}
