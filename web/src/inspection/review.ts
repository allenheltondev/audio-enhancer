// Audio inspection: review findings on the waveform. Pure logic, no React, no DOM. Unit tested in
// review.test.ts.
//
// A finding is something worth listening to: a cut, a pause, a noise spike, an off-script word. Each
// has a category, a severity and a time interval in the ORIGINAL audio (source time). This module
// turns a list of findings into table rows and waveform markers: filtered by category and severity,
// sorted, with source times mapped to edited time through the cuts and inserts, marker positions in
// pixels at the current zoom, overlapping markers put on distinct lanes, and the selected finding's
// audition range (the interval plus context, clamped to the recording).
import type { Cut, Insert } from "../api/types";
import { toEditedTime } from "../transcript/cuts";

/** A finding to review, in source (original audio) time. */
export interface Finding {
  id: string;
  category: string;
  severity: "low" | "medium" | "high";
  interval: { startSeconds: number; endSeconds: number };
  channel?: string;
  /** Numeric evidence behind the finding (a peak level, a gap length, ...). Summarized as the row's measurement. */
  evidence?: unknown;
  /** Why it was flagged. Passes through to the row; generated when absent. */
  explanation?: string;
}

export type FindingSeverity = Finding["severity"];
export type FindingSort = "time" | "severity" | "category";

export interface ReviewOptions {
  /** Keep only these categories. Empty or absent keeps everything. */
  categories?: readonly string[];
  /** Keep only these severities. Empty or absent keeps everything. */
  severities?: readonly FindingSeverity[];
  /** Row order. Default "time". */
  sort?: FindingSort;
  /** The finding selected for audition, if any. */
  selectedId?: string;
  /** Removed ranges of the original audio, to map source times to edited time. */
  cuts?: readonly Cut[];
  /** Silences added at points of the original audio. */
  inserts?: readonly Insert[];
  /** Pixels per second for the markers. Default 40. */
  zoom?: number;
  /** The recording's length in seconds, for clamping the audition range. */
  durationSeconds?: number;
  /** Seconds of context to audition on either side of the selected interval. Default 2. */
  contextSeconds?: number;
}

export interface FindingRow {
  id: string;
  category: string;
  severity: FindingSeverity;
  /** Source (original audio) times, never shifted by edits. */
  startSeconds: number;
  endSeconds: number;
  durationSeconds: number;
  /** The same interval in edited time (through the cuts and inserts). */
  editedStartSeconds: number;
  editedEndSeconds: number;
  /** A short summary of the numeric evidence (a peak, a gap). */
  measurement: string;
  explanation: string;
  selected: boolean;
  marker: {
    /** Left edge in pixels at the current zoom. */
    leftPx: number;
    /** Width in pixels, at least 2 so a short finding stays clickable. */
    widthPx: number;
    /** Overlapping markers get distinct lanes; disjoint markers share lane 0. */
    lane: number;
    ariaLabel: string;
  };
}

export interface ReviewResult {
  rows: FindingRow[];
  /** The selected finding's id, or null when it is unknown or filtered out. */
  selectedId: string | null;
  empty: boolean;
  /** The interval to audition (source time ± context, clamped to the recording), or null. */
  audition: { start: number; end: number } | null;
}

const SEVERITY_RANK: Record<FindingSeverity, number> = { high: 0, medium: 1, low: 2 };

export const DEFAULT_ZOOM = 40;
export const DEFAULT_CONTEXT_SECONDS = 2;
/** A marker is never narrower than this, so a short finding stays clickable. */
export const MIN_MARKER_WIDTH_PX = 2;

/** The findings that survive validation: a finite interval with end after start and start at or after 0, and a unique id (first wins). */
function validFindings(findings: readonly Finding[]): Finding[] {
  const seen = new Set<string>();
  const valid: Finding[] = [];
  for (const finding of findings) {
    const { startSeconds, endSeconds } = finding.interval;
    if (!Number.isFinite(startSeconds) || !Number.isFinite(endSeconds)) continue;
    if (startSeconds < 0 || endSeconds <= startSeconds) continue;
    if (seen.has(finding.id)) continue;
    seen.add(finding.id);
    valid.push(finding);
  }
  return valid;
}

/** The findings that pass the category and severity filters. */
function filterFindings(findings: readonly Finding[], options: ReviewOptions): Finding[] {
  const categories = options.categories?.length ? new Set(options.categories) : undefined;
  const severities = options.severities?.length ? new Set(options.severities) : undefined;
  return findings.filter((finding) =>
    (!categories || categories.has(finding.category)) &&
    (!severities || severities.has(finding.severity)));
}

/** Rows in the requested order. */
function sortFindings(findings: readonly Finding[], sort: FindingSort): Finding[] {
  const sorted = [...findings];
  if (sort === "severity") {
    sorted.sort((a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      a.interval.startSeconds - b.interval.startSeconds ||
      a.id.localeCompare(b.id));
  } else if (sort === "category") {
    sorted.sort((a, b) =>
      a.category.localeCompare(b.category) ||
      a.interval.startSeconds - b.interval.startSeconds ||
      a.id.localeCompare(b.id));
  } else {
    sorted.sort((a, b) =>
      a.interval.startSeconds - b.interval.startSeconds ||
      a.id.localeCompare(b.id));
  }
  return sorted;
}

/** A short human summary of the finding's numeric evidence: "peak -3.2 dB", "gap 1.8 s", or the numbers joined. */
function measurementOf(evidence: unknown): string {
  if (evidence == null) return "";
  if (typeof evidence === "number") return formatNumber(evidence);
  if (typeof evidence === "string") return evidence;
  if (typeof evidence === "object") {
    const record = evidence as Record<string, unknown>;
    const parts: string[] = [];
    for (const [key, value] of Object.entries(record)) {
      if (typeof value === "number" && Number.isFinite(value)) parts.push(`${key} ${formatNumber(value)}`);
      else if (typeof value === "string") parts.push(`${key} ${value}`);
    }
    return parts.join(", ");
  }
  return String(evidence);
}

const formatNumber = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/\.?0+$/, ""));

/** The row's explanation: the finding's own, or a generated one from its category and severity. */
function explanationOf(finding: Finding): string {
  if (finding.explanation) return finding.explanation;
  const when = `${finding.interval.startSeconds.toFixed(2)}s–${finding.interval.endSeconds.toFixed(2)}s`;
  return `${finding.category} (${finding.severity}) at ${when}`;
}

/** A label for the marker, for screen readers and tooltips. */
function ariaLabelOf(finding: Finding, row: Omit<FindingRow, "marker">): string {
  const channel = finding.channel ? `, channel ${finding.channel}` : "";
  const measurement = row.measurement ? `, ${row.measurement}` : "";
  return `${finding.category}, ${finding.severity} severity, ${row.startSeconds.toFixed(2)} to ${row.endSeconds.toFixed(2)} seconds${channel}${measurement}`;
}

/**
 * Assigns lanes to markers so overlapping ones are on distinct lanes. Markers are considered in
 * time order; each takes the lowest lane whose last marker ends at or before its start. Disjoint
 * markers all land on lane 0.
 */
function assignLanes(rows: FindingRow[]): void {
  const laneEnd: number[] = [];
  const byTime = [...rows].sort((a, b) => a.startSeconds - b.startSeconds || a.id.localeCompare(b.id));
  for (const row of byTime) {
    let lane = 0;
    while (lane < laneEnd.length && laneEnd[lane]! > row.startSeconds) lane++;
    laneEnd[lane] = row.endSeconds;
    row.marker.lane = lane;
  }
}

/**
 * Turns findings into table rows and waveform markers: filtered, sorted, with edited times, marker
 * geometry and lanes, and the selected finding's audition range. The input is not mutated.
 */
export function reviewFindings(findings: readonly Finding[], options: ReviewOptions = {}): ReviewResult {
  const zoom = options.zoom ?? DEFAULT_ZOOM;
  const context = options.contextSeconds ?? DEFAULT_CONTEXT_SECONDS;
  const cuts = options.cuts ?? [];
  const inserts = options.inserts ?? [];

  const valid = validFindings(findings);
  const filtered = filterFindings(valid, options);
  const sorted = sortFindings(filtered, options.sort ?? "time");

  const rows: FindingRow[] = sorted.map((finding) => {
    const { startSeconds, endSeconds } = finding.interval;
    const editedStartSeconds = toEditedTime(cuts, startSeconds, inserts);
    const editedEndSeconds = toEditedTime(cuts, endSeconds, inserts);
    const measurement = measurementOf(finding.evidence);
    const row = {
      id: finding.id,
      category: finding.category,
      severity: finding.severity,
      startSeconds,
      endSeconds,
      durationSeconds: endSeconds - startSeconds,
      editedStartSeconds,
      editedEndSeconds,
      measurement,
      explanation: explanationOf(finding),
      selected: finding.id === options.selectedId,
      marker: {
        leftPx: startSeconds * zoom,
        widthPx: Math.max(MIN_MARKER_WIDTH_PX, (endSeconds - startSeconds) * zoom),
        lane: 0,
        ariaLabel: "",
      },
    };
    row.marker.ariaLabel = ariaLabelOf(finding, row);
    return row;
  });
  assignLanes(rows);

  const selectedRow = options.selectedId ? rows.find((row) => row.id === options.selectedId) : undefined;
  const selectedId = selectedRow ? selectedRow.id : null;
  const audition = selectedRow
    ? (() => {
        const duration = options.durationSeconds;
        let start = Math.max(0, selectedRow.startSeconds - context);
        let end = selectedRow.endSeconds + context;
        if (duration !== undefined && Number.isFinite(duration) && duration >= 0) {
          start = Math.min(start, duration);
          end = Math.min(end, duration);
        }
        return { start, end };
      })()
    : null;

  return { rows, selectedId, empty: rows.length === 0, audition };
}

/**
 * The id to select when moving next or previous through a list of ids. Wraps in both directions; an
 * unknown or null current id starts at the first (next) or last (previous) id; an empty list gives
 * null.
 */
export function stepFindingId(
  ids: readonly string[],
  currentId: string | null | undefined,
  direction: "next" | "previous",
): string | null {
  if (ids.length === 0) return null;
  const index = currentId ? ids.indexOf(currentId) : -1;
  if (index < 0) return direction === "next" ? ids[0]! : ids[ids.length - 1]!;
  const step = direction === "next" ? 1 : -1;
  return ids[(index + step + ids.length) % ids.length]!;
}
