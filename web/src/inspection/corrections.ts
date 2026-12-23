// Review of inspection findings and their corrections: undoable previews, dismiss/restore, rescan.
//
// A finding is a defect the inspection detected in a stretch of the audio (a long gap, a repeated
// phrase, ...). Some findings have a correction that editing can make: a gap can be trimmed, a
// repeated passage cut. Others (a cough, noise, a mispronunciation) need fresh audio and are
// refused with guidance to re-record. Nothing is ever applied automatically: previewCorrection
// only proposes cuts, applyPreview merges them into the edits, and every apply is undoable, which
// restores the exact prior edits. Dismissed findings stay dismissed across a rescan; a rescan on
// a new revision invalidates any open preview, since the findings were detected on other audio.
import type { Cut, Edits, Insert } from "../api/types";

/** Slack for times that went through rounding (the API and transcript keep milliseconds). */
const EPSILON = 0.0005;

/** What a trimmed gap is left with, split evenly before and after the cut. */
const GAP_TARGET_SECONDS = 0.3;

const TRIM_GAP_CATEGORIES = new Set(["silence", "gap", "long-gap"]);
const CUT_PASSAGE_CATEGORIES = new Set(["repeated-phrase", "repetition"]);

/** One defect the inspection found, in a stretch of the original audio (seconds). */
export interface Finding {
  id: string;
  category: string;
  interval: { startSeconds: number; endSeconds: number };
  severity?: string;
  evidence?: string;
}

export type FindingStatus = "open" | "dismissed" | "applied";

/** A finding with its review state. */
export interface ReviewFinding extends Finding {
  status: FindingStatus;
}

/** A proposed correction, not yet applied to the edits. */
export interface CorrectionPreview {
  findingId: string;
  kind: "trim-gap" | "cut-passage";
  /** The cuts the correction would add, as ranges of the original audio (seconds). */
  proposedCuts: Cut[];
  /** How many seconds the proposed cuts remove. */
  resultingCutSeconds: number;
}

/** The review state at a point in time. Snapshots are copies: mutate them freely. */
export interface ReviewSnapshot {
  revision: number;
  findings: ReviewFinding[];
  edits: Edits;
  /** The preview applyPreview would apply, if any. */
  preview: CorrectionPreview | null;
  canUndo: boolean;
}

/** Why a correction was refused, with what to do instead. */
export interface Refusal {
  ok: false;
  reason: string;
  guidance: string;
}

export type PreviewResult = { ok: true; preview: CorrectionPreview } | Refusal;
export type ApplyResult = { ok: true; snapshot: ReviewSnapshot } | Refusal;

interface UndoEntry {
  findingId: string;
  edits: Edits;
}

const ref = (reason: string, guidance: string): Refusal => ({ ok: false, reason, guidance });

const copyCut = (cut: Cut): Cut => ({ start: cut.start, end: cut.end });
const copyInsert = (insert: Insert): Insert => ({ at: insert.at, duration: insert.duration });
const copyEdits = (edits: Edits): Edits => ({
  cuts: edits.cuts.map(copyCut),
  inserts: edits.inserts.map(copyInsert),
});
const copyPreview = (preview: CorrectionPreview): CorrectionPreview => ({
  ...preview,
  proposedCuts: preview.proposedCuts.map(copyCut),
});

/**
 * The edits with `proposed` merged into the cut list: sorted, and overlapping or touching cuts
 * merged into one, so unrelated cuts and all inserts survive untouched.
 */
function mergeCuts(edits: Edits, proposed: readonly Cut[]): Edits {
  const all = [...edits.cuts, ...proposed]
    .map(copyCut)
    .filter((cut) => cut.end > cut.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const cuts: Cut[] = [];
  for (const cut of all) {
    const last = cuts[cuts.length - 1];
    if (last && cut.start <= last.end + EPSILON) last.end = Math.max(last.end, cut.end);
    else cuts.push(cut);
  }
  return { cuts, inserts: edits.inserts.map(copyInsert) };
}

/**
 * The review of one scan's findings against the current edits. Pure logic, no React, no DOM;
 * unit tested in corrections.test.ts. The caller owns saving the edits: applyPreview and
 * undoCorrection change the edits in the snapshot, and persisting them is up to the caller.
 */
export class CorrectionReview {
  private revision: number;
  private findings: ReviewFinding[];
  private edits: Edits;
  private preview: CorrectionPreview | null = null;
  private undoStack: UndoEntry[] = [];

  constructor(findings: readonly Finding[], edits: Edits, revision: number) {
    this.findings = findings.map((finding) => ({
      ...finding,
      interval: { ...finding.interval },
      status: "open",
    }));
    this.edits = copyEdits(edits);
    this.revision = revision;
  }

  snapshot(): ReviewSnapshot {
    return {
      revision: this.revision,
      findings: this.findings.map((finding) => ({ ...finding, interval: { ...finding.interval } })),
      edits: copyEdits(this.edits),
      preview: this.preview ? copyPreview(this.preview) : null,
      canUndo: this.undoStack.length > 0,
    };
  }

  /**
   * Proposes a correction for a finding without touching the edits. Only gaps (trimmed to
   * GAP_TARGET_SECONDS, cut from the middle) and repeated passages (cut exactly) can be corrected
   * by editing; anything else needs fresh audio. A refusal changes nothing.
   */
  previewCorrection(id: string): PreviewResult {
    const finding = this.findings.find((f) => f.id === id);
    if (!finding) {
      return ref("unknown-finding", "No finding with this id; rescan to refresh the list.");
    }
    if (finding.status === "dismissed") {
      return ref("finding-dismissed", "Restore the finding before previewing a correction for it.");
    }
    if (finding.status === "applied") {
      return ref("already-applied", "This correction is already applied; undo it to preview again.");
    }
    const category = finding.category.trim().toLowerCase();
    const { startSeconds: start, endSeconds: end } = finding.interval;
    if (TRIM_GAP_CATEGORIES.has(category)) {
      const length = end - start;
      if (length - GAP_TARGET_SECONDS <= EPSILON) {
        return ref("nothing-to-trim", "The gap is already short enough; there is nothing to trim.");
      }
      // Centered cut, so what is left of the silence is split evenly before and after it.
      const cutLength = length - GAP_TARGET_SECONDS;
      const proposedCuts = [{
        start: start + GAP_TARGET_SECONDS / 2,
        end: end - GAP_TARGET_SECONDS / 2,
      }];
      this.preview = { findingId: id, kind: "trim-gap", proposedCuts, resultingCutSeconds: cutLength };
      return { ok: true, preview: copyPreview(this.preview) };
    }
    if (CUT_PASSAGE_CATEGORIES.has(category)) {
      if (end - start <= EPSILON) {
        return ref("nothing-to-cut", "The passage is empty; there is nothing to cut.");
      }
      const proposedCuts = [{ start, end }];
      this.preview = { findingId: id, kind: "cut-passage", proposedCuts, resultingCutSeconds: end - start };
      return { ok: true, preview: copyPreview(this.preview) };
    }
    return ref(
      "needs-fresh-audio",
      `A ${finding.category} cannot be fixed by editing: re-record the passage and rescan.`,
    );
  }

  /**
   * Applies the open preview: its cuts are merged into the edits (unrelated cuts and inserts
   * survive), the finding is marked applied, and the change can be undone. Refuses when there is
   * no preview; nothing is ever applied without one.
   */
  applyPreview(): ApplyResult {
    const preview = this.preview;
    if (!preview) {
      return ref("no-preview", "Preview a correction first; nothing is applied automatically.");
    }
    this.undoStack.push({ findingId: preview.findingId, edits: copyEdits(this.edits) });
    this.edits = mergeCuts(this.edits, preview.proposedCuts);
    const finding = this.findings.find((f) => f.id === preview.findingId);
    if (finding) finding.status = "applied";
    this.preview = null;
    return { ok: true, snapshot: this.snapshot() };
  }

  /**
   * Undoes the most recent applyPreview: the exact prior edits come back and the finding reopens.
   * Refuses when there is nothing to undo.
   */
  undoCorrection(): ApplyResult {
    const entry = this.undoStack.pop();
    if (!entry) {
      return ref("nothing-to-undo", "No applied correction to undo.");
    }
    this.edits = copyEdits(entry.edits);
    const finding = this.findings.find((f) => f.id === entry.findingId);
    if (finding && finding.status === "applied") finding.status = "open";
    return { ok: true, snapshot: this.snapshot() };
  }

  /** Dismisses an open finding and clears its preview. Applied findings are undone, not dismissed. */
  dismissFinding(id: string): ReviewSnapshot {
    const finding = this.findings.find((f) => f.id === id);
    if (finding && finding.status === "open") {
      finding.status = "dismissed";
      if (this.preview?.findingId === id) this.preview = null;
    }
    return this.snapshot();
  }

  /** Brings a dismissed finding back to open. */
  restoreFinding(id: string): ReviewSnapshot {
    const finding = this.findings.find((f) => f.id === id);
    if (finding && finding.status === "dismissed") finding.status = "open";
    return this.snapshot();
  }

  /**
   * The findings of a new scan. Findings still present keep their status (dismissals and applies
   * persist), new findings open, vanished findings are gone, and the edits are untouched. A new
   * revision invalidates any open preview; the same revision keeps a preview whose finding is
   * still present and open.
   */
  rescan(findings: readonly Finding[], revision: number): ReviewSnapshot {
    const previous = new Map(this.findings.map((f) => [f.id, f.status]));
    this.findings = findings.map((finding) => ({
      ...finding,
      interval: { ...finding.interval },
      status: previous.get(finding.id) ?? "open",
    }));
    if (revision !== this.revision) {
      this.preview = null;
    } else if (this.preview) {
      const surviving = this.findings.some((f) => f.id === this.preview!.findingId && f.status === "open");
      if (!surviving) this.preview = null;
    }
    this.revision = revision;
    return this.snapshot();
  }
}
