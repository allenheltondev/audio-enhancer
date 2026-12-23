// Non-destructive take replacements ("punch and roll"). All times are seconds,
// rounded to the nearest millisecond on create, validate and migrate.

export interface ReplacementEdit {
  version: 1;
  id: string;
  takeId: string;
  /** Original interval replaced. */
  source: { start: number; end: number };
  /** Trim inside the take. */
  take: { start: number; end: number };
}

export interface ReplacementContext {
  sourceDuration: number;
  cuts?: readonly { start: number; end: number }[];
  inserts?: readonly { at: number; duration: number }[];
}

export type ReplacementError = { code: string; message: string; editId?: string };

type Interval = { start: number; end: number };
type Failure = { ok: false; errors: ReplacementError[] };

const ms = (n: number) => Math.round(n * 1000) / 1000;
const clean = (n: number) => Math.round(n * 1e6) / 1e6;
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function checkInterval(label: string, v: unknown, editId?: string): { value?: Interval; error?: ReplacementError } {
  const o = isObj(v) ? v : {};
  const { start, end } = o;
  if (!isNum(start) || !isNum(end) || start < 0 || end < 0) {
    return { error: { code: "invalid-interval", editId, message: `The ${label} start and end must be finite, non-negative seconds.` } };
  }
  const value = { start: ms(start), end: ms(end) };
  if (value.end <= value.start) {
    return { error: { code: "invalid-interval", editId, message: `The ${label} interval must end after it starts (got ${value.start}s to ${value.end}s).` } };
  }
  return { value };
}

function normalizeEdit(raw: unknown): { edit?: ReplacementEdit; errors: ReplacementError[] } {
  const o = isObj(raw) ? raw : {};
  const editId = typeof o.id === "string" ? o.id : undefined;
  if (o.version !== 1) {
    return { errors: [{ code: "unsupported-version", editId, message: `Replacement version ${String(o.version)} is not supported; expected version 1.` }] };
  }
  const errors: ReplacementError[] = [];
  const source = checkInterval("source", o.source, editId);
  const take = checkInterval("take", o.take, editId);
  if (source.error) errors.push(source.error);
  if (take.error) errors.push(take.error);
  if (typeof o.id !== "string" || typeof o.takeId !== "string") {
    errors.push({ code: "invalid-interval", editId, message: "A replacement needs a string id and takeId." });
  }
  if (errors.length || !source.value || !take.value) return { errors };
  return { edit: { version: 1, id: o.id as string, takeId: o.takeId as string, source: source.value, take: take.value }, errors };
}

export function createReplacement(input: {
  id: string;
  takeId: string;
  source: Interval;
  take: Interval;
}): { ok: true; edit: ReplacementEdit } | Failure {
  const r = normalizeEdit({ ...(isObj(input) ? input : {}), version: 1 });
  return r.edit ? { ok: true, edit: r.edit } : { ok: false, errors: r.errors };
}

export function validateReplacements(
  edits: readonly ReplacementEdit[],
  ctx: ReplacementContext,
): { ok: true; edits: ReplacementEdit[] } | Failure {
  const errors: ReplacementError[] = [];
  const good: ReplacementEdit[] = [];
  const seen = new Set<string>();
  const list: unknown[] = Array.isArray(edits) ? edits : [];
  const duration = ms(isNum(ctx?.sourceDuration) ? ctx.sourceDuration : 0);

  for (const raw of list) {
    const { edit, errors: errs } = normalizeEdit(raw);
    errors.push(...errs);
    if (!edit) continue;
    if (seen.has(edit.id)) {
      errors.push({ code: "duplicate-id", editId: edit.id, message: `More than one replacement uses the id "${edit.id}". Give each replacement a unique id.` });
      continue;
    }
    seen.add(edit.id);
    if (edit.source.end > duration) {
      errors.push({ code: "out-of-bounds", editId: edit.id, message: `Replacement "${edit.id}" ends at ${edit.source.end}s, after the ${duration}s recording. Move its end inside the recording.` });
    }
    good.push(edit);
  }

  const sorted = good.sort((a, b) => a.source.start - b.source.start || a.source.end - b.source.end);
  for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i]!;
    for (let j = i + 1; j < sorted.length; j++) {
      const b = sorted[j]!;
      if (b.source.start >= a.source.end) break;
      errors.push({ code: "overlap", editId: b.id, message: `Replacement "${b.id}" (${b.source.start}s-${b.source.end}s) overlaps "${a.id}" (${a.source.start}s-${a.source.end}s). Adjust one so they only touch at an edge.` });
    }
  }

  for (const c of ctx?.cuts ?? []) {
    if (!isNum(c?.start) || !isNum(c?.end)) continue;
    const cs = ms(c.start), ce = ms(c.end);
    for (const e of sorted) {
      if (Math.min(ce, e.source.end) - Math.max(cs, e.source.start) > 0) {
        errors.push({ code: "cut-intersection", editId: e.id, message: `A cut (${cs}s-${ce}s) overlaps replacement "${e.id}" (${e.source.start}s-${e.source.end}s). Remove the cut or move it so it only touches the replacement's edge.` });
      }
    }
  }
  for (const p of ctx?.inserts ?? []) {
    if (!isNum(p?.at)) continue;
    const at = ms(p.at);
    for (const e of sorted) {
      if (at > e.source.start && at < e.source.end) {
        errors.push({ code: "insert-intersection", editId: e.id, message: `A pause inserted at ${at}s falls inside replacement "${e.id}" (${e.source.start}s-${e.source.end}s). Move it to ${e.source.start}s or ${e.source.end}s.` });
      }
    }
  }

  return errors.length ? { ok: false, errors } : { ok: true, edits: sorted };
}

// ---- Timeline model ----

type Segment =
  | { kind: "source"; srcStart: number; srcEnd: number; rStart: number; rEnd: number }
  | { kind: "take"; edit: ReplacementEdit; srcStart: number; srcEnd: number; rStart: number; rEnd: number }
  | { kind: "insert"; at: number; srcStart: number; srcEnd: number; rStart: number; rEnd: number };

function mergedCuts(ctx: ReplacementContext): Interval[] {
  const cuts = (ctx.cuts ?? [])
    .filter((c) => isNum(c?.start) && isNum(c?.end))
    .map((c) => ({ start: ms(c.start), end: ms(c.end) }))
    .filter((c) => c.end > c.start)
    .sort((a, b) => a.start - b.start);
  const out: Interval[] = [];
  for (const c of cuts) {
    const last = out[out.length - 1];
    if (last && c.start <= last.end) last.end = Math.max(last.end, c.end);
    else out.push({ ...c });
  }
  return out;
}

function build(edits: readonly ReplacementEdit[], ctx: ReplacementContext): { segs: Segment[]; total: number; duration: number } {
  const duration = ms(isNum(ctx.sourceDuration) ? ctx.sourceDuration : 0);
  const reps = (edits as readonly unknown[])
    .map((e) => normalizeEdit(e).edit)
    .filter((e): e is ReplacementEdit => !!e)
    .sort((a, b) => a.source.start - b.source.start);
  const cuts = mergedCuts(ctx);
  const inserts = (ctx.inserts ?? [])
    .filter((p) => isNum(p?.at) && isNum(p?.duration) && p.at >= 0 && p.duration > 0)
    .map((p) => ({ at: ms(p.at), duration: ms(p.duration) }))
    .filter((p) => p.duration > 0)
    .sort((a, b) => a.at - b.at);

  const points = new Set<number>([0, duration]);
  for (const c of cuts) { points.add(Math.min(c.start, duration)); points.add(Math.min(c.end, duration)); }
  for (const e of reps) { points.add(e.source.start); points.add(e.source.end); }
  for (const p of inserts) points.add(p.at);
  const bounds = [...points].sort((a, b) => a - b);

  const segs: Segment[] = [];
  let r = 0;
  type Draft = (
    | { kind: "source" }
    | { kind: "take"; edit: ReplacementEdit }
    | { kind: "insert"; at: number }
  ) & { srcStart: number; srcEnd: number; len: number };
  const push = (s: Draft) => {
    const { len, ...rest } = s;
    segs.push({ ...rest, rStart: r, rEnd: clean(r + len) } as Segment);
    r = clean(r + len);
  };
  let ii = 0;
  for (let k = 0; k < bounds.length; k++) {
    const b = bounds[k]!;
    while (ii < inserts.length && inserts[ii]!.at <= b) {
      const p = inserts[ii++]!;
      push({ kind: "insert", at: p.at, srcStart: p.at, srcEnd: p.at, len: p.duration });
    }
    const next = bounds[k + 1];
    if (next === undefined || next <= b) continue;
    const mid = (b + next) / 2;
    const rep = reps.find((e) => e.source.start <= mid && mid < e.source.end);
    if (rep) {
      if (b === rep.source.start) {
        push({ kind: "take", edit: rep, srcStart: rep.source.start, srcEnd: rep.source.end, len: ms(rep.take.end - rep.take.start) });
      }
    } else if (!cuts.some((c) => c.start <= mid && mid < c.end)) {
      push({ kind: "source", srcStart: b, srcEnd: next, len: ms(next - b) });
    }
  }
  return { segs, total: r, duration };
}

export function renderedDuration(edits: readonly ReplacementEdit[], ctx: ReplacementContext): number {
  return build(edits, ctx).total;
}

export function mapSourceToRendered(time: number, edits: readonly ReplacementEdit[], ctx: ReplacementContext): number | null {
  if (!isNum(time)) return null;
  const { segs, duration } = build(edits, ctx);
  if (time < 0 || time > duration) return null;
  for (const s of segs) {
    if (s.kind === "take") {
      if (time === s.srcStart) return s.rStart;
      if (time === s.srcEnd) return s.rEnd;
      if (time > s.srcStart && time < s.srcEnd) return null;
    } else if (s.kind === "source" && time >= s.srcStart && time < s.srcEnd) {
      return clean(s.rStart + (time - s.srcStart));
    }
  }
  // Not inside a cut? Then it is at a cut edge or the end of the recording.
  for (const c of mergedCuts(ctx)) if (time > c.start && time < c.end) return null;
  let out = 0;
  for (const s of segs) if (s.kind !== "insert" && s.srcEnd <= time) out = s.rEnd;
  return out;
}

export function mapRenderedToSource(
  time: number,
  edits: readonly ReplacementEdit[],
  ctx: ReplacementContext,
):
  | { kind: "source"; time: number }
  | { kind: "take"; editId: string; takeId: string; takeTime: number }
  | { kind: "insert"; at: number; offset: number }
  | null {
  if (!isNum(time)) return null;
  const { segs, total, duration } = build(edits, ctx);
  if (time < 0 || time > total) return null;
  if (time === total) return { kind: "source", time: duration };
  for (const s of segs) {
    if (time < s.rStart || time >= s.rEnd) continue;
    const off = clean(time - s.rStart);
    if (s.kind === "source") return { kind: "source", time: clean(s.srcStart + off) };
    if (s.kind === "take") return { kind: "take", editId: s.edit.id, takeId: s.edit.takeId, takeTime: clean(s.edit.take.start + off) };
    return { kind: "insert", at: s.at, offset: off };
  }
  return null;
}

export function mapTakeToRendered(
  editId: string,
  takeTime: number,
  edits: readonly ReplacementEdit[],
  ctx: ReplacementContext,
): number | null {
  if (!isNum(takeTime)) return null;
  const { segs } = build(edits, ctx);
  for (const s of segs) {
    if (s.kind !== "take" || s.edit.id !== editId) continue;
    if (takeTime < s.edit.take.start || takeTime > s.edit.take.end) return null;
    return clean(s.rStart + (takeTime - s.edit.take.start));
  }
  return null;
}

// ---- Legacy saves ----

type Save = { version: 1; edits: ReplacementEdit[]; cuts: Interval[]; inserts: { at: number; duration: number }[] };

export function migrateLegacySave(legacy: unknown): { ok: true; save: Save } | Failure {
  const bad = (message: string, code = "invalid-save"): Failure => ({ ok: false, errors: [{ code, message }] });
  if (!isObj(legacy)) return bad("A save must be an object with cuts, inserts and replacements.");
  if ("version" in legacy && legacy.version !== undefined && legacy.version !== 1) {
    return bad(`Save version ${String(legacy.version)} is not supported; expected version 1 or a legacy save without a version.`, "unsupported-version");
  }
  const isV1 = legacy.version === 1;
  const rawEdits = isV1 ? legacy.edits : legacy.replacements;
  const hasAny = Array.isArray(legacy.cuts) || Array.isArray(legacy.inserts) || Array.isArray(rawEdits);
  if (!hasAny) return bad("This save has no cuts, inserts or replacements to migrate.");
  for (const [name, v] of [["cuts", legacy.cuts], ["inserts", legacy.inserts], [isV1 ? "edits" : "replacements", rawEdits]] as const) {
    if (v !== undefined && !Array.isArray(v)) return bad(`The save's ${name} must be a list.`);
  }

  const errors: ReplacementError[] = [];
  const edits: ReplacementEdit[] = [];
  ((rawEdits as unknown[] | undefined) ?? []).forEach((raw, i) => {
    if (isV1) {
      const r = normalizeEdit(raw);
      if (r.edit) edits.push(r.edit);
      else errors.push(...r.errors);
      return;
    }
    const o = isObj(raw) ? raw : {};
    const id = typeof o.id === "string" && o.id !== "" ? o.id : `legacy-${i + 1}-${String(o.takeId)}`;
    const r = createReplacement({
      id,
      takeId: o.takeId as string,
      source: { start: o.from as number, end: o.to as number },
      take: { start: o.takeStart as number, end: o.takeEnd as number },
    });
    if (r.ok) edits.push(r.edit);
    else errors.push(...r.errors);
  });

  const cuts: Interval[] = [];
  for (const c of (legacy.cuts as unknown[] | undefined) ?? []) {
    const r = checkInterval("cut", c);
    if (r.value) cuts.push(r.value);
    else errors.push(r.error!);
  }
  const inserts: { at: number; duration: number }[] = [];
  for (const p of (legacy.inserts as unknown[] | undefined) ?? []) {
    const o = isObj(p) ? p : {};
    if (isNum(o.at) && isNum(o.duration) && o.at >= 0 && o.duration > 0) {
      inserts.push({ at: ms(o.at), duration: ms(o.duration) });
    } else {
      errors.push({ code: "invalid-interval", message: "An inserted pause needs a non-negative finite position and a positive duration." });
    }
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, save: { version: 1, edits, cuts, inserts } };
}
