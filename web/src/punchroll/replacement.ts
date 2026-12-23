// Pure model of non-destructive replacements ("punch and roll"): no React, no DOM.
// Tested in replacement.test.ts.
//
// A replacement swaps an interval of the original audio for a trim of a recorded take. The original
// is never changed. The rendered timeline is the source with cuts removed, inserted pauses added at
// their point (before the audio that starts there) and each replaced interval substituted by its take
// trim, which may be longer or shorter. All times are seconds, rounded to the nearest millisecond.

export interface Interval { start: number; end: number }
export interface ReplacementEdit {
  version: 1;
  id: string;
  takeId: string;
  /** Original interval replaced. */
  source: Interval;
  /** Trim inside the take. */
  take: Interval;
}
export interface ReplacementContext {
  sourceDuration: number;
  cuts?: readonly Interval[];
  inserts?: readonly { at: number; duration: number }[];
}
export type ReplacementError = { code: string; message: string; editId?: string };
type Insert = { at: number; duration: number };

export type SourceMapping =
  | { kind: "source"; time: number }
  | { kind: "take"; editId: string; takeId: string; takeTime: number }
  | { kind: "insert"; at: number; offset: number };

const ms = (n: number): number => Math.round(n * 1000) / 1000;
const isTime = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function checkInterval(label: string, iv: unknown, editId: string | undefined, errors: ReplacementError[]): Interval | null {
  const s = isRecord(iv) ? iv.start : undefined;
  const e = isRecord(iv) ? iv.end : undefined;
  if (!isTime(s) || !isTime(e)) {
    errors.push({ code: "invalid-interval", editId, message: `The ${label} interval needs finite, non-negative start and end times in seconds.` });
    return null;
  }
  const out = { start: ms(s), end: ms(e) };
  if (out.end <= out.start) {
    errors.push({ code: "invalid-interval", editId, message: `The ${label} interval must end after it starts (got ${out.start}s to ${out.end}s). Choose a longer span.` });
    return null;
  }
  return out;
}

function build(input: unknown, errors: ReplacementError[], version: unknown = 1): ReplacementEdit | null {
  const rec = isRecord(input) ? input : {};
  const id = typeof rec.id === "string" ? rec.id : "";
  const editId = id || undefined;
  if (version !== 1) {
    errors.push({ code: "unsupported-version", editId, message: `Replacement version ${String(version)} is not supported; only version 1 is.` });
    return null;
  }
  const before = errors.length;
  if (!id) errors.push({ code: "invalid-id", message: "A replacement needs a non-empty id." });
  if (typeof rec.takeId !== "string" || !rec.takeId) errors.push({ code: "invalid-take", editId, message: "A replacement needs a takeId." });
  const source = checkInterval("source", rec.source, editId, errors);
  const take = checkInterval("take", rec.take, editId, errors);
  if (errors.length > before || !source || !take) return null;
  return { version: 1, id, takeId: rec.takeId as string, source, take };
}

export function createReplacement(input: { id: string; takeId: string; source: Interval; take: Interval }):
  { ok: true; edit: ReplacementEdit } | { ok: false; errors: ReplacementError[] } {
  const errors: ReplacementError[] = [];
  const edit = build(input, errors);
  return edit && !errors.length ? { ok: true, edit } : { ok: false, errors };
}

function normalizeCuts(raw: readonly Interval[] | undefined): Interval[] {
  return (raw ?? [])
    .filter((c) => isRecord(c) && isTime(c.start) && isTime(c.end))
    .map((c) => ({ start: ms(c.start), end: ms(c.end) }))
    .filter((c) => c.end > c.start)
    .sort((a, b) => a.start - b.start);
}
function normalizeInserts(raw: readonly Insert[] | undefined): Insert[] {
  return (raw ?? [])
    .filter((i) => isRecord(i) && isTime(i.at) && isTime(i.duration))
    .map((i) => ({ at: ms(i.at), duration: ms(i.duration) }))
    .filter((i) => i.duration > 0)
    .sort((a, b) => a.at - b.at);
}

export function validateReplacements(edits: readonly ReplacementEdit[], ctx: ReplacementContext):
  { ok: true; edits: ReplacementEdit[] } | { ok: false; errors: ReplacementError[] } {
  const errors: ReplacementError[] = [];
  const good: ReplacementEdit[] = [];
  const seen = new Set<string>();
  const list: unknown[] = Array.isArray(edits) ? edits : [];
  const duration = isTime(ctx?.sourceDuration) ? ms(ctx.sourceDuration) : 0;
  for (const raw of list) {
    const version = isRecord(raw) ? raw.version : undefined;
    const edit = build(raw, errors, version);
    if (!edit) continue;
    if (edit.source.end > duration) {
      errors.push({ code: "out-of-bounds", editId: edit.id, message: `Replacement "${edit.id}" ends at ${edit.source.end}s, after the end of the audio (${duration}s). Move or shorten it.` });
      continue;
    }
    if (seen.has(edit.id)) {
      errors.push({ code: "duplicate-id", editId: edit.id, message: `More than one replacement uses the id "${edit.id}". Give each replacement a unique id.` });
      continue;
    }
    seen.add(edit.id);
    good.push(edit);
  }
  const sorted = [...good].sort((a, b) => a.source.start - b.source.start || a.source.end - b.source.end);
  for (let i = 1; i < sorted.length; i++) {
    for (let j = i - 1; j >= 0; j--) {
      const a = sorted[j]!, b = sorted[i]!;
      if (b.source.start < a.source.end) {
        errors.push({ code: "overlap", editId: b.id, message: `Replacement "${b.id}" (${b.source.start}s to ${b.source.end}s) overlaps "${a.id}" (${a.source.start}s to ${a.source.end}s). Replacements may touch at an edge but not overlap.` });
      }
    }
  }
  const cuts = normalizeCuts(ctx?.cuts);
  const inserts = normalizeInserts(ctx?.inserts);
  for (const e of sorted) {
    for (const c of cuts) {
      if (c.start < e.source.end && c.end > e.source.start) {
        errors.push({ code: "cut-intersection", editId: e.id, message: `A cut (${c.start}s to ${c.end}s) overlaps replacement "${e.id}" (${e.source.start}s to ${e.source.end}s). Remove the cut or move the replacement so they only touch at an edge.` });
      }
    }
    for (const p of inserts) {
      if (p.at > e.source.start && p.at < e.source.end) {
        errors.push({ code: "insert-intersection", editId: e.id, message: `An inserted pause at ${p.at}s is inside replacement "${e.id}" (${e.source.start}s to ${e.source.end}s). Move the pause to the replacement's start or end.` });
      }
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true, edits: sorted };
}

// ---- Rendered timeline ----

type Item =
  | { type: "source"; s0: number; s1: number; r0: number; len: number }
  | { type: "cut"; s0: number; s1: number; r0: number; len: 0 }
  | { type: "take"; edit: ReplacementEdit; s0: number; s1: number; r0: number; len: number }
  | { type: "insert"; at: number; r0: number; len: number };

function layout(edits: readonly ReplacementEdit[], ctx: ReplacementContext): { items: Item[]; total: number; end: number } {
  const D = ms(ctx.sourceDuration);
  const cuts = normalizeCuts(ctx.cuts);
  const inserts = normalizeInserts(ctx.inserts);
  type Mark = { s0: number; s1: number; kind: "cut" | "take"; edit?: ReplacementEdit };
  const list: Mark[] = [
    ...cuts.map((c): Mark => ({ s0: c.start, s1: c.end, kind: "cut" })),
    ...edits.map((e): Mark => ({ s0: ms(e.source.start), s1: ms(e.source.end), kind: "take", edit: e })),
  ].sort((a, b) => a.s0 - b.s0 || a.s1 - b.s1);

  const items: Item[] = [];
  let r = 0;
  let ins = 0;
  const flushInserts = (upTo: number) => {
    while (ins < inserts.length && inserts[ins]!.at <= upTo) {
      const p = inserts[ins++]!;
      items.push({ type: "insert", at: p.at, r0: r, len: p.duration });
      r += p.duration;
    }
  };
  const plain = (from: number, to: number) => {
    let a = from;
    while (a < to) {
      flushInserts(a);
      let b = to;
      if (ins < inserts.length && inserts[ins]!.at < to) b = inserts[ins]!.at;
      if (b > a) {
        items.push({ type: "source", s0: a, s1: b, r0: r, len: b - a });
        r += b - a;
      }
      a = b;
    }
  };
  let pos = 0;
  for (const m of list) {
    if (m.s0 > pos) plain(pos, m.s0);
    flushInserts(m.s0);
    if (m.s1 <= pos) continue; // wholly inside an earlier span (invalid sets only)
    const s0 = Math.max(m.s0, pos);
    if (m.kind === "cut") items.push({ type: "cut", s0, s1: m.s1, r0: r, len: 0 });
    else {
      const len = ms(m.edit!.take.end) - ms(m.edit!.take.start);
      items.push({ type: "take", edit: m.edit!, s0, s1: m.s1, r0: r, len });
      r += len;
    }
    pos = m.s1;
  }
  if (D > pos) plain(pos, D);
  flushInserts(Infinity);
  return { items, total: ms(r), end: D };
}

export function renderedDuration(edits: readonly ReplacementEdit[], ctx: ReplacementContext): number {
  return layout(edits, ctx).total;
}

export function mapSourceToRendered(time: number, edits: readonly ReplacementEdit[], ctx: ReplacementContext): number | null {
  if (!Number.isFinite(time)) return null;
  const t = ms(time);
  const { items, total, end } = layout(edits, ctx);
  if (t < 0 || t > end) return null;
  for (const it of items) {
    if (it.type === "cut" && t > it.s0 && t < it.s1) return null;
    if (it.type === "take" && t > it.s0 && t < it.s1) return null;
  }
  for (const it of items) if (it.type === "take" && t === it.s0) return ms(it.r0);
  for (const it of items) if (it.type === "take" && t === it.s1) return ms(it.r0 + it.len);
  for (const it of items) if (it.type === "source" && t >= it.s0 && t < it.s1) return ms(it.r0 + (t - it.s0));
  if (t === end) return total;
  // t sits on the edge of a cut with nothing playable starting there: end of the audio before it.
  let found: number | null = null;
  for (const it of items) if (it.type === "source" && t === it.s1) found = ms(it.r0 + it.len);
  if (found !== null) return found;
  for (const it of items) if (it.type === "cut" && t === it.s0) return ms(it.r0);
  return null;
}

export function mapRenderedToSource(time: number, edits: readonly ReplacementEdit[], ctx: ReplacementContext): SourceMapping | null {
  if (!Number.isFinite(time)) return null;
  const t = ms(time);
  const { items, total, end } = layout(edits, ctx);
  if (t < 0 || t > total) return null;
  if (t === total) return { kind: "source", time: end };
  for (const it of items) {
    if (it.len <= 0 || t < it.r0 || t >= it.r0 + it.len) continue;
    const off = ms(t - it.r0);
    if (it.type === "source") return { kind: "source", time: ms(it.s0 + off) };
    if (it.type === "take") return { kind: "take", editId: it.edit.id, takeId: it.edit.takeId, takeTime: ms(it.edit.take.start + off) };
    if (it.type === "insert") return { kind: "insert", at: it.at, offset: off };
  }
  return null;
}

export function mapTakeToRendered(editId: string, takeTime: number, edits: readonly ReplacementEdit[], ctx: ReplacementContext): number | null {
  if (!Number.isFinite(takeTime)) return null;
  const t = ms(takeTime);
  for (const it of layout(edits, ctx).items) {
    if (it.type !== "take" || it.edit.id !== editId) continue;
    const a = ms(it.edit.take.start), b = ms(it.edit.take.end);
    return t < a || t > b ? null : ms(it.r0 + (t - a));
  }
  return null;
}

// ---- Saves ----

export type ReplacementSave = { version: 1; edits: ReplacementEdit[]; cuts: Interval[]; inserts: Insert[] };

export function migrateLegacySave(legacy: unknown): { ok: true; save: ReplacementSave } | { ok: false; errors: ReplacementError[] } {
  const bad = (message: string): { ok: false; errors: ReplacementError[] } => ({ ok: false, errors: [{ code: "invalid-save", message }] });
  if (!isRecord(legacy)) return bad("The save must be an object with cuts, inserts and replacements.");
  const hasAny = ["cuts", "inserts", "replacements", "edits"].some((k) => k in legacy);
  if (!hasAny && legacy.version === undefined) return bad("The save has no cuts, inserts or replacements, so its format is not recognized.");
  const errors: ReplacementError[] = [];

  const cuts: Interval[] = [];
  if (legacy.cuts !== undefined) {
    if (!Array.isArray(legacy.cuts)) return bad("The save's cuts must be a list.");
    for (const c of legacy.cuts) checkInterval("cut", c, undefined, errors) && cuts.push(...normalizeCuts([c as Interval]));
  }
  const inserts: Insert[] = [];
  if (legacy.inserts !== undefined) {
    if (!Array.isArray(legacy.inserts)) return bad("The save's inserts must be a list.");
    for (const p of legacy.inserts) {
      if (!isRecord(p) || !isTime(p.at) || !isTime(p.duration)) {
        errors.push({ code: "invalid-insert", message: "Each inserted pause needs a non-negative at and duration in seconds." });
        continue;
      }
      inserts.push({ at: ms(p.at), duration: ms(p.duration) });
    }
  }

  const edits: ReplacementEdit[] = [];
  if (legacy.version !== undefined) {
    if (legacy.version !== 1) return { ok: false, errors: [{ code: "unsupported-version", message: `Save version ${String(legacy.version)} is not supported; only version 1 is.` }] };
    const list = legacy.edits ?? [];
    if (!Array.isArray(list)) return bad("The save's edits must be a list.");
    for (const e of list) {
      const edit = build(e, errors, isRecord(e) ? e.version : undefined);
      if (edit) edits.push(edit);
    }
  } else if (legacy.replacements !== undefined) {
    if (!Array.isArray(legacy.replacements)) return bad("The save's replacements must be a list.");
    legacy.replacements.forEach((r: unknown) => {
      const rec = isRecord(r) ? r : {};
      const from = isTime(rec.from) ? ms(rec.from) : rec.from;
      const to = isTime(rec.to) ? ms(rec.to) : rec.to;
      const ts = isTime(rec.takeStart) ? ms(rec.takeStart) : rec.takeStart;
      const te = isTime(rec.takeEnd) ? ms(rec.takeEnd) : rec.takeEnd;
      const id = typeof rec.id === "string" && rec.id ? rec.id : `replacement-${String(rec.takeId)}-${String(from)}-${String(to)}`;
      const edit = build({ id, takeId: rec.takeId, source: { start: from, end: to }, take: { start: ts, end: te } }, errors);
      if (edit) edits.push(edit);
    });
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, save: { version: 1, edits, cuts: normalizeCuts(cuts), inserts: normalizeInserts(inserts) } };
}
