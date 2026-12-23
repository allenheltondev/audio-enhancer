// Pure edit logic: no React, no DOM. Unit tested in replacement.test.ts.
//
// Punch-and-roll replacements: a versioned edit that re-records an interval of the source audio and
// plays a trim of a take in its place. Replacements are non-destructive - the source interval and
// the take trim are both kept, and the rendered timeline is derived from them, the same way cuts
// and inserts derive the edited timeline in ../transcript/cuts.ts.
//
// The rendered timeline is the source with cuts removed, inserted pauses added at their point, and
// each replacement's source interval substituted by its take trim; the two may differ in length.
// An insert at a replacement's start plays before its take, one at its end after it.
//
// All times are seconds, normalized to the nearest millisecond on create, validate and migrate.
// Comparisons allow EPSILON of slack for times that went through that rounding, the same convention
// as cuts.ts. Mapping assumes a set that validateReplacements accepts; behavior on invalid sets is
// unspecified. Rendered segments are half-open: a point exactly on a boundary belongs to the segment
// starting there, so a cut's rendered point maps to just after the cut, and mapSourceToRendered
// returns null strictly inside a cut or a replaced interval. A replacement's start edge maps to the
// rendered start of its take and its end edge to the rendered end of the take - before an insert at
// that same point, which plays after the take. mapRenderedToSource maps the exact rendered duration
// to the source end. Where this module and cuts.ts could disagree (the exact end of an insert that
// sits at a cut's start), this module follows cuts.ts's documented rule that a point where a cut
// was maps to just after the cut.

/** A versioned non-destructive replacement: the source interval re-recorded, and the take trim that plays instead. */
export interface ReplacementEdit {
  version: 1;
  id: string;
  takeId: string;
  /** The original interval replaced, in seconds of the source audio. */
  source: { start: number; end: number };
  /** The trim inside the take that plays in its place, in seconds of the take. */
  take: { start: number; end: number };
}

/** What validation and mapping need besides the edits: the source length and the other timeline edits. */
export interface ReplacementContext {
  sourceDuration: number;
  cuts?: readonly { start: number; end: number }[];
  inserts?: readonly { at: number; duration: number }[];
}

export type ReplacementError = { code: string; message: string; editId?: string };

export type ReplacementCreation =
  | { ok: true; edit: ReplacementEdit }
  | { ok: false; errors: ReplacementError[] };

export type ReplacementValidation =
  | { ok: true; edits: ReplacementEdit[] }
  | { ok: false; errors: ReplacementError[] };

/** What plays at a rendered time: source audio, a replacement's take, or an inserted pause. */
export type RenderedPoint =
  | { kind: "source"; time: number }
  | { kind: "take"; editId: string; takeId: string; takeTime: number }
  | { kind: "insert"; at: number; offset: number };

/** The version-1 save shape: replacements plus the cuts and inserts they share the timeline with. */
export interface ReplacementSave {
  version: 1;
  edits: ReplacementEdit[];
  cuts: { start: number; end: number }[];
  inserts: { at: number; duration: number }[];
}

export type SaveMigration =
  | { ok: true; save: ReplacementSave }
  | { ok: false; errors: ReplacementError[] };

/** Slack for times that went through millisecond rounding (same convention as transcript/cuts.ts). */
const EPSILON = 0.0005;

/** Round to the nearest millisecond; -0 normalizes to 0. */
const ms = (x: number): number => {
  const rounded = Math.round(x * 1000) / 1000;
  return rounded === 0 ? 0 : rounded;
};

/** A number, or NaN for anything else, so junk input can never throw. */
const num = (x: unknown): number => (typeof x === "number" ? x : NaN);

function error(code: string, message: string, editId?: string): ReplacementError {
  return editId ? { code, message, editId } : { code, message };
}

/** The invalid-interval error for an interval, or null when it is usable: finite, non-negative, end after start. */
function intervalProblem(editId: string, what: string, interval: { start: number; end: number }): ReplacementError | null {
  const { start, end } = interval;
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    return error("invalid-interval", `${what} must be two finite numbers (got ${start} to ${end})`, editId);
  }
  if (start < 0 || end < 0) {
    return error("invalid-interval", `${what} must not be negative (got ${start} to ${end})`, editId);
  }
  if (!(end > start)) {
    return error("invalid-interval", `${what} end must be after its start (got ${start} to ${end})`, editId);
  }
  return null;
}

/** Read an interval out of a junk-tolerant record, rounded to milliseconds. */
function readInterval(raw: unknown): { start: number; end: number } {
  const record = (raw ?? {}) as { start?: unknown; end?: unknown };
  return { start: ms(num(record.start)), end: ms(num(record.end)) };
}

/**
 * Build a version-1 replacement from raw input, rounded to milliseconds. Only the intervals are
 * checked here (there is no context yet): finite, non-negative, end after start. Never throws.
 */
export function createReplacement(input: {
  id: string;
  takeId: string;
  source: { start: number; end: number };
  take: { start: number; end: number };
}): ReplacementCreation {
  const record = (input ?? {}) as { id?: unknown; takeId?: unknown; source?: unknown; take?: unknown };
  const id = typeof record.id === "string" ? record.id : "";
  const takeId = typeof record.takeId === "string" ? record.takeId : "";
  const source = readInterval(record.source);
  const take = readInterval(record.take);
  const errors: ReplacementError[] = [];
  const sourceProblem = intervalProblem(id, "source interval", source);
  if (sourceProblem) errors.push(sourceProblem);
  const takeProblem = intervalProblem(id, "take trim", take);
  if (takeProblem) errors.push(takeProblem);
  if (errors.length) return { ok: false, errors };
  return { ok: true, edit: { version: 1, id, takeId, source, take } };
}

/**
 * Check a set of replacements against the source and the other timeline edits, collecting every
 * problem instead of stopping at the first; never throws. On success the edits come back sorted by
 * source start, rounded to milliseconds, as fresh objects (the input is not mutated).
 *
 * Codes: unsupported-version (version is not 1), invalid-interval (non-finite, negative, or end not
 * after start, in the source interval or the take trim), out-of-bounds (source end past the source
 * duration), duplicate-id, overlap (source intervals overlapping with positive length; spans that
 * share an endpoint are allowed), cut-intersection (a cut overlapping a source interval with
 * positive length; touching an edge is allowed), insert-intersection (an inserted pause strictly
 * inside a source interval; at either edge is allowed).
 */
export function validateReplacements(
  edits: readonly ReplacementEdit[],
  ctx: ReplacementContext,
): ReplacementValidation {
  const errors: ReplacementError[] = [];
  const context = (ctx ?? {}) as Partial<ReplacementContext>;
  const duration = num(context.sourceDuration);
  const seen = new Set<string>();
  const valid: (ReplacementEdit | null)[] = [];
  const input: unknown = edits;
  const list: unknown[] = Array.isArray(input) ? input : [];
  list.forEach((raw, index) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      errors.push(error("unsupported-version", `Edit ${index + 1} is not an object; expected a version-1 replacement`));
      valid.push(null);
      return;
    }
    const e = raw as Record<string, unknown>;
    const id = typeof e.id === "string" ? e.id : "";
    if (seen.has(id)) {
      errors.push(error("duplicate-id", `Duplicate replacement id "${id}"`, id));
    } else {
      seen.add(id);
    }
    let bad = false;
    if (e.version !== 1) {
      errors.push(error("unsupported-version", `Replacement "${id}" has version ${String(e.version)}; only version 1 is supported`, id));
      bad = true;
    }
    const source = readInterval(e.source);
    const take = readInterval(e.take);
    const sourceProblem = intervalProblem(id, "source interval", source);
    if (sourceProblem) {
      errors.push(sourceProblem);
      bad = true;
    }
    const takeProblem = intervalProblem(id, "take trim", take);
    if (takeProblem) {
      errors.push(takeProblem);
      bad = true;
    }
    if (!sourceProblem && Number.isFinite(duration) && source.end > duration + EPSILON) {
      errors.push(error("out-of-bounds", `source interval end ${source.end} is past the source duration ${duration}`, id));
      bad = true;
    }
    valid.push(bad ? null : { version: 1, id, takeId: typeof e.takeId === "string" ? e.takeId : "", source, take });
  });
  const byStart = valid
    .filter((e): e is ReplacementEdit => e !== null)
    .sort((a, b) => a.source.start - b.source.start || a.source.end - b.source.end);
  // Overlaps: walk in source order keeping the edit that ends furthest.
  let furthest: ReplacementEdit | null = null;
  for (const edit of byStart) {
    if (furthest && edit.source.start < furthest.source.end - EPSILON) {
      errors.push(error(
        "overlap",
        `source interval ${edit.source.start} to ${edit.source.end} overlaps replacement "${furthest.id}" `
          + `(${furthest.source.start} to ${furthest.source.end}); replacements may touch but not overlap`,
        edit.id,
      ));
    }
    if (!furthest || edit.source.end > furthest.source.end) furthest = edit;
  }
  // Intersections with cuts and inserted pauses.
  const cutsRaw: unknown = context.cuts;
  const cuts: unknown[] = Array.isArray(cutsRaw) ? cutsRaw : [];
  const insertsRaw: unknown = context.inserts;
  const inserts: unknown[] = Array.isArray(insertsRaw) ? insertsRaw : [];
  for (const edit of byStart) {
    for (const rawCut of cuts) {
      const cut = { start: num((rawCut as { start?: unknown } | null)?.start), end: num((rawCut as { end?: unknown } | null)?.end) };
      if (!Number.isFinite(cut.start) || !Number.isFinite(cut.end)) continue;
      const overlap = Math.min(edit.source.end, cut.end) - Math.max(edit.source.start, cut.start);
      if (overlap > EPSILON) {
        errors.push(error(
          "cut-intersection",
          `source interval ${edit.source.start} to ${edit.source.end} overlaps the cut ${cut.start} to ${cut.end}; `
            + "a cut may touch a replacement's edge but not cross it",
          edit.id,
        ));
      }
    }
    for (const rawInsert of inserts) {
      const at = num((rawInsert as { at?: unknown } | null)?.at);
      const insertDuration = num((rawInsert as { duration?: unknown } | null)?.duration);
      if (!Number.isFinite(at) || !Number.isFinite(insertDuration)) continue;
      if (at > edit.source.start + EPSILON && at < edit.source.end - EPSILON) {
        errors.push(error(
          "insert-intersection",
          `the inserted pause at ${at} sits strictly inside the replaced source interval `
            + `${edit.source.start} to ${edit.source.end}; move it to an edge or outside`,
          edit.id,
        ));
      }
    }
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, edits: byStart };
}

interface PreparedEdit {
  edit: ReplacementEdit;
  start: number;
  end: number;
  takeStart: number;
  takeEnd: number;
}

interface Prepared {
  duration: number;
  cuts: { start: number; end: number }[];
  inserts: { at: number; duration: number }[];
  edits: PreparedEdit[];
}

/**
 * The context and edits in a form the timeline walk can use: finite numbers only, sorted, and
 * inserts that actually play (not strictly inside a cut, not past the source end). Mapping assumes
 * a valid set, so this guards against junk rather than validating.
 */
function prepare(edits: readonly ReplacementEdit[], ctx: ReplacementContext): Prepared {
  const context = (ctx ?? {}) as Partial<ReplacementContext>;
  const rawDuration = num(context.sourceDuration);
  const duration = Number.isFinite(rawDuration) ? Math.max(0, rawDuration) : 0;
  const cutsRaw: unknown = context.cuts;
  const cuts = (Array.isArray(cutsRaw) ? cutsRaw : [])
    .map((c) => ({ start: num(c?.start), end: num(c?.end) }))
    .filter((c) => Number.isFinite(c.start) && Number.isFinite(c.end))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const insertsRaw: unknown = context.inserts;
  const inserts = (Array.isArray(insertsRaw) ? insertsRaw : [])
    .map((i) => ({ at: num(i?.at), duration: num(i?.duration) }))
    .filter((i) => Number.isFinite(i.at) && Number.isFinite(i.duration) && i.duration > 0 && i.at <= duration + EPSILON)
    .filter((i) => !cuts.some((c) => i.at > c.start + EPSILON && i.at < c.end - EPSILON))
    .sort((a, b) => a.at - b.at);
  const editsRaw: unknown = edits;
  const prepared = (Array.isArray(editsRaw) ? editsRaw : [])
    .filter((e) => e && typeof e === "object")
    .map((e) => {
      const record = e as Record<string, unknown>;
      const source = readInterval(record.source);
      const take = readInterval(record.take);
      return { edit: e as ReplacementEdit, start: source.start, end: source.end, takeStart: take.start, takeEnd: take.end };
    })
    .filter((p) => Number.isFinite(p.start) && Number.isFinite(p.end) && Number.isFinite(p.takeStart) && Number.isFinite(p.takeEnd))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  return { duration, cuts, inserts, edits: prepared };
}

/**
 * Where a source time sits on the rendered timeline: the time itself, minus what cuts before it
 * removed, plus the inserts at or before it, plus the length change of each replacement ending at
 * or before it (its take trim standing in for its source interval).
 */
function renderedPosition(prep: Prepared, t: number): number {
  let removed = 0;
  for (const cut of prep.cuts) {
    if (cut.start >= t) break;
    removed += Math.max(0, Math.min(cut.end, t) - cut.start);
  }
  let added = 0;
  for (const insert of prep.inserts) {
    if (insert.at > t + EPSILON) break;
    added += insert.duration;
  }
  let delta = 0;
  for (const e of prep.edits) {
    if (e.end > t + EPSILON) break;
    delta += e.takeEnd - e.takeStart - (e.end - e.start);
  }
  return t - removed + added + delta;
}

type Segment =
  | { kind: "source"; rStart: number; rEnd: number; sourceStart: number }
  | { kind: "insert"; rStart: number; rEnd: number; at: number }
  | { kind: "take"; rStart: number; rEnd: number; id: string; takeId: string; takeStart: number };

/**
 * The rendered timeline as contiguous half-open segments, walked from the source: source audio,
 * inserted pauses (which play at their point, before a replacement starting there and after one
 * ending there), replacement takes, and cuts (which remove source without emitting anything).
 */
function buildTimeline(prep: Prepared): { segments: Segment[]; total: number } {
  type Event =
    | { at: number; order: 0; insert: { at: number; duration: number } }
    | { at: number; order: 1; edit: PreparedEdit }
    | { at: number; order: 2; cut: { start: number; end: number } };
  const events: Event[] = [
    ...prep.inserts.map((insert): Event => ({ at: insert.at, order: 0, insert })),
    ...prep.edits.map((edit): Event => ({ at: edit.start, order: 1, edit })),
    ...prep.cuts.map((cut): Event => ({ at: cut.start, order: 2, cut })),
  ];
  events.sort((a, b) => a.at - b.at || a.order - b.order);
  const segments: Segment[] = [];
  let t = 0; // source time reached
  let r = 0; // rendered time reached
  const emitSource = (upTo: number): void => {
    const to = Math.min(upTo, prep.duration);
    if (to > t) {
      segments.push({ kind: "source", rStart: r, rEnd: r + (to - t), sourceStart: t });
      r += to - t;
      t = to;
    }
  };
  for (const event of events) {
    emitSource(event.at);
    if (event.order === 0) {
      const d = event.insert.duration;
      segments.push({ kind: "insert", rStart: r, rEnd: r + d, at: event.insert.at });
      r += d;
    } else if (event.order === 1) {
      const e = event.edit;
      const takeDuration = e.takeEnd - e.takeStart;
      if (takeDuration > 0) {
        segments.push({
          kind: "take",
          rStart: r,
          rEnd: r + takeDuration,
          id: e.edit.id,
          takeId: e.edit.takeId,
          takeStart: e.takeStart,
        });
        r += takeDuration;
      }
      t = Math.max(t, e.end);
    } else {
      t = Math.max(t, event.cut.end);
    }
  }
  emitSource(prep.duration);
  return { segments, total: r };
}

/** How long the audio is once cuts, inserts and replacements are applied. */
export function renderedDuration(edits: readonly ReplacementEdit[], ctx: ReplacementContext): number {
  return buildTimeline(prepare(edits, ctx)).total;
}

/**
 * Source time -> rendered time. Null inside a cut or inside a replaced source interval (those
 * source points have no rendered counterpart) and outside the source. A replacement's start edge
 * maps to the rendered start of its take, its end edge to the rendered end of the take; when two
 * replacements share an endpoint, the start edge wins.
 */
export function mapSourceToRendered(
  time: number,
  edits: readonly ReplacementEdit[],
  ctx: ReplacementContext,
): number | null {
  const prep = prepare(edits, ctx);
  const raw = num(time);
  if (!Number.isFinite(raw) || raw < -EPSILON || raw > prep.duration + EPSILON) return null;
  const t = Math.min(Math.max(raw, 0), prep.duration);
  for (const cut of prep.cuts) {
    if (t > cut.start + EPSILON && t < cut.end - EPSILON) return null;
  }
  for (const e of prep.edits) {
    if (t > e.start + EPSILON && t < e.end - EPSILON) return null;
  }
  for (const e of prep.edits) {
    if (Math.abs(t - e.start) <= EPSILON) return renderedPosition(prep, e.start);
  }
  for (const e of prep.edits) {
    if (Math.abs(t - e.end) <= EPSILON) return renderedPosition(prep, e.start) + (e.takeEnd - e.takeStart);
  }
  return renderedPosition(prep, t);
}

/**
 * Rendered time -> what plays there. Points in a replacement's take report the take and the time
 * inside its trim, points in an inserted pause report the pause, everything else reports the source
 * time. Out of range is null; the exact rendered duration maps to the source end.
 */
export function mapRenderedToSource(
  time: number,
  edits: readonly ReplacementEdit[],
  ctx: ReplacementContext,
): RenderedPoint | null {
  const prep = prepare(edits, ctx);
  const raw = num(time);
  if (!Number.isFinite(raw)) return null;
  const { segments, total } = buildTimeline(prep);
  if (raw < -EPSILON || raw > total + EPSILON) return null;
  const at = Math.min(Math.max(raw, 0), total);
  if (total - at <= EPSILON) return { kind: "source", time: prep.duration };
  for (const segment of segments) {
    if (at >= segment.rStart - EPSILON && at < segment.rEnd - EPSILON) {
      const offset = Math.min(Math.max(at - segment.rStart, 0), segment.rEnd - segment.rStart);
      if (segment.kind === "source") return { kind: "source", time: segment.sourceStart + offset };
      if (segment.kind === "insert") return { kind: "insert", at: segment.at, offset };
      return { kind: "take", editId: segment.id, takeId: segment.takeId, takeTime: segment.takeStart + offset };
    }
  }
  return null;
}

/**
 * A time inside a take's trim -> rendered time, or null when the edit is unknown or the time is
 * outside the trim. The trim's edges are included (with rounding slack).
 */
export function mapTakeToRendered(
  editId: string,
  takeTime: number,
  edits: readonly ReplacementEdit[],
  ctx: ReplacementContext,
): number | null {
  const prep = prepare(edits, ctx);
  const id = typeof editId === "string" ? editId : "";
  const raw = num(takeTime);
  if (!Number.isFinite(raw)) return null;
  const prepared = prep.edits.find((e) => e.edit.id === id);
  if (!prepared) return null;
  if (raw < prepared.takeStart - EPSILON || raw > prepared.takeEnd + EPSILON) return null;
  const clamped = Math.min(Math.max(raw, prepared.takeStart), prepared.takeEnd);
  const segment = buildTimeline(prep).segments.find((s) => s.kind === "take" && s.id === id);
  if (!segment || segment.kind !== "take") return null;
  return segment.rStart + (clamped - prepared.takeStart);
}

/** The cuts and inserts of a save, rounded and sorted; malformed entries are errors. */
function parseCutsAndInserts(
  record: Record<string, unknown>,
): { ok: true; cuts: { start: number; end: number }[]; inserts: { at: number; duration: number }[] }
  | { ok: false; errors: ReplacementError[] } {
  const errors: ReplacementError[] = [];
  const cuts: { start: number; end: number }[] = [];
  const inserts: { at: number; duration: number }[] = [];
  const cutsRaw = record.cuts;
  if (cutsRaw !== undefined) {
    if (!Array.isArray(cutsRaw)) {
      errors.push(error("invalid-save", "cuts must be an array"));
    } else {
      cutsRaw.forEach((raw: unknown, i: number) => {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          errors.push(error("invalid-save", `cuts[${i}] must be an object with start and end`));
          return;
        }
        const entry = raw as Record<string, unknown>;
        const start = ms(num(entry.start));
        const end = ms(num(entry.end));
        if (!Number.isFinite(start) || !Number.isFinite(end)) {
          errors.push(error("invalid-save", `cuts[${i}] must have finite start and end`));
          return;
        }
        cuts.push({ start, end });
      });
    }
  }
  const insertsRaw = record.inserts;
  if (insertsRaw !== undefined) {
    if (!Array.isArray(insertsRaw)) {
      errors.push(error("invalid-save", "inserts must be an array"));
    } else {
      insertsRaw.forEach((raw: unknown, i: number) => {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          errors.push(error("invalid-save", `inserts[${i}] must be an object with at and duration`));
          return;
        }
        const entry = raw as Record<string, unknown>;
        const at = ms(num(entry.at));
        const duration = ms(num(entry.duration));
        if (!Number.isFinite(at) || !Number.isFinite(duration)) {
          errors.push(error("invalid-save", `inserts[${i}] must have finite at and duration`));
          return;
        }
        inserts.push({ at, duration });
      });
    }
  }
  if (errors.length) return { ok: false, errors };
  cuts.sort((a, b) => a.start - b.start || a.end - b.end);
  inserts.sort((a, b) => a.at - b.at);
  return { ok: true, cuts, inserts };
}

/**
 * Bring an older save up to version 1. `{cuts, inserts}` gains an empty edit list;
 * `{replacements: [{id?, takeId, from, to, takeStart, takeEnd}], cuts?, inserts?}` has each
 * replacement re-expressed as a version-1 edit (a missing id becomes `legacy-replacement-N`,
 * deterministic so migrating twice gives the same save); a save that already says `version: 1`
 * passes through, normalized. Anything else is rejected. Everything is rounded to milliseconds and
 * cuts and inserts come back sorted. Never throws.
 */
export function migrateLegacySave(legacy: unknown): SaveMigration {
  if (!legacy || typeof legacy !== "object" || Array.isArray(legacy)) {
    return { ok: false, errors: [error("invalid-save", "a save must be an object")] };
  }
  const record = legacy as Record<string, unknown>;
  const errors: ReplacementError[] = [];
  const parsed = parseCutsAndInserts(record);
  if (!parsed.ok) errors.push(...parsed.errors);
  const edits: ReplacementEdit[] = [];
  if ("version" in record) {
    if (record.version !== 1) {
      errors.push(error("unsupported-version", `save version ${String(record.version)} is not supported; expected version 1`));
    } else {
      const editsRaw = record.edits;
      if (editsRaw !== undefined && !Array.isArray(editsRaw)) {
        errors.push(error("invalid-save", "edits must be an array"));
      } else if (Array.isArray(editsRaw)) {
        editsRaw.forEach((raw: unknown, i: number) => {
          const where = `edits[${i}]`;
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
            errors.push(error("unsupported-version", `${where} is not a version-1 replacement edit`));
            return;
          }
          const e = raw as Record<string, unknown>;
          const id = typeof e.id === "string" ? e.id : "";
          if (e.version !== 1) {
            errors.push(error("unsupported-version", `${where} has version ${String(e.version)}; expected 1`, id));
            return;
          }
          const source = readInterval(e.source);
          const take = readInterval(e.take);
          const sourceProblem = intervalProblem(id, `${where} source interval`, source);
          const takeProblem = intervalProblem(id, `${where} take trim`, take);
          if (sourceProblem) errors.push(sourceProblem);
          if (takeProblem) errors.push(takeProblem);
          if (sourceProblem || takeProblem) return;
          edits.push({ version: 1, id, takeId: typeof e.takeId === "string" ? e.takeId : "", source, take });
        });
      }
    }
  } else if ("replacements" in record) {
    const replacementsRaw = record.replacements;
    if (!Array.isArray(replacementsRaw)) {
      errors.push(error("invalid-save", "replacements must be an array"));
    } else {
      replacementsRaw.forEach((raw: unknown, i: number) => {
        const where = `replacements[${i}]`;
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          errors.push(error("invalid-save", `${where} must be an object`));
          return;
        }
        const r = raw as Record<string, unknown>;
        const takeId = typeof r.takeId === "string" ? r.takeId : "";
        if (!takeId) {
          errors.push(error("invalid-save", `${where} must name the take it pulls from (takeId)`));
          return;
        }
        const id = typeof r.id === "string" && r.id ? r.id : `legacy-replacement-${i + 1}`;
        const source = { start: ms(num(r.from)), end: ms(num(r.to)) };
        const take = { start: ms(num(r.takeStart)), end: ms(num(r.takeEnd)) };
        const sourceProblem = intervalProblem(id, `${where} source interval (from/to)`, source);
        const takeProblem = intervalProblem(id, `${where} take trim (takeStart/takeEnd)`, take);
        if (sourceProblem) errors.push(sourceProblem);
        if (takeProblem) errors.push(takeProblem);
        if (sourceProblem || takeProblem) return;
        edits.push({ version: 1, id, takeId, source, take });
      });
    }
  } else if (!("cuts" in record) && !("inserts" in record)) {
    errors.push(error("invalid-save", "unrecognized save: expected cuts and inserts, replacements, or version 1"));
  }
  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    save: {
      version: 1,
      edits,
      cuts: parsed.ok ? parsed.cuts : [],
      inserts: parsed.ok ? parsed.inserts : [],
    },
  };
}
