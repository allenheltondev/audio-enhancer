// Corrections for audio-inspection findings: preview, apply, undo, dismiss and rescan. Pure: no React, no DOM.
//
// Nothing is edited by itself. A preview only proposes cuts; applyPreview is the one way they reach the
// edits, and undoCorrection takes them back. Times are source (original) seconds, as in the cut list.
import type { Cut, Edits } from "../api/types";
import { MIN_CUT, PAUSE_SHORT, mergeCuts, toEditedTime, toOriginalTime } from "../transcript/cuts";

export interface Finding {
  id: string;
  category: string;
  interval: { startSeconds: number; endSeconds: number };
  severity?: string;
  evidence?: Record<string, unknown>;
}

export type FindingStatus = "open" | "dismissed" | "applied";
export type CorrectionKind = "trim-gap" | "cut-passage";

export interface Preview {
  findingId: string;
  kind: CorrectionKind;
  proposedCuts: Cut[];
  /** The total length of all cuts, existing and proposed, if this preview is applied. */
  resultingCutSeconds: number;
}

export type RefusalReason =
  | "needs-fresh-audio" | "unknown-finding" | "dismissed" | "applied" | "nothing-to-trim" | "invalid-interval"
  | "no-preview" | "nothing-to-undo";

export interface Refusal { ok: false; reason: RefusalReason; guidance: string }
export type PreviewResult = { ok: true; preview: Preview } | Refusal;
export type ActionResult = { ok: true } | Refusal;

export interface Snapshot {
  revision: string | number;
  findings: (Finding & { status: FindingStatus })[];
  edits: Edits;
  preview: Preview | null;
  canUndo: boolean;
}

const KINDS = new Map<string, CorrectionKind>([
  ["silence", "trim-gap"], ["gap", "trim-gap"], ["long-gap", "trim-gap"],
  ["repeated-phrase", "cut-passage"], ["repetition", "cut-passage"],
]);

/** What to do about a defect that no cut can repair. */
const RERECORD: Record<string, string> = {
  clipping: "The audio is clipped, so the lost peaks cannot be cut back in. Re-record this passage with the input level turned down.",
  noise: "Cutting cannot remove noise from under speech. Re-record this passage somewhere quieter.",
  "level-change": "Cutting cannot even out the level. Re-record this passage at the same distance from the microphone.",
  "abrupt-edit": "Cutting more will not smooth this join. Undo the edit that made it, or re-record the sentence around it.",
  discontinuity: "Cutting more will not smooth this join. Undo the edit that made it, or re-record the sentence around it.",
  pace: "Cutting cannot change how fast something is said. Re-record this passage at your usual pace.",
};
const RERECORD_OTHER = "This cannot be fixed by cutting. Re-record this passage.";

const ms = (x: number) => Math.round(x * 1000) / 1000;
const refuse = (reason: RefusalReason, guidance: string): Refusal => ({ ok: false, reason, guidance });

/** One of each id, the first kept, copied so the caller's objects are never shared. */
function copyFindings(findings: readonly Finding[]): Map<string, Finding> {
  const byId = new Map<string, Finding>();
  for (const finding of findings) if (!byId.has(finding.id)) byId.set(finding.id, structuredClone(finding));
  return byId;
}

export class CorrectionReview {
  private findings: Map<string, Finding>;
  private edits: Edits;
  private revision: string | number;
  private preview: Preview | null = null;
  private readonly dismissed = new Set<string>();
  /** Applied corrections, newest last, each with the edits from just before it. */
  private readonly history: { findingId: string; before: Edits }[] = [];

  constructor(findings: readonly Finding[], edits: Edits, revision: string | number) {
    this.findings = copyFindings(findings);
    this.edits = structuredClone(edits);
    this.revision = revision;
  }

  snapshot(): Snapshot {
    return structuredClone({
      revision: this.revision,
      findings: [...this.findings.values()].map((finding) => ({ ...finding, status: this.status(finding.id) })),
      edits: this.edits,
      preview: this.preview,
      canUndo: this.history.length > 0,
    });
  }

  /** Proposes the cuts that would correct a finding. The edits do not change; a refusal changes nothing. */
  previewCorrection(id: string): PreviewResult {
    const finding = this.findings.get(id);
    if (!finding) return refuse("unknown-finding", "This finding is no longer in the list. Scan again.");
    const status = this.status(id);
    if (status === "dismissed") return refuse("dismissed", "Restore this finding to preview a correction.");
    if (status === "applied") return refuse("applied", "This correction is already applied. Undo it to preview it again.");
    const kind = KINDS.get(finding.category);
    if (!kind) return refuse("needs-fresh-audio", RERECORD[finding.category] ?? RERECORD_OTHER);

    const { startSeconds: start, endSeconds: end } = finding.interval;
    if (!(Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end > start)) {
      return refuse("invalid-interval", "This finding has no usable time range. Scan again.");
    }
    // What is still heard of the interval: parts of it may be cut already.
    const cuts = mergeCuts(this.edits.cuts);
    const from = toEditedTime(cuts, start);
    const to = toEditedTime(cuts, end);
    const excess = to - from - (kind === "trim-gap" ? PAUSE_SHORT : 0);
    if (excess < MIN_CUT - 1e-9) {
      return refuse("nothing-to-trim", kind === "trim-gap"
        ? `This gap is already ${PAUSE_SHORT} s or shorter.`
        : "This passage is already cut.");
    }
    // A trimmed gap keeps half of what is left on each side, so the sounds around it survive.
    const proposed = kind === "trim-gap"
      ? { start: ms(toOriginalTime(cuts, from + PAUSE_SHORT / 2)), end: ms(toOriginalTime(cuts, to - PAUSE_SHORT / 2)) }
      : { start, end };
    const resulting = mergeCuts([...cuts, proposed]).reduce((total, cut) => total + cut.end - cut.start, 0);
    this.preview = { findingId: id, kind, proposedCuts: [proposed], resultingCutSeconds: ms(resulting) };
    return { ok: true, preview: structuredClone(this.preview) };
  }

  /** Merges the previewed cuts into the edits, as one step that undoCorrection takes back. */
  applyPreview(): ActionResult {
    if (!this.preview) return refuse("no-preview", "Preview a correction before applying it.");
    this.history.push({ findingId: this.preview.findingId, before: this.edits });
    this.edits = { ...this.edits, cuts: mergeCuts([...this.edits.cuts, ...this.preview.proposedCuts]) };
    this.preview = null;
    return { ok: true };
  }

  /** Puts the edits back to what they were before the latest applied correction, and reopens its finding. */
  undoCorrection(): ActionResult {
    const last = this.history.pop();
    if (!last) return refuse("nothing-to-undo", "No correction has been applied.");
    this.edits = last.before;
    this.preview = null; // it was worked out against the edits just undone
    return { ok: true };
  }

  /** Sets an open finding aside. An applied one stays applied: undo it first. */
  dismissFinding(id: string): Snapshot {
    if (this.findings.has(id) && this.status(id) === "open") {
      this.dismissed.add(id);
      if (this.preview?.findingId === id) this.preview = null;
    }
    return this.snapshot();
  }

  restoreFinding(id: string): Snapshot {
    this.dismissed.delete(id);
    return this.snapshot();
  }

  /**
   * Replaces the findings with a new scan's. Dismissals last as long as their finding is still found;
   * the edits and undo history stay. An open preview survives only a scan of the same revision that
   * still finds the same thing.
   */
  rescan(findings: readonly Finding[], revision: string | number): Snapshot {
    const next = copyFindings(findings);
    for (const id of this.dismissed) if (!next.has(id)) this.dismissed.delete(id);
    if (this.preview) {
      const before = this.findings.get(this.preview.findingId);
      const after = next.get(this.preview.findingId);
      const survives = revision === this.revision && before && after && before.category === after.category
        && before.interval.startSeconds === after.interval.startSeconds && before.interval.endSeconds === after.interval.endSeconds;
      if (!survives) this.preview = null;
    }
    this.findings = next;
    this.revision = revision;
    return this.snapshot();
  }

  private status(id: string): FindingStatus {
    if (this.history.some((step) => step.findingId === id)) return "applied";
    return this.dismissed.has(id) ? "dismissed" : "open";
  }
}
