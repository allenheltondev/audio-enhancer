// Review findings on the waveform: pure logic, no React, no DOM. Unit tested in review.test.ts.
//
// A finding is an interval of the original recording (source seconds) with a category, a severity and
// numeric evidence. Markers are laid out in source time, like the rest of the waveform, so they never
// move when cuts or inserts change. Only the rows carry edited times, mapped with the same functions the
// edited audio uses (transcript/cuts.ts).
import type { Cut, Insert } from "../api/types";
import { toEditedTime } from "../transcript/cuts";

export type Severity = "low" | "medium" | "high";
export type ReviewSort = "time" | "severity" | "category";
export type StepDirection = "next" | "previous";

export interface FindingInterval {
  startSeconds: number;
  endSeconds: number;
}

export interface Finding {
  id: string;
  category: string;
  severity: Severity;
  interval: FindingInterval;
  channel?: number;
  /** Measured values (peak level, gap length, ...). Numeric entries are summarized in `measurement`. */
  evidence?: Record<string, unknown>;
  explanation?: string;
}

export interface ReviewOptions {
  /** Only these categories (none matches nothing). Unset means all. */
  categories?: readonly string[];
  /** Only these severities (none matches nothing). Unset means all. */
  severities?: readonly Severity[];
  /** Default "time". Severity runs high, medium, low. */
  sort?: ReviewSort;
  selectedId?: string | null;
  cuts?: readonly Cut[];
  inserts?: readonly Insert[];
  /** Pixels per second. Default DEFAULT_ZOOM. */
  zoom?: number;
  /** The recording's length (seconds): the audition never runs past it. */
  durationSeconds?: number;
  /** Seconds of audio auditioned before and after a finding. Default DEFAULT_CONTEXT. */
  contextSeconds?: number;
}

export interface Marker {
  leftPx: number;
  widthPx: number;
  /** 0 for the first lane. Overlapping markers never share one. */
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
  /** A summary of the numeric evidence, e.g. "peak 0.999, gap 5". Null without numeric evidence. */
  measurement: string | null;
  /** The finding's own explanation, or one generated from its fields. */
  explanation: string;
  selected: boolean;
  marker: Marker;
}

/** The source-time interval to play: the finding plus its context, clamped to the recording. */
export interface Audition {
  startSeconds: number;
  endSeconds: number;
}

export interface ReviewResult {
  rows: ReviewRow[];
  /** The selected finding's id, or null when it is unknown or filtered out. */
  selectedId: string | null;
  empty: boolean;
  audition: Audition | null;
}

export const DEFAULT_ZOOM = 40;
export const DEFAULT_CONTEXT = 2;
/** The narrowest a marker is drawn (px), so even a very short finding can be seen and hit. */
export const MIN_MARKER_PX = 2;

const SEVERITY_RANK = new Map<string, number>([["high", 0], ["medium", 1], ["low", 2]]);

/** Plain code-unit comparison, so the order does not depend on the locale. */
const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Findings with a usable interval and a known severity, first occurrence of each id only. */
function validFindings(findings: readonly Finding[]): Finding[] {
  const seen = new Set<string>();
  const kept: Finding[] = [];
  for (const finding of findings) {
    const start = finding.interval?.startSeconds;
    const end = finding.interval?.endSeconds;
    const valid = typeof start === "number" && typeof end === "number" && Number.isFinite(start) &&
      Number.isFinite(end) && start >= 0 && end > start && SEVERITY_RANK.has(finding.severity);
    if (!valid || seen.has(finding.id)) continue;
    seen.add(finding.id);
    kept.push(finding);
  }
  return kept;
}

function compareFindings(sort: ReviewSort): (a: Finding, b: Finding) => number {
  return (a, b) => {
    const byStart = a.interval.startSeconds - b.interval.startSeconds;
    const byId = compareText(a.id, b.id);
    if (sort === "severity") {
      return (SEVERITY_RANK.get(a.severity)! - SEVERITY_RANK.get(b.severity)!) || byStart || byId;
    }
    if (sort === "category") return compareText(a.category, b.category) || byStart || byId;
    return byStart || byId;
  };
}

const formatSeconds = (seconds: number) => seconds.toFixed(2);
const formatNumber = (value: number) => String(Math.round(value * 1000) / 1000);

/** "peak 0.999, gap 5": the numeric evidence, in the order it was recorded. */
function summarizeEvidence(evidence: Record<string, unknown> | undefined): string | null {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(evidence ?? {})) {
    if (typeof value === "number" && Number.isFinite(value)) parts.push(`${key} ${formatNumber(value)}`);
  }
  return parts.length ? parts.join(", ") : null;
}

/**
 * Greedy lane assignment by time: each marker, in order of its left edge, takes the lowest lane whose
 * last marker ends before it starts. Markers whose boxes overlap therefore get distinct lanes, and
 * disjoint markers reuse lane 0.
 */
function assignLanes(boxes: ReadonlyMap<string, { leftPx: number; widthPx: number }>): Map<string, number> {
  const ordered = [...boxes].sort(([idA, a], [idB, b]) => a.leftPx - b.leftPx || compareText(idA, idB));
  const laneEnds: number[] = [];
  const lanes = new Map<string, number>();
  for (const [id, box] of ordered) {
    let lane = laneEnds.findIndex((end) => end <= box.leftPx);
    if (lane === -1) lane = laneEnds.length;
    laneEnds[lane] = box.leftPx + box.widthPx;
    lanes.set(id, lane);
  }
  return lanes;
}

/**
 * The review list for a set of findings: filtered, sorted, with edited times, marker geometry and the
 * audition for the selected finding. Input is not mutated.
 */
export function reviewFindings(findings: readonly Finding[], options: ReviewOptions = {}): ReviewResult {
  const { categories, severities, sort = "time", selectedId, cuts = [], inserts = [], contextSeconds = DEFAULT_CONTEXT } = options;
  const zoom = options.zoom !== undefined && Number.isFinite(options.zoom) && options.zoom > 0 ? options.zoom : DEFAULT_ZOOM;
  const duration = options.durationSeconds !== undefined && Number.isFinite(options.durationSeconds) ? options.durationSeconds : undefined;
  const context = Number.isFinite(contextSeconds) ? Math.max(0, contextSeconds) : DEFAULT_CONTEXT;

  const sortedCuts = [...cuts].sort((a, b) => a.start - b.start);
  const sortedInserts = [...inserts].sort((a, b) => a.at - b.at);

  const visible = validFindings(findings)
    .filter((f) => !categories || categories.includes(f.category))
    .filter((f) => !severities || severities.includes(f.severity))
    .sort(compareFindings(sort));

  const boxes = new Map<string, { leftPx: number; widthPx: number }>(visible.map((f) => {
    const leftPx = f.interval.startSeconds * zoom;
    const widthPx = Math.max(MIN_MARKER_PX, (f.interval.endSeconds - f.interval.startSeconds) * zoom);
    return [f.id, { leftPx, widthPx }];
  }));
  const lanes = assignLanes(boxes);

  const rows: ReviewRow[] = visible.map((f) => {
    const startSeconds = f.interval.startSeconds;
    const endSeconds = f.interval.endSeconds;
    const measurement = summarizeEvidence(f.evidence);
    const generated = `${f.category}: ${formatSeconds(startSeconds)} to ${formatSeconds(endSeconds)} s, ` +
      `${f.severity} severity${measurement ? `; ${measurement}` : ""}.`;
    const range = `${formatSeconds(startSeconds)} to ${formatSeconds(endSeconds)} seconds`;
    const box = boxes.get(f.id)!;
    return {
      id: f.id,
      category: f.category,
      severity: f.severity,
      startSeconds,
      endSeconds,
      durationSeconds: endSeconds - startSeconds,
      editedStartSeconds: toEditedTime(sortedCuts, startSeconds, sortedInserts),
      editedEndSeconds: toEditedTime(sortedCuts, endSeconds, sortedInserts),
      measurement,
      explanation: f.explanation?.trim() ? f.explanation : generated,
      selected: false,
      marker: {
        leftPx: box.leftPx,
        widthPx: box.widthPx,
        lane: lanes.get(f.id) ?? 0,
        ariaLabel: `${f.category}, ${f.severity} severity, ${range}${measurement ? `, ${measurement}` : ""}`,
      },
    };
  });

  const selected = rows.find((row) => row.id === selectedId);
  if (selected) selected.selected = true;
  let audition: Audition | null = null;
  if (selected) {
    const start = Math.max(0, selected.startSeconds - context);
    const end = selected.endSeconds + context;
    audition = {
      startSeconds: duration === undefined ? start : Math.min(start, duration),
      endSeconds: duration === undefined ? end : Math.min(end, duration),
    };
  }

  return { rows, selectedId: selected ? selected.id : null, empty: rows.length === 0, audition };
}

/**
 * The id before or after `currentId` in `ids` (the order the rows are shown in), wrapping at both ends.
 * An unknown or null current id starts at the first id going next, or the last going previous.
 * Returns null when there are no ids.
 */
export function stepFindingId(ids: readonly string[], currentId: string | null | undefined, direction: StepDirection): string | null {
  if (!ids.length) return null;
  const index = currentId == null ? -1 : ids.indexOf(currentId);
  if (index === -1) return direction === "next" ? ids[0]! : ids[ids.length - 1]!;
  const step = direction === "next" ? 1 : -1;
  return ids[(index + step + ids.length) % ids.length]!;
}
