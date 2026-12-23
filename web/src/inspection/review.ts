// Pure inspection review logic: no React, no DOM. Unit tested in review.test.ts.
//
// Findings are problems spotted in a recording (cuts, pauses, noise, misheard words), each with a
// category, a severity and a time interval in the ORIGINAL audio's time (source time). This module
// turns them into rows for a review list and markers for a waveform: filtering by category and
// severity, sorting, mapping source times to edited time through the saved cuts and inserts, and
// laying overlapping markers out in distinct lanes. Source times never shift; only the `edited*`
// fields on a row move.
import type { Cut, Insert } from "../api/types";
import { toEditedTime } from "../transcript/cuts";

/** How severe a finding is, from least to most. */
export type Severity = "low" | "medium" | "high";

/** A problem spotted in a recording, by time interval of the original audio (seconds). */
export interface Finding {
  id: string;
  category: string;
  severity: Severity;
  /** Source time: the interval in the original, unedited audio. */
  interval: { startSeconds: number; endSeconds: number };
  channel?: string;
  /** Numeric evidence for the finding (a peak level, a gap length, ...), if any. */
  evidence?: unknown;
  explanation?: string;
}

export interface ReviewOptions {
  /** Only these categories (an empty list matches nothing). */
  categories?: readonly string[];
  /** Only these severities (an empty list matches nothing). */
  severities?: readonly Severity[];
  /** Row order: by time (the default), by severity (high first) or by category. */
  sort?: "time" | "severity" | "category";
  /** The finding selected for audition, if any. */
  selectedId?: string;
  /** Saved cuts of the original audio, for mapping to edited time. */
  cuts?: readonly Cut[];
  /** Saved added pauses, for mapping to edited time. */
  inserts?: readonly Insert[];
  /** Pixels per second for the markers; the default matches the timeline's. */
  zoom?: number;
  /** The recording's length in seconds, for clamping the audition range. */
  durationSeconds?: number;
  /** Seconds of context to audition on either side of the selected finding; default 2. */
  contextSeconds?: number;
}

export interface FindingMarker {
  /** Left edge in pixels from time 0 at the given zoom. */
  leftPx: number;
  /** Width in pixels; never less than 2, so a short finding stays clickable. */
  widthPx: number;
  /** Overlapping markers get distinct lanes; disjoint ones reuse lane 0. */
  lane: number;
  ariaLabel: string;
}

export interface FindingRow {
  id: string;
  category: string;
  severity: Severity;
  /** Source times (original audio), never shifted by edits. */
  startSeconds: number;
  endSeconds: number;
  durationSeconds: number;
  /** The same interval in the edited audio (cuts removed, inserts added). */
  editedStartSeconds: number;
  editedEndSeconds: number;
  /** A short summary of the numeric evidence, or of the interval's length. */
  measurement: string;
  explanation: string;
  selected: boolean;
  marker: FindingMarker;
}

export interface AuditionRange {
  start: number;
  end: number;
}

export interface ReviewResult {
  rows: FindingRow[];
  /** The selected finding that survived filtering, or null. */
  selectedId: string | null;
  /** Whether no finding passed validation and filtering. */
  empty: boolean;
  /** The stretch to audition: the selected interval plus context, clamped to the recording. */
  audition: AuditionRange | null;
}

/** The default zoom (pixels per second), matching the timeline's DEFAULT_ZOOM. */
export const DEFAULT_REVIEW_ZOOM = 40;
/** The default context auditioned on either side of a selected finding (seconds). */
export const DEFAULT_CONTEXT_SECONDS = 2;
/** The narrowest a marker is drawn, in pixels. */
export const MIN_MARKER_WIDTH_PX = 2;

const SEVERITY_RANK: Record<Severity, number> = { high: 0, medium: 1, low: 2 };

/** Whether an interval is usable: finite times, start >= 0 and end after start. */
function validInterval(interval: { startSeconds: number; endSeconds: number }): boolean {
  const { startSeconds, endSeconds } = interval;
  return Number.isFinite(startSeconds) && Number.isFinite(endSeconds)
    && startSeconds >= 0 && endSeconds > startSeconds;
}

/**
 * The findings that survive: invalid intervals dropped, duplicate ids kept first. The input is
 * not mutated.
 */
function cleanFindings(findings: readonly Finding[]): Finding[] {
  const seen = new Set<string>();
  const clean: Finding[] = [];
  for (const finding of findings) {
    if (seen.has(finding.id) || !validInterval(finding.interval)) continue;
    seen.add(finding.id);
    clean.push(finding);
  }
  return clean;
}

/** The findings that pass the category and severity filters. */
function filterFindings(findings: readonly Finding[], options: ReviewOptions): Finding[] {
  return findings.filter((finding) =>
    (options.categories === undefined || options.categories.includes(finding.category))
    && (options.severities === undefined || options.severities.includes(finding.severity)));
}

/** The row order for a sort: time (start, then end, then id), severity (high first, then start, then id), or category (then start, then id). */
function compareFindings(sort: "time" | "severity" | "category"): (a: Finding, b: Finding) => number {
  const byTime = (a: Finding, b: Finding) =>
    a.interval.startSeconds - b.interval.startSeconds
    || a.interval.endSeconds - b.interval.endSeconds
    || a.id.localeCompare(b.id);
  if (sort === "severity") {
    return (a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || byTime(a, b);
  }
  if (sort === "category") {
    return (a, b) => a.category.localeCompare(b.category) || byTime(a, b);
  }
  return byTime;
}

/**
 * A short summary of the numeric evidence: a lone number, the numbers of an array, or the numeric
 * fields of an object ("peak: -12.5, gap: 1.8"). With no numeric evidence, the interval's length.
 */
function measurementOf(finding: Finding, durationSeconds: number): string {
  const { evidence } = finding;
  if (typeof evidence === "number" && Number.isFinite(evidence)) return String(evidence);
  if (Array.isArray(evidence)) {
    const numbers = evidence.filter((x): x is number => typeof x === "number" && Number.isFinite(x));
    if (numbers.length) return numbers.join(", ");
  }
  if (evidence !== null && typeof evidence === "object") {
    const fields = Object.entries(evidence as Record<string, unknown>)
      .filter((entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1]))
      .map(([key, value]) => `${key}: ${value}`);
    if (fields.length) return fields.join(", ");
  }
  return `${durationSeconds.toFixed(2)}s`;
}

/** The explanation as given, or a generated one naming the category, severity and start. */
function explanationOf(finding: Finding): string {
  return finding.explanation
    ?? `${finding.category} (${finding.severity}) at ${finding.interval.startSeconds.toFixed(2)}s`;
}

/** The marker's accessible label: severity, category and the source-time interval. */
function markerLabel(finding: Finding): string {
  const { startSeconds, endSeconds } = finding.interval;
  return `${finding.severity} ${finding.category} from ${startSeconds.toFixed(2)}s to ${endSeconds.toFixed(2)}s`;
}

/**
 * Lanes for markers laid out in time order: each marker gets the lowest lane whose last marker
 * ends at or before its start, so overlapping markers get distinct lanes and disjoint ones reuse
 * lane 0. Returns a lane number per finding id.
 */
function assignLanes(findings: readonly Finding[]): Map<string, number> {
  const byTime = [...findings].sort((a, b) =>
    a.interval.startSeconds - b.interval.startSeconds
    || a.interval.endSeconds - b.interval.endSeconds
    || a.id.localeCompare(b.id));
  const laneEnd: number[] = [];
  const lanes = new Map<string, number>();
  for (const finding of byTime) {
    const { startSeconds, endSeconds } = finding.interval;
    let lane = laneEnd.findIndex((end) => end <= startSeconds);
    if (lane < 0) lane = laneEnd.length;
    laneEnd[lane] = endSeconds;
    lanes.set(finding.id, lane);
  }
  return lanes;
}

/**
 * The review rows for a set of findings: validated, filtered and sorted, with source and edited
 * times, a measurement and explanation, and waveform markers in lanes. The selected finding's
 * audition range is the interval plus context, clamped to the recording; an unknown or filtered-out
 * selection yields no selection and no audition rather than throwing.
 */
export function reviewFindings(findings: readonly Finding[], options: ReviewOptions = {}): ReviewResult {
  const zoom = options.zoom ?? DEFAULT_REVIEW_ZOOM;
  const context = options.contextSeconds ?? DEFAULT_CONTEXT_SECONDS;
  const cuts = options.cuts ?? [];
  const inserts = options.inserts ?? [];

  const visible = filterFindings(cleanFindings(findings), options);
  const lanes = assignLanes(visible);
  const sorted = [...visible].sort(compareFindings(options.sort ?? "time"));

  const rows: FindingRow[] = sorted.map((finding) => {
    const { startSeconds, endSeconds } = finding.interval;
    const durationSeconds = endSeconds - startSeconds;
    const selected = finding.id === options.selectedId;
    return {
      id: finding.id,
      category: finding.category,
      severity: finding.severity,
      startSeconds,
      endSeconds,
      durationSeconds,
      editedStartSeconds: toEditedTime(cuts, startSeconds, inserts),
      editedEndSeconds: toEditedTime(cuts, endSeconds, inserts),
      measurement: measurementOf(finding, durationSeconds),
      explanation: explanationOf(finding),
      selected,
      marker: {
        leftPx: startSeconds * zoom,
        widthPx: Math.max(MIN_MARKER_WIDTH_PX, durationSeconds * zoom),
        lane: lanes.get(finding.id)!,
        ariaLabel: markerLabel(finding),
      },
    };
  });

  const selected = rows.find((row) => row.id === options.selectedId);
  const audition: AuditionRange | null = selected
    ? {
        start: Math.max(0, selected.startSeconds - context),
        end: options.durationSeconds === undefined
          ? selected.endSeconds + context
          : Math.min(options.durationSeconds, selected.endSeconds + context),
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
 * The id to select when moving next or previous through a list of ids: wraps around both ends; an
 * unknown or missing current id starts at the first (next) or last (previous) id; an empty list
 * gives null.
 */
export function stepFindingId(
  ids: readonly string[],
  currentId: string | null | undefined,
  direction: "next" | "previous",
): string | null {
  if (ids.length === 0) return null;
  const index = currentId == null ? -1 : ids.indexOf(currentId);
  if (index < 0) return direction === "next" ? ids[0]! : ids[ids.length - 1]!;
  const step = direction === "next" ? 1 : -1;
  return ids[(index + step + ids.length) % ids.length]!;
}
