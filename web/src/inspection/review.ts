// Pure review logic for audio inspection findings: filtering, sorting, marker geometry and
// audition ranges. No React, no DOM. Unit tested in review.test.ts.
//
// Findings are observations on the source (original) audio: a noise burst, a long pause, a click.
// They stay in source time; the edited times are derived through the cuts and inserts, so selecting
// a finding can audition the matching stretch of the edited audio. Markers on the waveform are
// laid out in lanes so overlapping findings stay distinguishable.
import type { Cut, Insert } from "../api/types";
import { toEditedTime } from "../transcript/cuts";

/** How much a finding matters: high first when sorting by severity. */
export type Severity = "low" | "medium" | "high";

/** One observation on the source audio, in source time. */
export interface Finding {
  id: string;
  category: string;
  severity: Severity;
  /** The finding's interval in source (original) seconds. */
  interval: { startSeconds: number; endSeconds: number };
  channel?: string;
  /** Numeric evidence behind the measurement, e.g. a peak level or a gap length. */
  evidence?: number | Record<string, number>;
  explanation?: string;
}

export interface ReviewOptions {
  /** Keep only these categories; all when omitted or empty. */
  categories?: readonly string[];
  /** Keep only these severities; all when omitted or empty. */
  severities?: readonly Severity[];
  /** Row order: time (the default), severity (high first, ties by start then id) or category. */
  sort?: "time" | "severity" | "category";
  /** The finding selected in the UI, if any. Unknown or filtered-out ids select nothing. */
  selectedId?: string;
  /** Removed ranges of the source audio, to map findings into edited time. */
  cuts?: readonly Cut[];
  /** Silences added to the source audio, to map findings into edited time. */
  inserts?: readonly Insert[];
  /** Pixels per second for marker geometry. */
  zoom?: number;
  /** Length of the source audio in seconds, for clamping the audition range. */
  durationSeconds?: number;
  /** Seconds of context to audition either side of a selected finding. */
  contextSeconds?: number;
}

export interface ReviewMarker {
  /** Left edge in pixels at the review's zoom. */
  leftPx: number;
  /** Width in pixels, at least 2 so a short finding stays clickable. */
  widthPx: number;
  /** Lane for overlapping markers; disjoint markers share lane 0. */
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
  measurement: string;
  explanation: string;
  selected: boolean;
  marker: ReviewMarker;
}

export interface AuditionRange {
  startSeconds: number;
  endSeconds: number;
}

export interface ReviewResult {
  rows: ReviewRow[];
  /** The selected finding's id, or null when the requested id is unknown or filtered out. */
  selectedId: string | null;
  empty: boolean;
  /** The stretch to audition: the selected interval plus context, clamped to the recording. */
  audition: AuditionRange | null;
}

const SeverityRank: Record<Severity, number> = { high: 0, medium: 1, low: 2 };

/** A number trimmed for display: whole numbers above 100, one decimal above 10, two below. */
function formatNumber(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 100) return n.toFixed(0);
  if (abs >= 10) return n.toFixed(1);
  return n.toFixed(2);
}

/** A short measurement summarizing the finding's numeric evidence, or its duration. */
function measurementOf(finding: Finding): string {
  const { evidence } = finding;
  if (typeof evidence === "number" && Number.isFinite(evidence)) return formatNumber(evidence);
  if (evidence && typeof evidence === "object") {
    const entries = Object.entries(evidence).filter(([, v]) => typeof v === "number" && Number.isFinite(v));
    if (entries.length) {
      return entries.map(([key, value]) => `${key} ${formatNumber(value as number)}`).join(", ");
    }
  }
  return `${formatNumber(finding.interval.endSeconds - finding.interval.startSeconds)}s`;
}

/** The finding's explanation, or a generated one when none was supplied. */
function explanationOf(finding: Finding): string {
  if (finding.explanation) return finding.explanation;
  const seconds = formatNumber(finding.interval.endSeconds - finding.interval.startSeconds);
  return `${finding.severity} ${finding.category} lasting ${seconds}s`;
}

/** What a screen reader announces for a marker. */
function markerAriaLabel(finding: Finding): string {
  const { startSeconds, endSeconds } = finding.interval;
  return `${finding.severity} ${finding.category} from ${startSeconds.toFixed(2)}s to ${endSeconds.toFixed(2)}s`;
}

/**
 * Lane numbers for markers sorted by time: overlapping markers get distinct lanes, disjoint ones
 * reuse lane 0. Greedy — each marker takes the lowest lane whose previous marker has ended.
 */
function assignLanes(intervals: readonly { startSeconds: number; endSeconds: number }[]): number[] {
  const order = intervals.map((_, i) => i)
    .sort((a, b) => intervals[a]!.startSeconds - intervals[b]!.startSeconds || a - b);
  const laneEnd: number[] = [];
  const lanes = new Array<number>(intervals.length);
  for (const i of order) {
    const { startSeconds, endSeconds } = intervals[i]!;
    let lane = 0;
    while (lane < laneEnd.length && laneEnd[lane]! > startSeconds) lane++;
    laneEnd[lane] = endSeconds;
    lanes[i] = lane;
  }
  return lanes;
}

/**
 * The rows, selection and audition range for a set of findings.
 *
 * Invalid intervals (non-finite times, end at or before start, negative start) and duplicate ids
 * (first one kept) are dropped. The input is never mutated. A selectedId that is unknown or
 * filtered out selects nothing rather than throwing.
 */
export function reviewFindings(findings: readonly Finding[], options: ReviewOptions = {}): ReviewResult {
  const {
    categories,
    severities,
    sort = "time",
    selectedId,
    cuts = [],
    inserts = [],
    zoom = 40,
    durationSeconds,
    contextSeconds = 2,
  } = options;

  const seen = new Set<string>();
  const valid: Finding[] = [];
  for (const finding of findings) {
    if (seen.has(finding.id)) continue;
    const { startSeconds, endSeconds } = finding.interval;
    if (!Number.isFinite(startSeconds) || !Number.isFinite(endSeconds)) continue;
    if (startSeconds < 0 || endSeconds <= startSeconds) continue;
    seen.add(finding.id);
    valid.push(finding);
  }

  const categorySet = categories?.length ? new Set(categories) : null;
  const severitySet = severities?.length ? new Set(severities) : null;
  const filtered = valid.filter((finding) =>
    (!categorySet || categorySet.has(finding.category))
    && (!severitySet || severitySet.has(finding.severity)));

  const sorted = [...filtered];
  if (sort === "severity") {
    sorted.sort((a, b) =>
      SeverityRank[a.severity] - SeverityRank[b.severity]
      || a.interval.startSeconds - b.interval.startSeconds
      || a.id.localeCompare(b.id));
  } else if (sort === "category") {
    sorted.sort((a, b) =>
      a.category.localeCompare(b.category)
      || a.interval.startSeconds - b.interval.startSeconds
      || a.id.localeCompare(b.id));
  } else {
    sorted.sort((a, b) =>
      a.interval.startSeconds - b.interval.startSeconds
      || a.id.localeCompare(b.id));
  }

  const lanes = assignLanes(sorted.map((finding) => finding.interval));
  const rows: ReviewRow[] = sorted.map((finding, i) => {
    const { startSeconds, endSeconds } = finding.interval;
    return {
      id: finding.id,
      category: finding.category,
      severity: finding.severity,
      startSeconds,
      endSeconds,
      durationSeconds: endSeconds - startSeconds,
      editedStartSeconds: toEditedTime(cuts, startSeconds, inserts),
      editedEndSeconds: toEditedTime(cuts, endSeconds, inserts),
      measurement: measurementOf(finding),
      explanation: explanationOf(finding),
      selected: finding.id === selectedId,
      marker: {
        leftPx: startSeconds * zoom,
        widthPx: Math.max(2, (endSeconds - startSeconds) * zoom),
        lane: lanes[i]!,
        ariaLabel: markerAriaLabel(finding),
      },
    };
  });

  const selectedRow = selectedId ? rows.find((row) => row.id === selectedId) : undefined;
  let audition: AuditionRange | null = null;
  if (selectedRow) {
    const start = Math.max(0, selectedRow.startSeconds - contextSeconds);
    const end = selectedRow.endSeconds + contextSeconds;
    audition = {
      startSeconds: start,
      endSeconds: durationSeconds !== undefined ? Math.min(durationSeconds, end) : end,
    };
  }

  return { rows, selectedId: selectedRow ? selectedRow.id : null, empty: rows.length === 0, audition };
}

/**
 * The id after `currentId` when stepping through `ids` with keyboard next/previous. Wraps around
 * both ends; an unknown or missing current id starts at the first (next) or last (previous) id.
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
