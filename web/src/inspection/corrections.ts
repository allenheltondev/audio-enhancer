// Review of inspection findings and the corrections they suggest: an undoable preview for the
// defects an edit can fix, guidance for the ones that need fresh audio, and dismiss, restore and
// rescan. Pure logic: no React, no DOM. Unit tested in corrections.test.ts.
//
// Nothing here edits audio by itself. previewCorrection only proposes cuts; applyPreview is the
// single place the edits change, and undoCorrection puts the exact prior edits back. A finding
// whose defect no cut can fix refuses with guidance to re-record the passage.
//
// Supported corrections:
// - silence / gap / long-gap: "trim-gap", a cut in the middle of the gap that leaves 0.3 s of it
//   (the same centered cut shortening a pause makes, see transcript/cuts.ts). A gap already at or
//   under 0.3 s refuses ("nothing-to-trim").
// - repeated-phrase / repetition: "cut-passage", a cut of exactly the finding's interval.
// Anything else refuses ("needs-fresh-audio") with guidance to re-record.
//
// Statuses: open (default), dismissed (hidden by the user; restore brings it back), applied (its
// preview was merged into the edits; undo reopens it). Dismiss and restore move a finding between
// open and dismissed only; an applied finding is reopened by undoCorrection.
//
// Rescan (the findings of a fresh detector run): dismissals and applied statuses persist for
// findings still present (same id), new findings open, vanished findings are dropped, and the
// edits are untouched. A revision change invalidates the open preview; a same-revision rescan
// keeps it while its finding survives and stays open.
import type { Cut, Edits } from "../api/types";
import { mergeCuts } from "../transcript/cuts";

/** One defect the inspection found, by time in the original audio (seconds). */
export interface Finding {
  id: string;
  category: string;
  interval: { startSeconds: number; endSeconds: number };
  severity?: string;
  evidence?: string;
}

export type FindingStatus = "open" | "dismissed" | "applied";

/** A finding with its review status. */
export interface ReviewedFinding extends Finding {
  status: FindingStatus;
}

/** What previewCorrection proposes. Applying it merges proposedCuts into the edits. */
export interface CorrectionPreview {
  findingId: string;
  kind: "trim-gap" | "cut-passage";
  proposedCuts: Cut[];
  /** How much audio the proposed cuts remove, in seconds. */
  resultingCutSeconds: number;
}

export type PreviewResult =
  | { ok: true; preview: CorrectionPreview }
  | { ok: false; reason: string; guidance: string };

/** The review's state, as copies: mutating a snapshot changes nothing here. */
export interface ReviewSnapshot {
  revision: number;
  findings: ReviewedFinding[];
  edits: Edits;
  preview: CorrectionPreview | null;
  canUndo: boolean;
}

/** How much of a gap a trim leaves, in seconds (what Delete leaves of a pause). */
export const TRIM_GAP_KEEP = 0.3;

const GAP_CATEGORIES = new Set(["silence", "gap", "long-gap"]);
const REPEAT_CATEGORIES = new Set(["repeated-phrase", "repetition"]);

const copyEdits = (edits: Edits): Edits => ({
  cuts: (edits.cuts ?? []).map((cut) => ({ ...cut })),
  inserts: (edits.inserts ?? []).map((insert) => ({ ...insert })),
});

const copyFinding = (finding: Finding): Finding => ({ ...finding, interval: { ...finding.interval } });

const copyPreview = (preview: CorrectionPreview): CorrectionPreview => ({
  ...preview,
  proposedCuts: preview.proposedCuts.map((cut) => ({ ...cut })),
});

const refuse = (reason: string, guidance: string): { ok: false; reason: string; guidance: string } => ({
  ok: false,
  reason,
  guidance,
});

/**
 * The centered cut that leaves TRIM_GAP_KEEP seconds of the gap [start, end), split evenly before
 * and after it, or undefined when the gap is already too short to be worth trimming.
 */
function trimGapCut(start: number, end: number): Cut | undefined {
  if (!(end - start > TRIM_GAP_KEEP + 1e-9)) return undefined;
  return { start: start + TRIM_GAP_KEEP / 2, end: end - TRIM_GAP_KEEP / 2 };
}

interface UndoEntry {
  findingId: string;
  /** The edits as they were before the correction was applied. */
  edits: Edits;
}

/**
 * The review of one recording's inspection findings against its edits. Findings start open;
 * previewing proposes a correction without touching the edits, applying merges it in, and undo
 * restores the exact prior edits.
 */
export class CorrectionReview {
  private findings: ReviewedFinding[];
  private edits: Edits;
  private revision: number;
  private preview: CorrectionPreview | null = null;
  private undoStack: UndoEntry[] = [];

  constructor(findings: readonly Finding[], edits: Edits, revision: number) {
    this.findings = findings.map((finding) => ({ ...copyFinding(finding), status: "open" }));
    this.edits = copyEdits(edits);
    this.revision = revision;
  }

  /** The current state, as copies. */
  snapshot(): ReviewSnapshot {
    return {
      revision: this.revision,
      findings: this.findings.map((finding) => ({ ...copyFinding(finding), status: finding.status })),
      edits: copyEdits(this.edits),
      preview: this.preview ? copyPreview(this.preview) : null,
      canUndo: this.undoStack.length > 0,
    };
  }

  /**
   * Proposes a correction for a finding without touching the edits. The proposal becomes the open
   * preview that applyPreview applies. Refusals never throw and leave any existing preview in
   * place; a defect no edit can fix refuses with guidance to re-record.
   */
  previewCorrection(id: string): PreviewResult {
    const finding = this.findings.find((f) => f.id === id);
    if (!finding) return refuse("unknown-finding", "No finding with this id; rescan to refresh the list.");
    if (finding.status === "dismissed") {
      return refuse("dismissed", "This finding is dismissed; restore it before previewing a correction.");
    }
    if (finding.status === "applied") {
      return refuse("applied", "This correction is already applied; undo it to preview again.");
    }
    const { startSeconds: start, endSeconds: end } = finding.interval;
    if (GAP_CATEGORIES.has(finding.category)) {
      const cut = trimGapCut(start, end);
      if (!cut) {
        return refuse("nothing-to-trim", "The gap is already short enough; there is nothing to trim.");
      }
      return this.offer(finding.id, "trim-gap", [cut]);
    }
    if (REPEAT_CATEGORIES.has(finding.category)) {
      if (!(end > start)) {
        return refuse("nothing-to-cut", "The finding's interval is empty, so there is no passage to cut.");
      }
      return this.offer(finding.id, "cut-passage", [{ start, end }]);
    }
    return refuse(
      "needs-fresh-audio",
      "No edit can remove this defect; re-record the passage (or the whole take) and rescan.",
    );
  }

  /**
   * Applies the open preview: its cuts merge into the edits (overlaps merge; unrelated cuts and
   * all inserts are preserved), the finding is marked applied, and the change is undoable.
   * Refuses ("no-preview") when there is no open preview.
   */
  applyPreview(): { ok: true } | { ok: false; reason: string; guidance: string } {
    const preview = this.preview;
    if (!preview) {
      return refuse("no-preview", "Preview a correction first; nothing is applied by itself.");
    }
    this.undoStack.push({ findingId: preview.findingId, edits: copyEdits(this.edits) });
    this.edits = {
      cuts: mergeCuts([...this.edits.cuts, ...preview.proposedCuts]),
      inserts: this.edits.inserts,
    };
    const finding = this.findings.find((f) => f.id === preview.findingId);
    if (finding) finding.status = "applied";
    this.preview = null;
    return { ok: true };
  }

  /** Puts the exact edits back from before the last applied correction and reopens its finding. */
  undoCorrection(): { ok: true } | { ok: false; reason: string; guidance: string } {
    const entry = this.undoStack.pop();
    if (!entry) return refuse("nothing-to-undo", "No applied correction to undo.");
    this.edits = copyEdits(entry.edits);
    const finding = this.findings.find((f) => f.id === entry.findingId);
    if (finding && finding.status === "applied") finding.status = "open";
    return { ok: true };
  }

  /**
   * Hides an open finding and clears its preview. Unknown ids and findings that are not open
   * (dismissed already, or applied) are left alone; undo reopens an applied finding.
   */
  dismissFinding(id: string): void {
    const finding = this.findings.find((f) => f.id === id);
    if (!finding || finding.status !== "open") return;
    finding.status = "dismissed";
    if (this.preview?.findingId === id) this.preview = null;
  }

  /** Brings a dismissed finding back to open. Anything else is left alone. */
  restoreFinding(id: string): void {
    const finding = this.findings.find((f) => f.id === id);
    if (!finding || finding.status !== "dismissed") return;
    finding.status = "open";
  }

  /**
   * Takes the findings of a fresh detector run and returns the new snapshot. Dismissals and
   * applied statuses persist for findings still present (same id), new findings open, vanished
   * findings are dropped, and the edits are untouched. A new revision invalidates the open
   * preview; the same revision keeps it while its finding survives and stays open.
   */
  rescan(findings: readonly Finding[], revision: number): ReviewSnapshot {
    const previous = new Map(this.findings.map((f) => [f.id, f]));
    this.findings = findings.map((finding) => {
      const before = previous.get(finding.id);
      const status: FindingStatus =
        before && (before.status === "dismissed" || before.status === "applied") ? before.status : "open";
      return { ...copyFinding(finding), status };
    });
    const preview = this.preview;
    if (revision !== this.revision) {
      this.preview = null;
    } else if (preview) {
      const surviving = this.findings.find((f) => f.id === preview.findingId);
      if (!surviving || surviving.status !== "open") this.preview = null;
    }
    this.revision = revision;
    return this.snapshot();
  }

  /** Stores the proposal as the open preview and returns it, as a copy. */
  private offer(findingId: string, kind: CorrectionPreview["kind"], proposedCuts: Cut[]): PreviewResult {
    const preview: CorrectionPreview = {
      findingId,
      kind,
      proposedCuts,
      resultingCutSeconds: proposedCuts.reduce((sum, cut) => sum + (cut.end - cut.start), 0),
    };
    this.preview = preview;
    return { ok: true, preview: copyPreview(preview) };
  }
}
