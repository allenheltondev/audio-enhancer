// Review of audio-inspection findings on the waveform: filter, sort, place markers, pick the interval to audition.
// Times are source (original) seconds; edited* fields map them through the cuts and inserts.
import type { Cut, Insert } from "../api/types";
import { toEditedTime } from "../transcript/cuts";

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

export interface ReviewOptions {
  categories?: readonly string[];
  severities?: readonly Severity[];
  sort?: SortKey;
  selectedId?: string | null;
  cuts?: readonly Cut[];
  inserts?: readonly Insert[];
  /** Pixels per second. */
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

export const DEFAULT_REVIEW_ZOOM = 40;
export const DEFAULT_CONTEXT = 2;
export const MIN_MARKER_PX = 2;

const RANK: Record<Severity, number> = { high: 0, medium: 1, low: 2 };

const validInterval = (f: Finding): boolean => {
  const i = f?.interval;
  return !!i && Number.isFinite(i.startSeconds) && Number.isFinite(i.endSeconds) && i.startSeconds >= 0 && i.endSeconds > i.startSeconds;
};

const round = (n: number) => Math.round(n * 100) / 100;

function measurement(f: Finding, duration: number): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(f.evidence ?? {})) {
    if (typeof value === "number" && Number.isFinite(value)) parts.push(`${key} ${round(value)}`);
  }
  parts.push(`${round(duration)} s`);
  return parts.join(", ");
}

const time = (s: number) => `${round(s)} s`;

export function reviewFindings(findings: readonly Finding[], options: ReviewOptions = {}): Review {
  const zoom = options.zoom !== undefined && Number.isFinite(options.zoom) && options.zoom > 0 ? options.zoom : DEFAULT_REVIEW_ZOOM;
  const context = options.contextSeconds !== undefined && Number.isFinite(options.contextSeconds) && options.contextSeconds >= 0
    ? options.contextSeconds : DEFAULT_CONTEXT;
  const cuts = [...(options.cuts ?? [])].sort((a, b) => a.start - b.start);
  const inserts = [...(options.inserts ?? [])].sort((a, b) => a.at - b.at);
  const sort = options.sort ?? "time";

  const seen = new Set<string>();
  const kept: Finding[] = [];
  for (const f of findings ?? []) {
    if (!f || seen.has(f.id) || !validInterval(f)) continue;
    seen.add(f.id);
    if (options.categories && !options.categories.includes(f.category)) continue;
    if (options.severities && !options.severities.includes(f.severity)) continue;
    kept.push(f);
  }

  const byTime = (a: Finding, b: Finding) =>
    a.interval.startSeconds - b.interval.startSeconds || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

  // Lanes: greedy by time, the first lane whose last marker has ended.
  const lanes = new Map<string, number>();
  const laneEnds: number[] = [];
  for (const f of [...kept].sort(byTime)) {
    let lane = laneEnds.findIndex((end) => end <= f.interval.startSeconds);
    if (lane < 0) lane = laneEnds.length;
    laneEnds[lane] = f.interval.endSeconds;
    lanes.set(f.id, lane);
  }

  const ordered = [...kept].sort((a, b) => {
    if (sort === "severity") return RANK[a.severity] - RANK[b.severity] || byTime(a, b);
    if (sort === "category") return a.category < b.category ? -1 : a.category > b.category ? 1 : byTime(a, b);
    return byTime(a, b);
  });

  const selectedId = options.selectedId != null && seen.has(options.selectedId) && kept.some((f) => f.id === options.selectedId)
    ? options.selectedId : null;

  const rows: ReviewRow[] = ordered.map((f) => {
    const { startSeconds, endSeconds } = f.interval;
    const durationSeconds = endSeconds - startSeconds;
    const editedStartSeconds = toEditedTime(cuts, startSeconds, inserts);
    const editedEndSeconds = toEditedTime(cuts, endSeconds, inserts);
    const lane = lanes.get(f.id) ?? 0;
    const explanation = f.explanation ?? `${f.category} (${f.severity} severity) from ${time(startSeconds)} to ${time(endSeconds)}.`;
    return {
      id: f.id,
      category: f.category,
      severity: f.severity,
      startSeconds,
      endSeconds,
      durationSeconds,
      editedStartSeconds,
      editedEndSeconds,
      measurement: measurement(f, durationSeconds),
      explanation,
      selected: f.id === selectedId,
      marker: {
        leftPx: startSeconds * zoom,
        widthPx: Math.max(MIN_MARKER_PX, durationSeconds * zoom),
        lane,
        ariaLabel: `${f.severity} severity ${f.category}, ${time(startSeconds)} to ${time(endSeconds)}${f.channel !== undefined ? `, channel ${f.channel}` : ""}`,
      },
    };
  });

  let audition: Review["audition"] = null;
  const sel = rows.find((r) => r.selected);
  if (sel) {
    const max = options.durationSeconds !== undefined && Number.isFinite(options.durationSeconds) ? Math.max(0, options.durationSeconds) : Infinity;
    audition = { startSeconds: Math.max(0, sel.startSeconds - context), endSeconds: Math.min(max, sel.endSeconds + context) };
  }

  return { rows, selectedId, empty: rows.length === 0, audition };
}

/** The id after or before `currentId`, wrapping. An unknown or null current starts at the first (next) or last (previous). */
export function stepFindingId(ids: readonly string[], currentId: string | null | undefined, direction: "next" | "previous" | 1 | -1): string | null {
  if (!ids.length) return null;
  const forward = direction === "next" || direction === 1;
  const at = currentId == null ? -1 : ids.indexOf(currentId);
  if (at < 0) return forward ? ids[0]! : ids[ids.length - 1]!;
  return ids[(at + (forward ? 1 : ids.length - 1)) % ids.length]!;
}
