// Non-destructive replacement model (#19). Pure: no React/DOM/storage.
// Rendered = source - cuts + inserts, with each replacement source interval
// substituted by its take trim. Times normalized to milliseconds.
export interface ReplacementEdit { version: 1; id: string; takeId: string;
  source: { start: number; end: number }; take: { start: number; end: number } }
export interface ReplacementContext { sourceDuration: number;
  cuts?: readonly {start:number;end:number}[]; inserts?: readonly {at:number;duration:number}[] }
export type ReplacementError = { code: string; message: string; editId?: string };
const ms = (x: number) => Math.round(x * 1000) / 1000;
const fin = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const norm = (e: ReplacementEdit): ReplacementEdit => ({ version: 1, id: e.id, takeId: e.takeId,
  source: { start: ms(e.source.start), end: ms(e.source.end) },
  take: { start: ms(e.take.start), end: ms(e.take.end) } });

export function createReplacement(input: {id:string;takeId:string;source:{start:number;end:number};take:{start:number;end:number}}):
  { ok:true; edit: ReplacementEdit } | { ok:false; errors: ReplacementError[] } {
  const edit = { version: 1 as const, ...input };
  const r = validateReplacements([edit], { sourceDuration: Number.POSITIVE_INFINITY });
  return r.ok ? { ok: true, edit: r.edits[0]! } : r;
}
export function validateReplacements(edits: readonly ReplacementEdit[], ctx: ReplacementContext):
  { ok:true; edits: ReplacementEdit[] } | { ok:false; errors: ReplacementError[] } {
  const errors: ReplacementError[] = [];
  const seen = new Set<string>();
  const list = (edits ?? []).map((raw) => {
    const e = raw as ReplacementEdit;
    if (!e || typeof e !== "object") { errors.push({code:"invalid-interval",message:"Edit must be an object."}); return e; }
    if (e.version !== 1) errors.push({code:"unsupported-version",message:`Edit ${e.id}: version must be 1.`,editId:e.id});
    if (typeof e.id !== "string" || !e.id || typeof e.takeId !== "string" || !e.takeId)
      errors.push({code:"invalid-interval",message:"Edit needs a non-empty id and takeId.",editId:e.id});
    else if (seen.has(e.id)) errors.push({code:"duplicate-id",message:`Duplicate edit id ${e.id}.`,editId:e.id});
    else seen.add(e.id);
    for (const [name, iv] of [["source", e.source], ["take", e.take]] as const)
      if (!iv || !fin(iv.start) || !fin(iv.end) || iv.start < 0 || ms(iv.end) <= ms(iv.start))
        errors.push({code:"invalid-interval",message:`Edit ${e.id}: ${name} interval must satisfy 0 <= start < end.`,editId:e.id});
    if (e.source && fin(e.source.end) && fin(ctx.sourceDuration) && ms(e.source.end) > ms(ctx.sourceDuration))
      errors.push({code:"out-of-bounds",message:`Edit ${e.id}: source end is past the recording.`,editId:e.id});
    return e && e.source && e.take && fin(e.source.start) && fin(e.source.end) && fin(e.take.start) && fin(e.take.end) ? norm(e) : e;
  }).filter(Boolean) as ReplacementEdit[];
  const sorted = [...list].sort((a,b) => a.source.start - b.source.start);
  for (let i = 1; i < sorted.length; i++)
    if (sorted[i]!.source.start < sorted[i-1]!.source.end)
      errors.push({code:"overlap",message:`Replacement ${sorted[i]!.id} overlaps ${sorted[i-1]!.id}; choose non-overlapping passages.`,editId:sorted[i]!.id});
  for (const e of sorted) {
    for (const cut of ctx.cuts ?? [])
      if (cut.start < e.source.end && e.source.start < cut.end)
        errors.push({code:"cut-intersection",message:`Replacement ${e.id} intersects a cut; restore the cut or move the passage.`,editId:e.id});
    for (const ins of ctx.inserts ?? [])
      if (ins.at > e.source.start && ins.at < e.source.end)
        errors.push({code:"insert-intersection",message:`Replacement ${e.id} contains an added pause; move the pause or the passage.`,editId:e.id});
  }
  return errors.length ? { ok: false, errors } : { ok: true, edits: sorted };
}
// Rendered segments in order: source gaps, inserts, takes. Cuts produce nothing.
type Seg = { kind:"source"; srcStart:number; srcEnd:number } | { kind:"insert"; at:number; duration:number }
  | { kind:"take"; edit: ReplacementEdit };
function segments(edits: readonly ReplacementEdit[], ctx: ReplacementContext): Seg[] {
  const cuts = [...(ctx.cuts ?? [])].sort((a,b)=>a.start-b.start);
  const inserts = [...(ctx.inserts ?? [])].sort((a,b)=>a.at-b.at)
    .filter((ins) => !cuts.some((c) => ins.at > c.start && ins.at < c.end));
  const reps = [...edits].sort((a,b)=>a.source.start-b.source.start);
  type Ev = { at:number; order:number; seg: Seg; skipTo?: number };
  const events: Ev[] = [];
  for (const ins of inserts) events.push({ at: ins.at, order: 0, seg: {kind:"insert",at:ins.at,duration:ins.duration} });
  for (const e of reps) events.push({ at: e.source.start, order: 1, seg: {kind:"take",edit:e}, skipTo: e.source.end });
  for (const c of cuts) events.push({ at: c.start, order: 2, seg: {kind:"source",srcStart:c.start,srcEnd:c.start}, skipTo: c.end });
  events.sort((a,b)=>a.at-b.at || a.order-b.order);
  const segs: Seg[] = []; let cursor = 0;
  for (const ev of events) {
    if (ev.at > cursor) segs.push({kind:"source",srcStart:cursor,srcEnd:Math.min(ev.at,ctx.sourceDuration)});
    segs.push(ev.seg);
    if (ev.skipTo !== undefined) cursor = Math.max(cursor, ev.skipTo);
    else cursor = Math.max(cursor, ev.at);
  }
  if (cursor < ctx.sourceDuration) segs.push({kind:"source",srcStart:cursor,srcEnd:ctx.sourceDuration});
  return segs.filter((s) => s.kind !== "source" || s.srcEnd > s.srcStart);
}
const segLen = (s: Seg) => s.kind==="source" ? s.srcEnd-s.srcStart : s.kind==="insert" ? s.duration
  : s.edit.take.end - s.edit.take.start;
export function renderedDuration(edits: readonly ReplacementEdit[], ctx: ReplacementContext): number {
  return ms(segments(edits, ctx).reduce((n,s)=>n+segLen(s),0));
}
export function mapSourceToRendered(time:number, edits:readonly ReplacementEdit[], ctx:ReplacementContext): number|null {
  if (!fin(time) || time < 0 || time > ctx.sourceDuration) return null;
  let rendered = 0;
  const segs = segments(edits, ctx);
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i]!;
    if (s.kind === "source") {
      const next = segs[i+1];
      const insertAtEnd = next?.kind === "insert" && next.at === time;
      if (time >= s.srcStart && (time < s.srcEnd || (time === s.srcEnd && !insertAtEnd)))
        return ms(rendered + (time - s.srcStart));
    } else if (s.kind === "take") {
      if (time === s.edit.source.start) return ms(rendered);
      if (time === s.edit.source.end) return ms(rendered + segLen(s));
      if (time > s.edit.source.start && time < s.edit.source.end) return null;
    }
    rendered += segLen(s);
  }
  return time === ctx.sourceDuration ? ms(rendered) : null;
}
export function mapRenderedToSource(time:number, edits:readonly ReplacementEdit[], ctx:ReplacementContext):
  {kind:"source";time:number}|{kind:"take";editId:string;takeId:string;takeTime:number}|{kind:"insert";at:number;offset:number}|null {
  if (!fin(time) || time < 0) return null;
  let rendered = 0;
  for (const s of segments(edits, ctx)) {
    const len = segLen(s);
    if (time < rendered + len || (time === rendered + len && s.kind !== "source" && false)) {
      const off = time - rendered;
      if (s.kind === "source") return { kind:"source", time: ms(s.srcStart + off) };
      if (s.kind === "insert") return { kind:"insert", at: s.at, offset: ms(off) };
      return { kind:"take", editId: s.edit.id, takeId: s.edit.takeId, takeTime: ms(s.edit.take.start + off) };
    }
    rendered += len;
  }
  return time === ms(rendered) ? { kind:"source", time: ctx.sourceDuration } : null;
}
export function mapTakeToRendered(editId:string, takeTime:number, edits:readonly ReplacementEdit[], ctx:ReplacementContext): number|null {
  const edit = edits.find((e)=>e.id===editId);
  if (!edit || !fin(takeTime) || takeTime < edit.take.start || takeTime > edit.take.end) return null;
  const start = mapSourceToRendered(edit.source.start, edits, ctx);
  return start === null ? null : ms(start + (takeTime - edit.take.start));
}
export function migrateLegacySave(legacy: unknown):
  { ok:true; save:{version:1;edits:ReplacementEdit[];cuts:{start:number;end:number}[];inserts:{at:number;duration:number}[]} }
  | { ok:false; errors: ReplacementError[] } {
  if (!legacy || typeof legacy !== "object" || Array.isArray(legacy))
    return { ok:false, errors:[{code:"invalid-save",message:"Save must be an object."}] };
  const l = legacy as Record<string, any>;
  const cuts = Array.isArray(l.cuts) ? l.cuts.map((c:any)=>({start:ms(c.start),end:ms(c.end)})) : [];
  const inserts = Array.isArray(l.inserts) ? l.inserts.map((i:any)=>({at:ms(i.at),duration:ms(i.duration)})) : [];
  let edits: ReplacementEdit[];
  if (Array.isArray(l.edits)) edits = l.edits;
  else if (Array.isArray(l.replacements)) edits = l.replacements.map((r:any, i:number) => ({
    version: 1, id: typeof r.id === "string" && r.id ? r.id : `legacy-${i+1}`, takeId: r.takeId,
    source: { start: r.from, end: r.to }, take: { start: r.takeStart, end: r.takeEnd } }));
  else if (l.cuts !== undefined || l.inserts !== undefined || l.version === 1) edits = [];
  else return { ok:false, errors:[{code:"invalid-save",message:"Unrecognized save format."}] };
  const r = validateReplacements(edits, { sourceDuration: Number.POSITIVE_INFINITY, cuts, inserts });
  return r.ok ? { ok:true, save:{ version:1, edits:r.edits, cuts, inserts } } : r;
}
