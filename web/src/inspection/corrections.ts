// Correction review for audio inspection findings: an undoable preview of the edit a finding
// suggests, plus dismiss, restore and rescan. Pure logic: no React, no DOM. Unit tested in
// corrections.test.ts.
//
// A finding is a defect a detector reported in the recording (a long gap, a repeated passage,
// noise). Some defects are fixable with an edit alone: a gap can be trimmed and a repeated
// passage cut out. The rest need fresh audio - no cut or insert removes noise or echo - so the
// review refuses those with guidance to re-record. Nothing is ever applied automatically:
// previewCorrection only proposes cuts and never touches the edits; applyPreview is what merges
// them in, as one undoable step that leaves unrelated cuts and inserts alone.
//
// Times follow the transcript editor's conventions (web/src/transcript/cuts.ts): seconds, rounded
// to milliseconds, cuts sorted and non-overlapping. A trimmed gap keeps PAUSE_SHORT in total,
// split evenly around the cut, exactly like shortening a pause in the editor.
import type { Cut, Edits } from "../api/types";
import { PAUSE_SHORT, mergeCuts, pauseCut } from "../transcript/cuts";

/** A defect the inspection found, as a detector reports it. */
export interface Finding {
  id: string;
  category: string;
  interval: { startSeconds: number; endSeconds: number };
  severity?: string;
  evidence?: unknown;
}

export type FindingStatus = "open" | "dismissed" | "applied";

/** A finding with its review status, as snapshots list them. */
export type ReviewedFinding = Finding & { status: FindingStatus };

export type CorrectionKind = "trim-gap" | "cut-passage";

/** What previewing a correction proposes. Never applied by itself. */
export interface CorrectionPreview {
  findingId: string;
  kind: CorrectionKind;
  proposedCuts: Cut[];
  /** Seconds of audio the proposed cuts remove. */
  resultingCutSeconds: number;
}

export type RefusalReason =
  | "unknown-finding"
  | "dismissed"
  | "applied"
  | "nothing-to-trim"
  | "nothing-to-cut"
  | "needs-fresh-audio"
  | "no-preview"
  | "nothing-to-undo";

/** Why a request was refused, with what to do instead. */
export interface Refusal {
  ok: false;
  reason: RefusalReason;
  guidance: string;
}

export type PreviewResult = { ok: true; preview: CorrectionPreview } | Refusal;
export type ApplyResult = { ok: true; preview: CorrectionPreview } | Refusal;
export type UndoResult = { ok: true; findingId: string } | Refusal;
export type StatusResult = { ok: true } | Refusal;

/**
 * The review's state at a moment. Everything returned is a copy: mutating a snapshot or a
 * result changes nothing inside the review.
 */
export interface ReviewSnapshot {
  revision: number;
  findings: ReviewedFinding[];
  edits: Edits;
  /** The open preview, if any. */
  preview: CorrectionPreview | null;
  /** Whether an applied correction can still be undone. */
  canUndo: boolean;
}

/** Categories a trim of the gap fixes, and the ones a cut of the whole passage fixes. */
const TRIM_GAP = new Set(["silence", "gap", "long-gap"]);
const CUT_PASSAGE = new Set(["repeated-phrase", "repetition"]);

const ms = (x: number) => Math.round(x * 1000) / 1000;

const refuse = (reason: RefusalReason, guidance: string): Refusal => ({ ok: false, reason, guidance });

const UNKNOWN_FINDING = refuse("unknown-finding", "No finding with that id. Rescan to refresh the list.");

const copyFinding = (finding: Finding): Finding => ({
  ...finding,
  interval: { ...finding.interval },
  evidence: copyValue(finding.evidence),
});

/** Best-effort deep copy of a JSON-like value; anything else (a class instance, say) is shared. */
function copyValue<T>(value: T): T {
  if (Array.isArray(value)) return value.map(copyValue) as T;
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) out[key] = copyValue(v);
    return out as T;
  }
  return value;
}

const copyEdits = (edits: Edits): Edits => ({
  cuts: edits.cuts.map((cut) => ({ ...cut })),
  inserts: (edits.inserts ?? []).map((insert) => ({ ...insert })),
});

const copyPreview = (preview: CorrectionPreview): CorrectionPreview => ({
  ...preview,
  proposedCuts: preview.proposedCuts.map((cut) => ({ ...cut })),
});

interface Entry {
  finding: Finding;
  status: FindingStatus;
}

/**
 * The review of one scan's findings against the edits so far. Findings start open; previewing
 * proposes cuts without touching the edits; applying merges them in as one undo step; dismiss
 * and restore toggle a finding; rescan takes a new detector run.
 */
export class CorrectionReview {
  private revision: number;
  private entries: Entry[];
  private edits: Edits;
  private preview: CorrectionPreview | null = null;
  /** Applied corrections, most recent last, each with the edits as they were before it. */
  private undoStack: { findingId: string; edits: Edits }[] = [];

  constructor(findings: readonly Finding[], edits: Edits, revision: number) {
    this.revision = revision;
    this.entries = findings.map((finding): Entry => ({ finding: copyFinding(finding), status: "open" }));
    this.edits = copyEdits(edits);
  }

  snapshot(): ReviewSnapshot {
    return {
      revision: this.revision,
      findings: this.entries.map(({ finding, status }) => ({ ...copyFinding(finding), status })),
      edits: copyEdits(this.edits),
      preview: this.preview ? copyPreview(this.preview) : null,
      canUndo: this.undoStack.length > 0,
    };
  }

  /**
   * Proposes the correction for a finding, without changing the edits. A gap is trimmed to
   * PAUSE_SHORT left in total; a repeated passage is cut exactly over its interval. Anything
   * else needs fresh audio. Unknown, dismissed and applied findings and gaps already short
   * enough are refused with guidance, never thrown at.
   */
  previewCorrection(id: string): PreviewResult {
    const entry = this.entries.find((e) => e.finding.id === id);
    if (!entry) return UNKNOWN_FINDING;
    if (entry.status === "dismissed") {
      return refuse("dismissed", "This finding is dismissed. Restore it to preview a correction.");
    }
    if (entry.status === "applied") {
      return refuse("applied", "This finding's correction is already applied. Undo it to preview again.");
    }
    const { startSeconds, endSeconds } = entry.finding.interval;
    const category = entry.finding.category.trim().toLowerCase();
    if (TRIM_GAP.has(category)) {
      const cut = pauseCut(startSeconds, endSeconds, PAUSE_SHORT);
      if (!cut) {
        return refuse("nothing-to-trim", `The gap is already about ${PAUSE_SHORT} s, so there is nothing to trim.`);
      }
      return this.openPreview({
        findingId: id,
        kind: "trim-gap",
        proposedCuts: [cut],
        resultingCutSeconds: ms(cut.end - cut.start),
      });
    }
    if (CUT_PASSAGE.has(category)) {
      const cut = { start: ms(startSeconds), end: ms(endSeconds) };
      if (!(cut.end > cut.start)) return refuse("nothing-to-cut", "The passage is empty, so there is nothing to cut.");
      return this.openPreview({
        findingId: id,
        kind: "cut-passage",
        proposedCuts: [cut],
        resultingCutSeconds: ms(cut.end - cut.start),
      });
    }
    return refuse(
      "needs-fresh-audio",
      `A "${entry.finding.category}" defect needs fresh audio: no cut or insert fixes it. Re-record the passage, then rescan.`,
    );
  }

  private openPreview(preview: CorrectionPreview): { ok: true; preview: CorrectionPreview } {
    this.preview = preview;
    return { ok: true, preview: copyPreview(preview) };
  }

  /**
   * Merges the open preview's cuts into the edits, keeping unrelated cuts and inserts, and marks
   * the finding applied. One undo step: undoCorrection puts the exact prior edits back.
   */
  applyPreview(): ApplyResult {
    const preview = this.preview;
    if (!preview) return refuse("no-preview", "Preview a correction first; there is nothing to apply.");
    this.undoStack.push({ findingId: preview.findingId, edits: copyEdits(this.edits) });
    this.edits = {
      cuts: mergeCuts([...this.edits.cuts, ...preview.proposedCuts]),
      inserts: this.edits.inserts.map((insert) => ({ ...insert })),
    };
    const entry = this.entries.find((e) => e.finding.id === preview.findingId);
    if (entry) entry.status = "applied";
    this.preview = null;
    return { ok: true, preview: copyPreview(preview) };
  }

  /** Undoes the most recent applyPreview: the exact prior edits come back and the finding reopens. */
  undoCorrection(): UndoResult {
    const record = this.undoStack.pop();
    if (!record) return refuse("nothing-to-undo", "No applied correction to undo.");
    this.edits = copyEdits(record.edits);
    const entry = this.entries.find((e) => e.finding.id === record.findingId);
    if (entry && entry.status === "applied") entry.status = "open";
    return { ok: true, findingId: record.findingId };
  }

  /** Dismisses a finding and clears its preview. An applied finding is refused: undo it first. */
  dismissFinding(id: string): StatusResult {
    const entry = this.entries.find((e) => e.finding.id === id);
    if (!entry) return UNKNOWN_FINDING;
    if (entry.status === "applied") {
      return refuse("applied", "This finding's correction is applied. Undo it before dismissing the finding.");
    }
    entry.status = "dismissed";
    if (this.preview?.findingId === id) this.preview = null;
    return { ok: true };
  }

  /** Brings a dismissed finding back to open. */
  restoreFinding(id: string): StatusResult {
    const entry = this.entries.find((e) => e.finding.id === id);
    if (!entry) return UNKNOWN_FINDING;
    if (entry.status === "applied") {
      return refuse("applied", "This finding's correction is applied. Undo it to reopen the finding.");
    }
    entry.status = "open";
    return { ok: true };
  }

  /**
   * Takes a new detector run. Findings still present keep their status (dismissals and applied
   * corrections persist), new findings open, vanished ones are gone, and the edits are untouched.
   * A new revision invalidates any open preview; the same revision keeps a preview whose finding
   * survives, still open.
   */
  rescan(findings: readonly Finding[], revision: number): ReviewSnapshot {
    const before = new Map(this.entries.map((e) => [e.finding.id, e]));
    this.entries = findings.map((finding): Entry => {
      const previous = before.get(finding.id);
      return { finding: copyFinding(finding), status: previous ? previous.status : "open" };
    });
    const preview = this.preview;
    const revisionChanged = revision !== this.revision;
    this.revision = revision;
    if (preview && (revisionChanged || !this.entries.some((e) => e.finding.id === preview.findingId && e.status === "open"))) {
      this.preview = null;
    }
    return this.snapshot();
  }
}
