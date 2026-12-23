// The shared shape of an audio-inspection finding (issue #18, minimal slice): one flagged interval
// of the source audio, what was measured there, and which revision of the source and edits it was
// measured against, so a later rescan can tell whether a finding still applies. Detectors (clipping
// first) produce findings; the review UI and the labeled fixtures build on this shape. Plain data
// only: a finding survives JSON serialization unchanged.

/** The defect categories the inspection epic (#17) scans for. */
export type FindingCategory =
  | "clipping"
  | "level-change"
  | "silence"
  | "noise"
  | "abrupt-edit"
  | "pace"
  | "repeated-phrase";

export type FindingSeverity = "low" | "medium" | "high";

/** A measured value backing a finding: numbers carry their unit in the key (peakDbfs, durationMs). */
export type EvidenceValue = number | string | boolean;

export interface Finding {
  /** Deterministic within a scan: category, channel and sample interval (see findingId). */
  id: string;
  category: FindingCategory;
  severity: FindingSeverity;
  /** Source-time interval, end exclusive, in seconds: the waveform's own timebase, before cuts. */
  interval: { startSeconds: number; endSeconds: number };
  /** The same interval in samples of the decoded source, end exclusive. */
  timebase: { sampleRate: number; startSample: number; endSample: number };
  /** Zero-based channel the defect is on, when it is channel-specific; absent means all channels. */
  channel?: number;
  /** Measured evidence for the flag, e.g. peak and clipped-sample count for clipping. */
  evidence: Record<string, EvidenceValue>;
  /** Revision of the source audio the finding was measured on, when the caller knows it. */
  sourceRevision?: string;
  /** Revision of the edit state (cuts, pauses) in force when measured, when known. */
  editRevision?: string;
}

/** The revision context a scan runs against; stamped onto every finding it produces. */
export interface ScanContext {
  sourceRevision?: string;
  editRevision?: string;
}

/** A stable id for a finding, so rescans and dismissals can refer to the same interval. */
export function findingId(category: FindingCategory, channel: number | undefined, startSample: number, endSample: number): string {
  return `${category}:${channel ?? "all"}:${startSample}-${endSample}`;
}

/** How long the flagged interval lasts, in seconds. */
export function findingDurationSeconds(finding: Finding): number {
  return finding.interval.endSeconds - finding.interval.startSeconds;
}
