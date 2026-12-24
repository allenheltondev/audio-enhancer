// Review findings on the waveform: pure logic, no React, no DOM. Unit tested in review.test.ts.
//
// A finding is a stretch of the source audio (seconds) that a check flagged: a click, a clipped peak,
// a long gap. reviewFindings turns a list of them into what the review panel shows: sorted and
// filtered rows, each with its edited-audio times (through the transcript's cuts and inserts), a
// measurement and an explanation, a marker on the waveform (pixels at a zoom, a lane when markers
// overlap in time) and the audition range around the selected finding.
//
// Source times are never shifted: only the edited* fields map through the edits. Input is never
// mutated.
import type { Cut, Insert } from "../api/types";
import { toEditedTime } from "../transcript/cuts";

export type FindingSeverity = "low" | "medium" | "high";
export type FindingSort = "time" | "severity" | "category";
export type StepDirection = "next" | "previous";

export interface ReviewFinding {
  id: string;
  category: string;
  severity: FindingSeverity;
  /** Source time (seconds). Must be finite, start at 0 or later and end after it starts. */
  interval: { startSeconds: number; endSeconds: number };
  channel?: number;
  /** Numbers the check measured (peak, gap, ...). Numeric entries are summarized into `measurement`. */
  evidence?: Readonly<Record<string, unknown>>;
  /** Shown as the row's explanation when present; generated otherwise. */
  explanation?: string;
}

export interface ReviewOptions {
  /** Keep only these categories. Undefined keeps all; an empty list keeps none. */
  categories?: readonly string[];
  /** Keep only these severities. Undefined keeps all; an empty list keeps none. */
  severities?: readonly FindingSeverity[];
  /** "time" (default), "severity" (high first) or "category" (A-Z). Ties go by start, then id. */
  sort?: FindingSort;
  selectedId?: string | null;
  /** Cuts of the source audio (see cuts.ts). Used only to map times to the edited audio. */
  cuts?: readonly Cut[];
  /** Added pauses of the source audio. Used only to map times to the edited audio. */
  inserts?: readonly Insert[];
  /** Pixels per second of source time for the marker geometry. Default 40. */
  zoom?: number;
  /** Length of the source audio (seconds). When given, the audition is clamped to [0, duration]. */
  durationSeconds?: number;
  /** Seconds of audio to audition before and after the selected finding. Default 2. */
  contextSeconds?: number;
}

export interface ReviewMarker {
  leftPx: number;
  widthPx: number;
  /** 0 for the first lane; overlapping markers get distinct lanes. */
  lane: number;
  ariaLabel: string;
}

export interface ReviewRow {
  id: string;
  category: string;
  severity: FindingSeverity;
  channel: number | null;
  startSeconds: number;
  endSeconds: number;
  durationSeconds: number;
  editedStartSeconds: number;
  editedEndSeconds: number;
  measurement: string;
  explanation: string;
  selected: boolean;
  marker: ReviewMarker;
}

/** The source-time range to play for the selected finding, with its context. */
export interface ReviewAudition {
  startSeconds: number;
  endSeconds: number;
}

export interface ReviewResult {
  rows: ReviewRow[];
  /** The selected finding's id, or null when none is selected or it is not in `rows`. */
  selectedId: string | null;
  empty: boolean;
  audition: ReviewAudition | null;
}

export const DEFAULT_REVIEW_ZOOM = 40;
export const DEFAULT_REVIEW_CONTEXT_SECONDS = 2;
/** The narrowest a marker is drawn, so that a very short finding is still visible. */
export const MIN_MARKER_PX = 2;

export function reviewFindings(findings: readonly ReviewFinding[], options: ReviewOptions = {}): ReviewResult {
  const zoom = positiveOr(options.zoom, DEFAULT_REVIEW_ZOOM);
  const context = nonNegativeOr(options.contextSeconds, DEFAULT_REVIEW_CONTEXT_SECONDS);
  const duration = isNonNegative(options.durationSeconds) ? options.durationSeconds : undefined;
  const cuts = sortedCuts(options.cuts ?? []);
  const inserts = sortedInserts(options.inserts ?? []);

  const kept = filterFindings(validFindings(findings), options);
  const lanes = assignLanes([...kept].sort(compareByTime));
  const ordered = [...kept].sort(comparatorFor(options.sort));
  const selected = options.selectedId == null ? undefined : kept.find((f) => f.id === options.selectedId);

  const rows = ordered.map((finding): ReviewRow => {
    const start = finding.interval.startSeconds;
    const end = finding.interval.endSeconds;
    const length = end - start;
    const measurement = measurementOf(finding, length);
    const isSelected = finding === selected;
    return {
      id: finding.id,
      category: finding.category,
      severity: finding.severity,
      channel: finding.channel ?? null,
      startSeconds: start,
      endSeconds: end,
      durationSeconds: length,
      editedStartSeconds: toEditedTime(cuts, start, inserts),
      editedEndSeconds: toEditedTime(cuts, end, inserts),
      measurement,
      explanation: explanationOf(finding, measurement),
      selected: isSelected,
      marker: {
        leftPx: start * zoom,
        widthPx: Math.max(MIN_MARKER_PX, length * zoom),
        lane: lanes.get(finding) ?? 0,
        ariaLabel: ariaLabelOf(finding),
      },
    };
  });

  return {
    rows,
    selectedId: selected ? selected.id : null,
    empty: rows.length === 0,
    audition: selected ? auditionOf(selected, context, duration) : null,
  };
}

/**
 * The id one step from `currentId` in `ids` (the rows' order), wrapping at both ends. An unknown or
 * null current id starts at the first id going next, or the last going previous. Empty gives null.
 */
export function stepFindingId(ids: readonly string[], currentId: string | null | undefined, direction: StepDirection): string | null {
  if (!ids.length) return null;
  const last = ids.length - 1;
  const index = currentId == null ? -1 : ids.indexOf(currentId);
  if (index === -1) return direction === "next" ? ids[0]! : ids[last]!;
  const step = direction === "next" ? index + 1 : index - 1;
  return ids[(step + ids.length) % ids.length]!;
}

/** Drops findings whose interval is unusable, then keeps the first of any duplicate ids. */
function validFindings(findings: readonly ReviewFinding[]): ReviewFinding[] {
  const seen = new Set<string>();
  const kept: ReviewFinding[] = [];
  for (const finding of findings) {
    const interval = finding.interval;
    if (!interval) continue;
    const { startSeconds: start, endSeconds: end } = interval;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) continue;
    if (seen.has(finding.id)) continue;
    seen.add(finding.id);
    kept.push(finding);
  }
  return kept;
}

function filterFindings(findings: readonly ReviewFinding[], options: ReviewOptions): ReviewFinding[] {
  const categories = options.categories ? new Set(options.categories) : undefined;
  const severities = options.severities ? new Set<string>(options.severities) : undefined;
  return findings.filter((finding) =>
    (!categories || categories.has(finding.category)) && (!severities || severities.has(finding.severity)));
}

function severityRank(severity: string): number {
  return severity === "high" ? 3 : severity === "medium" ? 2 : severity === "low" ? 1 : 0;
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareByTime(a: ReviewFinding, b: ReviewFinding): number {
  return a.interval.startSeconds - b.interval.startSeconds || compareIds(a.id, b.id);
}

function comparatorFor(sort: FindingSort | undefined): (a: ReviewFinding, b: ReviewFinding) => number {
  if (sort === "severity") {
    return (a, b) => severityRank(b.severity) - severityRank(a.severity) || compareByTime(a, b);
  }
  if (sort === "category") {
    return (a, b) => compareIds(a.category, b.category) || compareByTime(a, b);
  }
  return compareByTime;
}

/**
 * Greedy lanes, in time order: each finding takes the lowest lane whose last finding has ended by its
 * start. Findings that overlap in time get distinct lanes; a finding disjoint from the rest reuses lane 0.
 */
function assignLanes(byTime: readonly ReviewFinding[]): Map<ReviewFinding, number> {
  const laneEnds: number[] = [];
  const lanes = new Map<ReviewFinding, number>();
  for (const finding of byTime) {
    let lane = laneEnds.findIndex((end) => end <= finding.interval.startSeconds);
    if (lane === -1) lane = laneEnds.length;
    laneEnds[lane] = finding.interval.endSeconds;
    lanes.set(finding, lane);
  }
  return lanes;
}

function auditionOf(finding: ReviewFinding, context: number, duration: number | undefined): ReviewAudition {
  const clamp = (time: number) => duration === undefined ? Math.max(0, time) : Math.min(duration, Math.max(0, time));
  return {
    startSeconds: clamp(finding.interval.startSeconds - context),
    endSeconds: clamp(finding.interval.endSeconds + context),
  };
}

/** Numeric evidence as [label, value] pairs, in the evidence's own order. */
function numericEvidence(evidence: ReviewFinding["evidence"]): [string, number][] {
  if (!evidence || typeof evidence !== "object") return [];
  return Object.entries(evidence).filter((entry): entry is [string, number] =>
    typeof entry[1] === "number" && Number.isFinite(entry[1]));
}

/** "peak 0.93, gap seconds 1.8": each numeric evidence value under its name. Falls back to the duration. */
function measurementOf(finding: ReviewFinding, duration: number): string {
  const numbers = numericEvidence(finding.evidence);
  if (!numbers.length) return `${formatNumber(duration)} s`;
  return numbers.map(([key, value]) => `${humanize(key)} ${formatNumber(value)}`).join(", ");
}

function explanationOf(finding: ReviewFinding, measurement: string): string {
  if (typeof finding.explanation === "string" && finding.explanation.trim() !== "") return finding.explanation;
  const base = `${capitalize(finding.category)}, ${finding.severity} severity, from ${formatNumber(finding.interval.startSeconds)} to ${formatNumber(finding.interval.endSeconds)} s.`;
  return numericEvidence(finding.evidence).length ? `${base} Measured ${measurement}.` : base;
}

function ariaLabelOf(finding: ReviewFinding): string {
  const { startSeconds: start, endSeconds: end } = finding.interval;
  const channel = finding.channel === undefined ? "" : `, channel ${formatNumber(finding.channel)}`;
  return `${capitalize(finding.severity)} severity ${finding.category} from ${formatNumber(start)} to ${formatNumber(end)} seconds${channel}`;
}

function sortedCuts(cuts: readonly Cut[]): Cut[] {
  const valid = cuts
    .filter((cut) => Number.isFinite(cut.start) && Number.isFinite(cut.end) && cut.end > cut.start)
    .map((cut) => ({ start: cut.start, end: cut.end }))
    .sort((a, b) => a.start - b.start);
  const merged: Cut[] = [];
  for (const cut of valid) {
    const last = merged[merged.length - 1];
    if (last && cut.start <= last.end) last.end = Math.max(last.end, cut.end);
    else merged.push(cut);
  }
  return merged;
}

function sortedInserts(inserts: readonly Insert[]): Insert[] {
  return inserts
    .filter((insert) => Number.isFinite(insert.at) && Number.isFinite(insert.duration) && insert.duration > 0)
    .map((insert) => ({ at: insert.at, duration: insert.duration }))
    .sort((a, b) => a.at - b.at);
}

function isNonNegative(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function positiveOr(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function nonNegativeOr(value: number | undefined, fallback: number): number {
  return isNonNegative(value) ? value : fallback;
}

/** Three decimals at most, without trailing zeros: 1.8, 0.93, -3.2. */
function formatNumber(value: number): string {
  return String(Number(value.toFixed(3)));
}

/** "peakDb" -> "peak db", "gap_seconds" -> "gap seconds". */
function humanize(key: string): string {
  return key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim().toLowerCase();
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
