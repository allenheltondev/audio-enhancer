// Review of audio inspection findings on the waveform: pure logic, no React, no DOM. Unit tested in
// review.test.ts.
//
// Findings are in source (original) time, the same time the timeline is laid out in, so marker x and
// width come from source times and never shift. Edited times map through the cuts and inserts the way
// the transcript editor does (transcript/cuts.ts). The audition is in source time too: the selected
// finding's interval with `contextSeconds` either side, clamped to the recording.
import type { Cut, Insert } from "../api/types";
import { toEditedTime } from "../transcript/cuts";

export type Severity = "low" | "medium" | "high";
export type ReviewSort = "time" | "severity" | "category";

export interface FindingInterval {
  startSeconds: number;
  endSeconds: number;
}

export interface Finding {
  id: string;
  category: string;
  severity: Severity;
  interval: FindingInterval;
  channel?: number | string;
  /** Measurements behind the finding, e.g. `{ peakDb: -0.2, gapSeconds: 0.6 }`. Numeric entries are summarized. */
  evidence?: Record<string, unknown>;
  /** Shown as is; generated from the category, severity and interval when missing. */
  explanation?: string;
}

export interface ReviewOptions {
  /** Keep only these categories. An empty list keeps nothing. Omitted keeps all. */
  categories?: readonly string[];
  /** Keep only these severities. An empty list keeps nothing. Omitted keeps all. */
  severities?: readonly Severity[];
  /** Default "time" (by start). "severity" is high, medium, low; "category" is by name. Ties: start, then id. */
  sort?: ReviewSort;
  selectedId?: string | null;
  /** Cuts and inserts of the edit, used to fill in the edited times. */
  cuts?: readonly Cut[];
  inserts?: readonly Insert[];
  /** Pixels per second. Default 40. */
  zoom?: number;
  /** Length of the recording. The audition is clamped to [0, durationSeconds]. */
  durationSeconds?: number;
  /** Seconds of audio either side of the selected finding. Default 2. */
  contextSeconds?: number;
}

export interface Marker {
  leftPx: number;
  /** At least 2 px, so a very short finding can still be seen and selected. */
  widthPx: number;
  /** Overlapping markers get different lanes; markers that do not overlap share lane 0. */
  lane: number;
  ariaLabel: string;
}

export interface ReviewRow {
  id: string;
  category: string;
  severity: Severity;
  startSeconds: number;
  endSeconds: number;
  durationSeconds: number;
  editedStartSeconds: number;
  editedEndSeconds: number;
  /** A summary of the numeric evidence, e.g. "peakDb: -0.2, gapSeconds: 0.6". Null without numeric evidence. */
  measurement: string | null;
  explanation: string;
  selected: boolean;
  marker: Marker;
}

export interface Audition {
  startSeconds: number;
  endSeconds: number;
}

export interface ReviewResult {
  rows: ReviewRow[];
  /** The selected id when it is among the rows, otherwise null. */
  selectedId: string | null;
  empty: boolean;
  /** Null when nothing is selected. */
  audition: Audition | null;
}

const DEFAULT_ZOOM = 40;
const DEFAULT_CONTEXT_SECONDS = 2;
const MIN_MARKER_PX = 2;
const SEVERITY_RANK: Record<Severity, number> = { high: 0, medium: 1, low: 2 };

interface Entry {
  finding: Finding;
  start: number;
  end: number;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isSeverity(value: unknown): value is Severity {
  return value === "low" || value === "medium" || value === "high";
}

function isInterval(start: unknown, end: unknown): boolean {
  return typeof start === "number" && typeof end === "number"
    && Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end > start;
}

/** Findings with a usable interval, a known severity and a new id. The first of duplicate ids is kept. */
function validEntries(findings: readonly Finding[]): Entry[] {
  const seen = new Set<string>();
  const entries: Entry[] = [];
  for (const finding of findings) {
    const interval = finding?.interval;
    if (!interval || !isInterval(interval.startSeconds, interval.endSeconds)) continue;
    if (typeof finding.id !== "string" || !isSeverity(finding.severity) || seen.has(finding.id)) continue;
    seen.add(finding.id);
    entries.push({ finding, start: interval.startSeconds, end: interval.endSeconds });
  }
  return entries;
}

function comparator(sort: ReviewSort | undefined): (a: Entry, b: Entry) => number {
  const byStartThenId = (a: Entry, b: Entry) => a.start - b.start || compareText(a.finding.id, b.finding.id);
  if (sort === "severity") {
    return (a, b) => SEVERITY_RANK[a.finding.severity] - SEVERITY_RANK[b.finding.severity] || byStartThenId(a, b);
  }
  if (sort === "category") {
    return (a, b) => compareText(a.finding.category, b.finding.category) || byStartThenId(a, b);
  }
  return byStartThenId;
}

/** Sorted copies of the edit's cuts and inserts, dropping malformed ones. The inputs are not changed. */
function editList(options: ReviewOptions): { cuts: Cut[]; inserts: Insert[] } {
  const cuts = (options.cuts ?? [])
    .filter((cut) => Number.isFinite(cut.start) && Number.isFinite(cut.end) && cut.end > cut.start)
    .map((cut) => ({ start: cut.start, end: cut.end }))
    .sort((a, b) => a.start - b.start);
  const inserts = (options.inserts ?? [])
    .filter((insert) => Number.isFinite(insert.at) && Number.isFinite(insert.duration) && insert.duration >= 0)
    .map((insert) => ({ at: insert.at, duration: insert.duration }))
    .sort((a, b) => a.at - b.at);
  return { cuts, inserts };
}

/** `evidence` as "key: value" pairs, numeric entries only. Null when there are none. */
function summarizeEvidence(evidence: Record<string, unknown> | undefined): string | null {
  if (!evidence) return null;
  const parts = Object.entries(evidence)
    .filter((entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1]))
    .map(([key, value]) => `${key}: ${Number(value.toFixed(2))}`);
  return parts.length ? parts.join(", ") : null;
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function describeInterval(start: number, end: number): string {
  return `from ${start.toFixed(2)} s to ${end.toFixed(2)} s`;
}

/** A marker's x and width in pixels for a source-time interval at `zoom`. */
function markerSpan(start: number, end: number, zoom: number): { leftPx: number; widthPx: number } {
  return { leftPx: start * zoom, widthPx: Math.max(MIN_MARKER_PX, (end - start) * zoom) };
}

/**
 * Greedy lane assignment in time order (by left edge, then id): each marker takes the lowest lane
 * whose previous marker has already ended. Disjoint markers therefore all share lane 0.
 */
function assignLanes(markers: readonly { id: string; leftPx: number; widthPx: number }[]): Map<string, number> {
  const laneEnds: number[] = [];
  const lanes = new Map<string, number>();
  const ordered = [...markers].sort((a, b) => a.leftPx - b.leftPx || compareText(a.id, b.id));
  for (const marker of ordered) {
    let lane = laneEnds.findIndex((end) => end <= marker.leftPx);
    if (lane === -1) {
      lane = laneEnds.length;
      laneEnds.push(0);
    }
    laneEnds[lane] = marker.leftPx + marker.widthPx;
    lanes.set(marker.id, lane);
  }
  return lanes;
}

/**
 * The review list for a set of findings: filtered, sorted, with edited times, marker geometry and
 * lanes, and the selected finding's audition. Does not change its inputs.
 */
export function reviewFindings(findings: readonly Finding[], options: ReviewOptions = {}): ReviewResult {
  const categories = options.categories ? new Set(options.categories) : null;
  const severities = options.severities ? new Set(options.severities) : null;
  const zoom = typeof options.zoom === "number" && Number.isFinite(options.zoom) && options.zoom > 0 ? options.zoom : DEFAULT_ZOOM;
  const duration = typeof options.durationSeconds === "number" && Number.isFinite(options.durationSeconds) && options.durationSeconds >= 0
    ? options.durationSeconds
    : Infinity;
  const context = typeof options.contextSeconds === "number" && Number.isFinite(options.contextSeconds) && options.contextSeconds >= 0
    ? options.contextSeconds
    : DEFAULT_CONTEXT_SECONDS;
  const { cuts, inserts } = editList(options);

  const entries = validEntries(findings)
    .filter(({ finding }) => (!categories || categories.has(finding.category)) && (!severities || severities.has(finding.severity)))
    .sort(comparator(options.sort));

  const lanes = assignLanes(entries.map(({ finding, start, end }) => ({ id: finding.id, ...markerSpan(start, end, zoom) })));

  const rows: ReviewRow[] = entries.map(({ finding, start, end }) => {
    const measurement = summarizeEvidence(finding.evidence);
    const explanation = typeof finding.explanation === "string" && finding.explanation.trim()
      ? finding.explanation
      : `${capitalize(finding.severity)} ${finding.category} finding ${describeInterval(start, end)}.`;
    const ariaLabel = `${finding.severity} severity ${finding.category} finding ${describeInterval(start, end)}`
      + (measurement ? `. ${measurement}` : "");
    return {
      id: finding.id,
      category: finding.category,
      severity: finding.severity,
      startSeconds: start,
      endSeconds: end,
      durationSeconds: end - start,
      editedStartSeconds: toEditedTime(cuts, start, inserts),
      editedEndSeconds: toEditedTime(cuts, end, inserts),
      measurement,
      explanation,
      selected: finding.id === options.selectedId,
      marker: { ...markerSpan(start, end, zoom), lane: lanes.get(finding.id)!, ariaLabel },
    };
  });

  const selected = rows.find((row) => row.selected);
  const audition = selected
    ? {
      startSeconds: Math.min(duration, Math.max(0, selected.startSeconds - context)),
      endSeconds: Math.min(duration, Math.max(0, selected.endSeconds + context)),
    }
    : null;

  return {
    rows,
    selectedId: selected ? selected.id : null,
    empty: rows.length === 0,
    audition,
  };
}

/**
 * The id after (`next`) or before (`previous`) `currentId` in `ids`, wrapping at either end. An
 * unknown or null current starts at the first id going forward and at the last going back. Null when
 * there are no ids.
 */
export function stepFindingId(ids: readonly string[], currentId: string | null | undefined, direction: "next" | "previous"): string | null {
  if (!ids.length) return null;
  const index = currentId == null ? -1 : ids.indexOf(currentId);
  if (index === -1) return direction === "next" ? ids[0]! : ids[ids.length - 1]!;
  const step = direction === "next" ? 1 : -1;
  return ids[(index + step + ids.length) % ids.length]!;
}
