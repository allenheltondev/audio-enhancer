// The review journey in mock mode: scan, review, correct, undo, rescan. A pure state machine: no
// React, no DOM, no audio. Unit tested in reviewJourney.test.ts.
//
// Findings start open and are dismissed or corrected one at a time. A correction is a preview first,
// and changes the edits only when it is applied. Cutting is all it can do: it shortens a long gap or
// takes out a repeated passage, and anything else has to be recorded again. Each applied correction
// is one undo step. There is no redo.
//
// What cannot be done is refused with a reason and what to do about it. A refusal never throws and
// never changes anything.
import type { Cut } from "../api/types";
import type { Interval } from "./scoring";

/** How much of a gap is kept when it is shortened (seconds), half on each side of the cut. */
export const JOURNEY_GAP_KEEP_SECONDS = 0.3;

/** Slack for rounding in a difference of two times: 10.3 - 10 comes out just over 0.3. */
const EPSILON = 1e-9;

/** Something a scan found. Any other fields it has come back in the snapshot as they are. */
export interface Finding {
  /** Identifies it from one scan to the next, so a rescan keeps its status. */
  id: string;
  category: string;
  interval: Interval;
  severity?: unknown;
}

export type FindingStatus = "open" | "dismissed" | "applied";
export type JourneyPhase = "idle" | "reviewing" | "previewing" | "corrected";
/** The version of the audio a scan was made of. Only ever compared. */
export type Revision = string | number;

/** What a correction would cut. */
export interface CorrectionPreview {
  findingId: string;
  kind: "trim-gap" | "cut-passage";
  proposedCuts: Cut[];
  resultingCutSeconds: number;
}

export interface Refusal {
  ok: false;
  reason: "already-scanned" | "not-scanned" | "invalid-findings" | "unknown-finding" | "not-open" | "no-selection"
    | "nothing-to-trim" | "needs-fresh-audio" | "no-preview" | "nothing-to-undo";
  /** What to tell the user: why not, and what to do instead. */
  guidance: string;
}
export type JourneyResult = { ok: true } | Refusal;
export type PreviewResult = { ok: true; preview: CorrectionPreview } | Refusal;

export interface JourneySnapshot<F extends Finding = Finding> {
  phase: JourneyPhase;
  revision: Revision | null;
  scanCount: number;
  selectedId: string | null;
  /** In the order of the latest scan. */
  findings: (F & { status: FindingStatus })[];
  /** Sorted, and never overlapping or touching. */
  edits: { cuts: Cut[] };
  preview: CorrectionPreview | null;
  canUndo: boolean;
  /** How many findings have each status. */
  summary: Record<FindingStatus, number>;
}

export class ReviewJourney<F extends Finding = Finding> {
  /** By id, in the order of the latest scan. */
  private findings = new Map<string, { finding: F; status: FindingStatus }>();
  private revision: Revision | null = null;
  private scanCount = 0;
  private selectedId: string | null = null;
  private preview: CorrectionPreview | null = null;
  /** Replaced by every change, never modified: the undo steps hold on to earlier ones. */
  private cuts: Cut[] = [];
  /** The applied corrections, oldest first, each with the cuts from before it. */
  private undoSteps: { findingId: string; cuts: Cut[] }[] = [];

  /** The first scan. */
  scan(findings: readonly F[], revision: Revision): JourneyResult {
    if (this.scanCount) return refuse("already-scanned", "This recording has been scanned already. Rescan it to look again.");
    return this.load(findings, revision);
  }

  /**
   * Every later scan. Findings that are still there stay dismissed or applied, and the edits and the
   * undo steps stay as they are.
   */
  rescan(findings: readonly F[], revision: Revision): JourneyResult {
    if (!this.scanCount) return refuse("not-scanned", "Scan this recording first.");
    return this.load(findings, revision);
  }

  private load(findings: readonly F[], revision: Revision): JourneyResult {
    if (!areValid(findings)) {
      return refuse("invalid-findings", "The scan's findings cannot be used: each needs its own id and a time range that ends after it starts. Scan again.");
    }
    const before = this.findings;
    this.findings = new Map(structuredClone(findings).map((finding) =>
      [finding.id, { finding, status: before.get(finding.id)?.status ?? "open" }]));
    // A preview is only good for the audio it was made on.
    if (this.preview && (revision !== this.revision || !this.isOpen(this.preview.findingId))) this.preview = null;
    if (this.selectedId !== null && !this.isOpen(this.selectedId)) this.selectedId = null;
    this.revision = revision;
    this.scanCount++;
    return { ok: true };
  }

  /** Selects an open finding. */
  select(id: string): JourneyResult {
    if (!this.isOpen(id)) return this.refuseNotOpen(id);
    this.selectedId = id;
    return { ok: true };
  }

  /** Works out the correction of an open finding, by default the selected one, and selects it. The edits stay as they are. */
  previewCorrection(id: string | null = this.selectedId): PreviewResult {
    if (id === null) return refuse("no-selection", "Select a finding to preview its correction.");
    if (!this.isOpen(id)) return this.refuseNotOpen(id);
    const result = correctionOf(this.findings.get(id)!.finding);
    if (!result.ok) return result;
    this.preview = result.preview;
    this.selectedId = id;
    return structuredClone(result);
  }

  /** Adds the previewed cuts to the edits, as one undo step. */
  applyPreview(): JourneyResult {
    if (!this.preview) return refuse("no-preview", "Preview a correction before applying it.");
    const { findingId, proposedCuts } = this.preview;
    this.undoSteps.push({ findingId, cuts: this.cuts });
    this.cuts = joinCuts([...this.cuts, ...proposedCuts]);
    this.findings.get(findingId)!.status = "applied";
    this.preview = null;
    return { ok: true };
  }

  /** Takes back the latest correction that still stands, and reopens its finding if the latest scan has it. */
  undo(): JourneyResult {
    const step = this.undoSteps.pop();
    if (!step) return refuse("nothing-to-undo", "There is no correction to undo.");
    this.cuts = step.cuts;
    const entry = this.findings.get(step.findingId);
    if (entry?.status === "applied") entry.status = "open";
    this.preview = null;
    return { ok: true };
  }

  /** Sets an open finding aside. Not an undo step: restoreFinding brings it back. */
  dismiss(id: string): JourneyResult {
    const entry = this.findings.get(id);
    if (!entry || entry.status === "applied") return this.refuseNotOpen(id);
    entry.status = "dismissed";
    if (this.preview?.findingId === id) this.preview = null;
    if (this.selectedId === id) this.selectedId = null;
    return { ok: true };
  }

  /** Reopens a dismissed finding. */
  restoreFinding(id: string): JourneyResult {
    const entry = this.findings.get(id);
    if (!entry) return this.refuseNotOpen(id);
    if (entry.status === "dismissed") entry.status = "open";
    return { ok: true };
  }

  /** Everything there is to show, as a copy: changing it does not change the journey. */
  snapshot(): JourneySnapshot<F> {
    const summary = { open: 0, dismissed: 0, applied: 0 };
    for (const { status } of this.findings.values()) summary[status]++;
    return structuredClone({
      phase: !this.scanCount ? "idle" : this.preview ? "previewing" : summary.applied ? "corrected" : "reviewing",
      revision: this.revision,
      scanCount: this.scanCount,
      selectedId: this.selectedId,
      findings: [...this.findings.values()].map(({ finding, status }) => ({ ...finding, status })),
      edits: { cuts: this.cuts },
      preview: this.preview,
      canUndo: this.undoSteps.length > 0,
      summary,
    });
  }

  private isOpen(id: string): boolean {
    return this.findings.get(id)?.status === "open";
  }

  private refuseNotOpen(id: string): Refusal {
    const entry = this.findings.get(id);
    if (!entry) return refuse("unknown-finding", "The latest scan has no such finding. Pick one from its list.");
    return refuse("not-open", entry.status === "applied" ? "This finding has been corrected. Undo the correction first."
      : "This finding has been dismissed. Restore it first.");
  }
}

const refuse = (reason: Refusal["reason"], guidance: string): Refusal => ({ ok: false, reason, guidance });

/** Whether each finding has its own id and a time range that starts at 0 or later and ends after it starts. */
function areValid(findings: readonly Finding[]): boolean {
  if (!Array.isArray(findings)) return false;
  const ids = new Set<string>();
  for (const finding of findings) {
    const id = finding?.id;
    const start = finding?.interval?.startSeconds;
    const end = finding?.interval?.endSeconds;
    if (typeof id !== "string" || !id || ids.has(id)) return false;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) return false;
    ids.add(id);
  }
  return true;
}

/** The cut that corrects a finding, by its category. */
function correctionOf({ id, category, interval: { startSeconds, endSeconds } }: Finding): PreviewResult {
  const seconds = endSeconds - startSeconds;
  switch (category) {
    case "silence":
    case "gap":
    case "long-gap": {
      const resultingCutSeconds = seconds - JOURNEY_GAP_KEEP_SECONDS;
      if (resultingCutSeconds <= EPSILON) {
        return refuse("nothing-to-trim", `This gap is already down to ${JOURNEY_GAP_KEEP_SECONDS} s or less. Dismiss it if it sounds right.`);
      }
      const cut = { start: startSeconds + JOURNEY_GAP_KEEP_SECONDS / 2, end: endSeconds - JOURNEY_GAP_KEEP_SECONDS / 2 };
      return { ok: true, preview: { findingId: id, kind: "trim-gap", proposedCuts: [cut], resultingCutSeconds } };
    }
    case "repeated-phrase":
    case "repetition": {
      const cut = { start: startSeconds, end: endSeconds };
      return { ok: true, preview: { findingId: id, kind: "cut-passage", proposedCuts: [cut], resultingCutSeconds: seconds } };
    }
    default:
      return refuse("needs-fresh-audio", "Cutting cannot fix this. Re-record the passage, then scan again.");
  }
}

/**
 * The cuts sorted by start, with those that overlap or touch joined into one. The editor's mergeCuts
 * would also join cuts up to half a millisecond apart.
 */
function joinCuts(cuts: readonly Cut[]): Cut[] {
  const joined: Cut[] = [];
  for (const { start, end } of [...cuts].sort((a, b) => a.start - b.start)) {
    const last = joined[joined.length - 1];
    if (last && start <= last.end) last.end = Math.max(last.end, end);
    else joined.push({ start, end });
  }
  return joined;
}
