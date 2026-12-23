// Core of the findings review: filter, sort, map to the edited timeline and lay markers out on the waveform.
export type Severity = "low" | "medium" | "high";
export type SortKey = "time" | "severity" | "category";

export interface Interval { startSeconds: number; endSeconds: number }
export interface Finding {
  id: string;
  category: string;
  severity: Severity;
  interval: Interval;
  channel?: number | string;
  evidence?: Record<string, unknown>;
  explanation?: string;
}
/** Source-time range removed from the edit. */
export type Cut = Interval;
/** Silence of durationSeconds added at a source time. */
export interface Insert { atSeconds: number; durationSeconds: number }

export interface ReviewOptions {
  categories?: string[];
  severities?: Severity[];
  sort?: SortKey;
  selectedId?: string | null;
  cuts?: Cut[];
  inserts?: Insert[];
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
  audition: Interval | null;
}

const RANK: Record<Severity, number> = { high: 3, medium: 2, low: 1 };
const DEFAULT_ZOOM = 40;
const DEFAULT_CONTEXT = 2;
const MIN_WIDTH_PX = 2;

const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function valid(f: Finding): boolean {
  const i = f?.interval;
  return !!i && num(i.startSeconds) && num(i.endSeconds) && i.startSeconds >= 0 && i.endSeconds > i.startSeconds;
}

/** Maps a source time onto the edited timeline. A time inside a cut lands at the cut's start. */
function toEdited(t: number, cuts: Cut[], inserts: Insert[]): number {
  let out = t;
  for (const c of cuts) {
    if (!num(c.startSeconds) || !num(c.endSeconds) || c.endSeconds <= c.startSeconds) continue;
    if (t >= c.endSeconds) out -= c.endSeconds - c.startSeconds;
    else if (t > c.startSeconds) out -= t - c.startSeconds;
  }
  for (const n of inserts) {
    if (num(n.atSeconds) && num(n.durationSeconds) && n.durationSeconds > 0 && t >= n.atSeconds) out += n.durationSeconds;
  }
  return out;
}

const round = (n: number) => Math.round(n * 1000) / 1000;
const fmt = (n: number) => String(round(n));

function measure(f: Finding, duration: number): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(f.evidence ?? {})) {
    if (!num(value)) continue;
    const unit = /db/i.test(key) ? " dB" : /(seconds|gap|duration)$/i.test(key) ? " s" : "";
    parts.push(`${key} ${fmt(value)}${unit}`);
  }
  parts.push(`${fmt(duration)} s long`);
  return parts.join(", ");
}

function explain(f: Finding, duration: number): string {
  if (typeof f.explanation === "string" && f.explanation.trim()) return f.explanation;
  return `${f.severity.charAt(0).toUpperCase()}${f.severity.slice(1)} severity ${f.category} finding lasting ${fmt(duration)} s.`;
}

export function reviewFindings(findings: readonly Finding[], options: ReviewOptions = {}): Review {
  const zoom = num(options.zoom) && options.zoom > 0 ? options.zoom : DEFAULT_ZOOM;
  const context = num(options.contextSeconds) && options.contextSeconds >= 0 ? options.contextSeconds : DEFAULT_CONTEXT;
  const cuts = options.cuts ?? [];
  const inserts = options.inserts ?? [];
  const seen = new Set<string>();
  const kept: Finding[] = [];
  for (const f of findings ?? []) {
    if (!f || !valid(f) || seen.has(f.id)) continue;
    seen.add(f.id);
    if (options.categories && !options.categories.includes(f.category)) continue;
    if (options.severities && !options.severities.includes(f.severity)) continue;
    kept.push(f);
  }
  const start = (f: Finding) => f.interval.startSeconds;
  const byTime = (a: Finding, b: Finding) => start(a) - start(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const sort = options.sort ?? "time";
  kept.sort(
    sort === "severity" ? (a, b) => RANK[b.severity] - RANK[a.severity] || byTime(a, b)
    : sort === "category" ? (a, b) => (a.category < b.category ? -1 : a.category > b.category ? 1 : 0) || byTime(a, b)
    : byTime,
  );

  // Lanes are assigned greedily in time order, independent of the display sort.
  const lanes = new Map<string, number>();
  const laneEnds: number[] = [];
  for (const f of [...kept].sort(byTime)) {
    let lane = laneEnds.findIndex((end) => end <= start(f));
    if (lane < 0) lane = laneEnds.length;
    laneEnds[lane] = f.interval.endSeconds;
    lanes.set(f.id, lane);
  }

  const selected = options.selectedId != null && kept.some((f) => f.id === options.selectedId) ? options.selectedId : null;
  const rows = kept.map((f): ReviewRow => {
    const { startSeconds, endSeconds } = f.interval;
    const durationSeconds = endSeconds - startSeconds;
    const marker = {
      leftPx: startSeconds * zoom,
      widthPx: Math.max(MIN_WIDTH_PX, durationSeconds * zoom),
      lane: lanes.get(f.id) ?? 0,
      ariaLabel: `${f.severity} ${f.category}, ${fmt(startSeconds)} to ${fmt(endSeconds)} seconds`,
    };
    return {
      id: f.id,
      category: f.category,
      severity: f.severity,
      startSeconds,
      endSeconds,
      durationSeconds,
      editedStartSeconds: toEdited(startSeconds, cuts, inserts),
      editedEndSeconds: toEdited(endSeconds, cuts, inserts),
      measurement: measure(f, durationSeconds),
      explanation: explain(f, durationSeconds),
      selected: f.id === selected,
      marker,
    };
  });

  let audition: Interval | null = null;
  const row = rows.find((r) => r.selected);
  if (row) {
    const max = num(options.durationSeconds) ? options.durationSeconds : Infinity;
    audition = {
      startSeconds: Math.max(0, row.startSeconds - context),
      endSeconds: Math.min(max, row.endSeconds + context),
    };
  }
  return { rows, selectedId: selected, empty: rows.length === 0, audition };
}

/** Next or previous finding id, wrapping at both ends. */
export function stepFindingId(ids: readonly string[], currentId: string | null | undefined, direction: "next" | "previous" | 1 | -1): string | null {
  if (!ids.length) return null;
  const forward = direction === "next" || direction === 1;
  const at = currentId == null ? -1 : ids.indexOf(currentId);
  if (at < 0) return forward ? (ids[0] ?? null) : (ids[ids.length - 1] ?? null);
  return ids[(at + (forward ? 1 : -1) + ids.length) % ids.length] ?? null;
}
