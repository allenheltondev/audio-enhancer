// Non-destructive replacements ("punch and roll"): a replacement swaps an
// interval of the original recording for a trimmed part of another take.
// All times are seconds, normalized to the nearest millisecond.

export interface ReplacementEdit {
  version: 1;
  id: string;
  takeId: string;
  /** Original interval replaced, seconds. */
  source: { start: number; end: number };
  /** Trim inside the take, seconds. */
  take: { start: number; end: number };
}

export interface ReplacementContext {
  sourceDuration: number;
  cuts?: readonly { start: number; end: number }[];
  inserts?: readonly { at: number; duration: number }[];
}

export type ReplacementError = { code: string; message: string; editId?: string };

type Interval = { start: number; end: number };
type Insert = { at: number; duration: number };

export type RenderedPosition =
  | { kind: "source"; time: number }
  | { kind: "take"; editId: string; takeId: string; takeTime: number }
  | { kind: "insert"; at: number; offset: number };

export interface ReplacementSave {
  version: 1;
  edits: ReplacementEdit[];
  cuts: Interval[];
  inserts: Insert[];
}

/** Rounds to the nearest millisecond. */
export function normalizeTime(t: number): number {
  const r = Math.round(t * 1000) / 1000;
  return r === 0 ? 0 : r;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isTime = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

function intervalError(label: string, v: unknown, editId?: string): ReplacementError | null {
  const iv = isRecord(v) ? v : {};
  if (!isTime(iv.start) || !isTime(iv.end)) {
    return {
      code: "invalid-interval",
      message: `The ${label} interval needs a finite start and end of 0 seconds or more.`,
      editId,
    };
  }
  if (normalizeTime(iv.end) <= normalizeTime(iv.start)) {
    return {
      code: "invalid-interval",
      message: `The ${label} interval must end after it starts (start ${iv.start}s, end ${iv.end}s).`,
      editId,
    };
  }
  return null;
}

function normalizeEdit(e: ReplacementEdit): ReplacementEdit {
  return {
    version: 1,
    id: e.id,
    takeId: e.takeId,
    source: { start: normalizeTime(e.source.start), end: normalizeTime(e.source.end) },
    take: { start: normalizeTime(e.take.start), end: normalizeTime(e.take.end) },
  };
}

function checkEdit(raw: unknown): { edit: ReplacementEdit } | { errors: ReplacementError[] } {
  if (!isRecord(raw)) {
    return { errors: [{ code: "invalid-interval", message: "A replacement must be an object with source and take intervals." }] };
  }
  const editId = typeof raw.id === "string" ? raw.id : undefined;
  if (raw.version !== undefined && raw.version !== 1) {
    return {
      errors: [{
        code: "unsupported-version",
        message: `Replacement version ${String(raw.version)} is not supported. Only version 1 can be read.`,
        editId,
      }],
    };
  }
  const errors: ReplacementError[] = [];
  if (typeof raw.id !== "string" || raw.id === "") {
    errors.push({ code: "invalid-id", message: "A replacement needs a non-empty id.", editId });
  }
  if (typeof raw.takeId !== "string" || raw.takeId === "") {
    errors.push({ code: "invalid-take", message: "A replacement needs a non-empty takeId.", editId });
  }
  const s = intervalError("source", raw.source, editId);
  const t = intervalError("take", raw.take, editId);
  if (s) errors.push(s);
  if (t) errors.push(t);
  if (errors.length) return { errors };
  return { edit: normalizeEdit({ ...(raw as unknown as ReplacementEdit), version: 1 }) };
}

export function createReplacement(input: {
  id: string;
  takeId: string;
  source: Interval;
  take: Interval;
}): { ok: true; edit: ReplacementEdit } | { ok: false; errors: ReplacementError[] } {
  try {
    const r = checkEdit({ ...input, version: 1 });
    return "edit" in r ? { ok: true, edit: r.edit } : { ok: false, errors: r.errors };
  } catch {
    return { ok: false, errors: [{ code: "invalid-interval", message: "The replacement could not be read." }] };
  }
}

function cleanCuts(ctx: ReplacementContext): Interval[] {
  return (ctx.cuts ?? [])
    .filter((c) => c && Number.isFinite(c.start) && Number.isFinite(c.end))
    .map((c) => ({ start: normalizeTime(c.start), end: normalizeTime(c.end) }))
    .filter((c) => c.end > c.start);
}

function cleanInserts(ctx: ReplacementContext): Insert[] {
  return (ctx.inserts ?? [])
    .filter((i) => i && Number.isFinite(i.at) && Number.isFinite(i.duration))
    .map((i) => ({ at: normalizeTime(i.at), duration: normalizeTime(i.duration) }))
    .filter((i) => i.duration > 0);
}

export function validateReplacements(
  edits: readonly ReplacementEdit[],
  ctx: ReplacementContext,
): { ok: true; edits: ReplacementEdit[] } | { ok: false; errors: ReplacementError[] } {
  try {
    const errors: ReplacementError[] = [];
    const good: ReplacementEdit[] = [];
    const seen = new Set<string>();
    const duration = normalizeTime(ctx.sourceDuration);

    for (const raw of edits ?? []) {
      const r = checkEdit(raw);
      if ("errors" in r) {
        errors.push(...r.errors);
        continue;
      }
      const e = r.edit;
      let ok = true;
      if (seen.has(e.id)) {
        errors.push({ code: "duplicate-id", message: `Replacement id "${e.id}" is used more than once. Give each replacement its own id.`, editId: e.id });
        ok = false;
      }
      seen.add(e.id);
      if (e.source.end > duration) {
        errors.push({
          code: "out-of-bounds",
          message: `Replacement "${e.id}" ends at ${e.source.end}s, after the end of the recording (${duration}s). Shorten it.`,
          editId: e.id,
        });
        ok = false;
      }
      if (ok) good.push(e);
    }

    const sorted = [...good].sort((a, b) => a.source.start - b.source.start || a.source.end - b.source.end);
    for (let i = 0; i < sorted.length; i++) {
      for (let j = i + 1; j < sorted.length; j++) {
        const a = sorted[i]!;
        const b = sorted[j]!;
        if (b.source.start >= a.source.end) break;
        errors.push({
          code: "overlap",
          message: `Replacements "${a.id}" (${a.source.start}s-${a.source.end}s) and "${b.id}" (${b.source.start}s-${b.source.end}s) overlap. Move or trim one so they only touch at an edge.`,
          editId: b.id,
        });
      }
    }

    const cuts = cleanCuts(ctx);
    const inserts = cleanInserts(ctx);
    for (const e of sorted) {
      for (const c of cuts) {
        if (c.start < e.source.end && c.end > e.source.start) {
          errors.push({
            code: "cut-intersection",
            message: `A cut (${c.start}s-${c.end}s) overlaps replacement "${e.id}" (${e.source.start}s-${e.source.end}s). Remove the cut or replace a span that does not include it.`,
            editId: e.id,
          });
        }
      }
      for (const i of inserts) {
        if (i.at > e.source.start && i.at < e.source.end) {
          errors.push({
            code: "insert-intersection",
            message: `A pause inserted at ${i.at}s falls inside replacement "${e.id}" (${e.source.start}s-${e.source.end}s). Move the pause to an edge of the replacement or outside it.`,
            editId: e.id,
          });
        }
      }
    }

    return errors.length ? { ok: false, errors } : { ok: true, edits: sorted };
  } catch {
    return { ok: false, errors: [{ code: "invalid-interval", message: "The replacements could not be read." }] };
  }
}

// ---- Timeline -------------------------------------------------------------

type Segment =
  | { type: "source"; start: number; end: number; r: number; len: number }
  | { type: "cut"; start: number; end: number; r: number; len: 0 }
  | { type: "take"; edit: ReplacementEdit; r: number; len: number }
  | { type: "insert"; at: number; r: number; len: number };

function buildSegments(edits: readonly ReplacementEdit[], ctx: ReplacementContext): Segment[] {
  const total = normalizeTime(ctx.sourceDuration);
  const reps = edits.map(normalizeEdit).sort((a, b) => a.source.start - b.source.start);
  const cuts = cleanCuts(ctx).sort((a, b) => a.start - b.start);
  const mergedCuts: Interval[] = [];
  for (const c of cuts) {
    const last = mergedCuts[mergedCuts.length - 1];
    if (last && c.start <= last.end) last.end = Math.max(last.end, c.end);
    else mergedCuts.push({ ...c });
  }
  const inserts = cleanInserts(ctx).sort((a, b) => a.at - b.at);

  type Region = { start: number; end: number; edit?: ReplacementEdit };
  const regions: Region[] = [
    ...reps.map((e) => ({ start: e.source.start, end: e.source.end, edit: e })),
    ...mergedCuts.map((c) => ({ ...c })),
  ].sort((a, b) => a.start - b.start || a.end - b.end);

  const out: Segment[] = [];
  let r = 0;
  let cursor = 0;
  let ii = 0;
  const advance = (x: number) => {
    if (x > cursor) {
      out.push({ type: "source", start: cursor, end: x, r, len: x - cursor });
      r += x - cursor;
      cursor = x;
    }
  };
  const emitInsert = (i: Insert) => {
    out.push({ type: "insert", at: i.at, r, len: i.duration });
    r += i.duration;
  };

  for (const reg of regions) {
    while (ii < inserts.length) {
      const i = inserts[ii]!;
      const before = reg.edit ? i.at <= reg.start : i.at < reg.end;
      if (!before) break;
      advance(Math.min(i.at, reg.start));
      emitInsert(i);
      ii++;
    }
    advance(reg.start);
    if (reg.edit) {
      const len = reg.edit.take.end - reg.edit.take.start;
      out.push({ type: "take", edit: reg.edit, r, len });
      r += len;
    } else {
      out.push({ type: "cut", start: reg.start, end: reg.end, r, len: 0 });
    }
    cursor = Math.max(cursor, reg.end);
  }
  for (; ii < inserts.length; ii++) {
    const i = inserts[ii]!;
    advance(Math.min(Math.max(i.at, cursor), total));
    emitInsert(i);
  }
  advance(total);
  return out;
}

const clean = (x: number) => Math.round(x * 1e9) / 1e9;

export function renderedDuration(edits: readonly ReplacementEdit[], ctx: ReplacementContext): number {
  const segs = buildSegments(edits, ctx);
  return clean(segs.reduce((n, s) => n + s.len, 0));
}

export function mapSourceToRendered(
  time: number,
  edits: readonly ReplacementEdit[],
  ctx: ReplacementContext,
): number | null {
  if (!Number.isFinite(time)) return null;
  const t = normalizeTime(time);
  if (t < 0 || t > normalizeTime(ctx.sourceDuration)) return null;
  for (const s of buildSegments(edits, ctx)) {
    if (s.type === "source") {
      if (t >= s.start && t <= s.end) return clean(s.r + (t - s.start));
    } else if (s.type === "cut") {
      if (t === s.start || t === s.end) return clean(s.r);
      if (t > s.start && t < s.end) return null;
    } else if (s.type === "take") {
      const { start, end } = s.edit.source;
      if (t === start) return clean(s.r);
      if (t === end) return clean(s.r + s.len);
      if (t > start && t < end) return null;
    }
  }
  return null;
}

export function mapRenderedToSource(
  time: number,
  edits: readonly ReplacementEdit[],
  ctx: ReplacementContext,
): RenderedPosition | null {
  if (!Number.isFinite(time) || time < 0) return null;
  const segs = buildSegments(edits, ctx);
  const total = clean(segs.reduce((n, s) => n + s.len, 0));
  if (time > total) return null;
  if (time === total) return { kind: "source", time: normalizeTime(ctx.sourceDuration) };
  for (const s of segs) {
    if (s.len <= 0 || time < s.r || time >= s.r + s.len) continue;
    const off = time - s.r;
    if (s.type === "source") return { kind: "source", time: clean(s.start + off) };
    if (s.type === "take") {
      return { kind: "take", editId: s.edit.id, takeId: s.edit.takeId, takeTime: clean(s.edit.take.start + off) };
    }
    if (s.type === "insert") return { kind: "insert", at: s.at, offset: clean(off) };
  }
  return null;
}

export function mapTakeToRendered(
  editId: string,
  takeTime: number,
  edits: readonly ReplacementEdit[],
  ctx: ReplacementContext,
): number | null {
  if (!Number.isFinite(takeTime)) return null;
  const t = normalizeTime(takeTime);
  for (const s of buildSegments(edits, ctx)) {
    if (s.type !== "take" || s.edit.id !== editId) continue;
    if (t < s.edit.take.start || t > s.edit.take.end) return null;
    return clean(s.r + (t - s.edit.take.start));
  }
  return null;
}

// ---- Legacy saves ----------------------------------------------------------

function fail(code: string, message: string, editId?: string): { ok: false; errors: ReplacementError[] } {
  return { ok: false, errors: [{ code, message, editId }] };
}

export function migrateLegacySave(
  legacy: unknown,
): { ok: true; save: ReplacementSave } | { ok: false; errors: ReplacementError[] } {
  try {
    if (!isRecord(legacy)) return fail("invalid-save", "The save must be an object with cuts, inserts or replacements.");
    if (legacy.version !== undefined && legacy.version !== 1) {
      return fail("unsupported-version", `Save version ${String(legacy.version)} is not supported. Only version 1 can be read.`);
    }
    const hasKnown = ["edits", "replacements", "cuts", "inserts"].some((k) => k in legacy);
    if (!hasKnown) return fail("invalid-save", "The save has no cuts, inserts or replacements to read.");

    const errors: ReplacementError[] = [];
    const edits: ReplacementEdit[] = [];
    const cuts: Interval[] = [];
    const inserts: Insert[] = [];

    const list = (key: string): unknown[] => {
      const v = legacy[key];
      if (v === undefined) return [];
      if (!Array.isArray(v)) {
        errors.push({ code: "invalid-save", message: `"${key}" in the save must be a list.` });
        return [];
      }
      return v;
    };

    if (legacy.version === 1 && "edits" in legacy) {
      for (const raw of list("edits")) {
        const r = checkEdit(raw);
        if ("edit" in r) edits.push(r.edit);
        else errors.push(...r.errors);
      }
    } else {
      list("replacements").forEach((raw, index) => {
        if (!isRecord(raw)) {
          errors.push({ code: "invalid-save", message: `Replacement ${index + 1} in the save must be an object.` });
          return;
        }
        const id = typeof raw.id === "string" && raw.id !== "" ? raw.id : `replacement-${index + 1}`;
        const r = checkEdit({
          version: 1,
          id,
          takeId: raw.takeId,
          source: { start: raw.from, end: raw.to },
          take: { start: raw.takeStart, end: raw.takeEnd },
        });
        if ("edit" in r) edits.push(r.edit);
        else errors.push(...r.errors);
      });
    }

    list("cuts").forEach((c, index) => {
      const e = intervalError("cut", c);
      if (e) errors.push({ ...e, message: `Cut ${index + 1}: ${e.message}` });
      else cuts.push({ start: normalizeTime((c as Interval).start), end: normalizeTime((c as Interval).end) });
    });
    list("inserts").forEach((i, index) => {
      const v = isRecord(i) ? i : {};
      if (!isTime(v.at) || !isTime(v.duration) || normalizeTime(v.duration) <= 0) {
        errors.push({
          code: "invalid-interval",
          message: `Inserted pause ${index + 1} needs a position of 0 or more and a duration above 0 seconds.`,
        });
      } else {
        inserts.push({ at: normalizeTime(v.at), duration: normalizeTime(v.duration) });
      }
    });

    if (errors.length) return { ok: false, errors };
    return { ok: true, save: { version: 1, edits, cuts, inserts } };
  } catch {
    return fail("invalid-save", "The save could not be read.");
  }
}
