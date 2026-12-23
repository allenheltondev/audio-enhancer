// Pure model for reviewing audio-inspection findings on the waveform: filtering, sorting, edited-time
// mapping, marker layout and audition range. Times are source seconds unless named edited*.

export type Severity = "low" | "medium" | "high";
export type SortKey = "time" | "severity" | "category";

export interface Finding {
  id: string;
  category: string;
  severity: Severity;
  interval: { startSeconds: number; endSeconds: number };
  channel?: number | string;
  evidence?: Record<string, unknown>;
  explanation?: string;
}

export interface Cut { startSeconds: number; endSeconds: number }
/** Silence of `durationSeconds` added at source time `atSeconds`. */
export interface Insert { atSeconds: number; durationSeconds: number }

export interface ReviewOptions {
  categories?: readonly string[];
  severities?: readonly Severity[];
  sort?: SortKey;
  selectedId?: string | null;
  cuts?: readonly Cut[];
  inserts?: readonly Insert[];
  zoom?: number;
  durationSeconds?: number;
  contextSeconds?: number;
}

export interface Marker { leftPx: number; widthPx: number; lane: number; ariaLabel: string }

export interface ReviewRow {
  id: string;
  category: string;
  severity: Severity;
  startSeconds: number;
  endSeconds: number;
  durationSeconds: number;
  editedStartSeconds: number;
  editedEndSeconds: number;
  measurement: string;
  explanation: string;
  selected: boolean;
  marker: Marker;
}

export interface Review {
  rows: ReviewRow[];
  selectedId: string | null;
  empty: boolean;
  audition: { startSeconds: number; endSeconds: number } | null;
}

const RANK: Record<Severity, number> = { high: 3, medium: 2, low: 1 };
const DEFAULT_ZOOM = 40;
const DEFAULT_CONTEXT = 2;
export const MIN_MARKER_PX = 2;

const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function validInterval(f: Finding): boolean {
  const i = f?.interval;
  return !!i && num(i.startSeconds) && num(i.endSeconds) && i.startSeconds >= 0 && i.endSeconds > i.startSeconds;
}

const round = (v: number) => Math.round(v * 1000) / 1000;

function mergedCuts(cuts: readonly Cut[] | undefined): Cut[] {
  const list = (cuts ?? [])
    .filter((c) => c && num(c.startSeconds) && num(c.endSeconds) && c.endSeconds > c.startSeconds)
    .map((c) => ({ startSeconds: c.startSeconds, endSeconds: c.endSeconds }))
    .sort((a, b) => a.startSeconds - b.startSeconds);
  const out: Cut[] = [];
  for (const c of list) {
    const last = out[out.length - 1];
    if (last && c.startSeconds <= last.endSeconds) last.endSeconds = Math.max(last.endSeconds, c.endSeconds);
    else out.push(c);
  }
  return out;
}

/** Maps a source time to edited time: minus cut time before it, plus inserts at or before it (before it when `end`). */
function mapTime(t: number, cuts: Cut[], inserts: readonly Insert[], end: boolean): number {
  let shift = 0;
  for (const c of cuts) {
    if (c.startSeconds >= t) break;
    shift -= Math.min(t, c.endSeconds) - c.startSeconds;
  }
  for (const ins of inserts) {
    if (ins.atSeconds < t || (!end && ins.atSeconds === t)) shift += ins.durationSeconds;
  }
  return Math.max(0, t + shift);
}

const fmt = (v: number) => (Number.isInteger(v) ? String(v) : String(round(v)));

function measure(evidence: Record<string, unknown> | undefined, duration: number): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(evidence ?? {})) {
    if (num(value)) parts.push(`${key} ${fmt(value)}`);
  }
  return parts.length ? parts.join(", ") : `${fmt(round(duration))} s`;
}

function explain(f: Finding, measurement: string): string {
  if (typeof f.explanation === "string" && f.explanation) return f.explanation;
  return `${f.category} (${f.severity}) at ${fmt(round(f.interval.startSeconds))}-${fmt(round(f.interval.endSeconds))} s: ${measurement}`;
}

function compare(sort: SortKey) {
  return (a: ReviewRow, b: ReviewRow): number => {
    const byTime = a.startSeconds - b.startSeconds;
    const byId = a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    if (sort === "severity") return RANK[b.severity] - RANK[a.severity] || byTime || byId;
    if (sort === "category") return (a.category < b.category ? -1 : a.category > b.category ? 1 : 0) || byTime || byId;
    return byTime || byId;
  };
}

export function reviewFindings(findings: readonly Finding[] | null | undefined, options: ReviewOptions = {}): Review {
  const zoom = num(options.zoom) && options.zoom > 0 ? options.zoom : DEFAULT_ZOOM;
  const context = num(options.contextSeconds) && options.contextSeconds >= 0 ? options.contextSeconds : DEFAULT_CONTEXT;
  const cuts = mergedCuts(options.cuts);
  const inserts = (options.inserts ?? []).filter((i) => i && num(i.atSeconds) && num(i.durationSeconds) && i.durationSeconds > 0);
  const categories = options.categories?.length ? new Set(options.categories) : undefined;
  const severities = options.severities?.length ? new Set(options.severities) : undefined;

  const seen = new Set<string>();
  const rows: ReviewRow[] = [];
  for (const f of findings ?? []) {
    if (!f || seen.has(f.id) || !validInterval(f)) continue;
    seen.add(f.id);
    if (categories && !categories.has(f.category)) continue;
    if (severities && !severities.has(f.severity)) continue;
    const { startSeconds, endSeconds } = f.interval;
    const durationSeconds = endSeconds - startSeconds;
    const measurement = measure(f.evidence, durationSeconds);
    rows.push({
      id: f.id,
      category: f.category,
      severity: f.severity,
      startSeconds,
      endSeconds,
      durationSeconds,
      editedStartSeconds: mapTime(startSeconds, cuts, inserts, false),
      editedEndSeconds: mapTime(endSeconds, cuts, inserts, true),
      measurement,
      explanation: explain(f, measurement),
      selected: false,
      marker: {
        leftPx: startSeconds * zoom,
        widthPx: Math.max(MIN_MARKER_PX, durationSeconds * zoom),
        lane: 0,
        ariaLabel: `${f.severity} ${f.category}, ${fmt(round(startSeconds))} to ${fmt(round(endSeconds))} seconds, ${measurement}`,
      },
    });
  }

  // Lanes: greedy by time; a marker takes the first lane whose last marker has ended.
  const laneEnds: number[] = [];
  for (const row of [...rows].sort((a, b) => a.startSeconds - b.startSeconds || (a.id < b.id ? -1 : 1))) {
    const left = row.marker.leftPx;
    let lane = laneEnds.findIndex((end) => end <= left);
    if (lane < 0) lane = laneEnds.length;
    laneEnds[lane] = left + row.marker.widthPx;
    row.marker.lane = lane;
  }

  rows.sort(compare(options.sort ?? "time"));

  const picked = options.selectedId != null ? rows.find((r) => r.id === options.selectedId) : undefined;
  if (picked) picked.selected = true;
  let audition: Review["audition"] = null;
  if (picked) {
    const max = num(options.durationSeconds) ? Math.max(0, options.durationSeconds) : Infinity;
    audition = {
      startSeconds: Math.min(max, Math.max(0, picked.startSeconds - context)),
      endSeconds: Math.min(max, Math.max(0, picked.endSeconds + context)),
    };
  }
  return { rows, selectedId: picked ? picked.id : null, empty: rows.length === 0, audition };
}

/** Next or previous id in `ids`, wrapping. An unknown or null current starts at the first (next) or last (previous). */
export function stepFindingId(ids: readonly string[], currentId: string | null | undefined, direction: "next" | "previous" | 1 | -1): string | null {
  if (!ids.length) return null;
  const forward = direction === "next" || direction === 1;
  const at = currentId == null ? -1 : ids.indexOf(currentId);
  if (at < 0) return (forward ? ids[0] : ids[ids.length - 1]) ?? null;
  return ids[(at + (forward ? 1 : -1) + ids.length) % ids.length] ?? null;
}
