export interface Interval { startSeconds: number; endSeconds: number }
export interface Finding {
  id: string;
  category: string;
  interval: Interval;
  severity?: string;
  evidence?: unknown;
}
export type FindingStatus = "open" | "dismissed" | "applied";
export type ReviewFinding = Finding & { status: FindingStatus };
export interface Cut { start: number; end: number }
export interface Insert { at: number; duration: number }
export interface Edits { cuts: Cut[]; inserts: Insert[] }
export type PreviewKind = "trim-gap" | "cut-passage";
export interface Preview {
  findingId: string;
  kind: PreviewKind;
  proposedCuts: Cut[];
  resultingCutSeconds: number;
}
export type Refusal = { ok: false; reason: string; guidance: string };
export type PreviewResult = { ok: true; preview: Preview } | Refusal;
export type ApplyResult = { ok: true; snapshot: Snapshot } | Refusal;
export interface Snapshot {
  revision: unknown;
  findings: ReviewFinding[];
  edits: Edits;
  preview: Preview | null;
  canUndo: boolean;
}

/** Total seconds of gap left after trimming. */
export const GAP_REMAINDER_SECONDS = 0.3;

const GAP_CATEGORIES = new Set(["silence", "gap", "long-gap"]);
const REPEAT_CATEGORIES = new Set(["repeated-phrase", "repetition"]);

const clone = <T>(v: T): T => structuredClone(v);
const cloneEdits = (e: Edits): Edits => ({
  cuts: e.cuts.map((c) => ({ ...c })),
  inserts: e.inserts.map((i) => ({ ...i })),
});
const cloneFinding = (f: Finding): Finding => clone(f);
const refuse = (reason: string, guidance: string): Refusal => ({ ok: false, reason, guidance });

interface UndoEntry { edits: Edits; findingId: string }

export class CorrectionReview {
  private findings: ReviewFinding[];
  private edits: Edits;
  private revision: unknown;
  private preview: Preview | null = null;
  private undoStack: UndoEntry[] = [];

  constructor(findings: Finding[], edits: Edits, revision: unknown) {
    this.findings = findings.map((f) => ({ ...cloneFinding(f), status: "open" as const }));
    this.edits = cloneEdits(edits);
    this.revision = revision;
  }

  snapshot(): Snapshot {
    return {
      revision: this.revision,
      findings: clone(this.findings),
      edits: cloneEdits(this.edits),
      preview: this.preview ? clone(this.preview) : null,
      canUndo: this.undoStack.length > 0,
    };
  }

  /** Proposes a correction. Never changes the edits. */
  previewCorrection(id: string): PreviewResult {
    const finding = this.findings.find((f) => f.id === id);
    if (!finding) return refuse("unknown-finding", "This finding is no longer in the list. Rescan to refresh it.");
    if (finding.status !== "open") {
      return refuse(
        finding.status === "dismissed" ? "dismissed" : "already-applied",
        finding.status === "dismissed"
          ? "Restore this finding before previewing a correction."
          : "This correction is already applied. Undo it to preview again.",
      );
    }
    const { startSeconds: start, endSeconds: end } = finding.interval;
    let preview: Preview;
    if (GAP_CATEGORIES.has(finding.category)) {
      const length = end - start;
      if (!(length > GAP_REMAINDER_SECONDS)) {
        return refuse("nothing-to-trim", "This gap is already short, so there is nothing to trim.");
      }
      const keep = GAP_REMAINDER_SECONDS / 2;
      const cut = { start: start + keep, end: end - keep };
      preview = { findingId: id, kind: "trim-gap", proposedCuts: [cut], resultingCutSeconds: cut.end - cut.start };
    } else if (REPEAT_CATEGORIES.has(finding.category)) {
      if (!(end > start)) return refuse("nothing-to-trim", "This passage has no length to cut.");
      preview = {
        findingId: id,
        kind: "cut-passage",
        proposedCuts: [{ start, end }],
        resultingCutSeconds: end - start,
      };
    } else {
      return refuse(
        "needs-fresh-audio",
        "This defect cannot be fixed by editing. Re-record this section with fresh audio.",
      );
    }
    this.preview = preview;
    return { ok: true, preview: clone(preview) };
  }

  applyPreview(): ApplyResult {
    const preview = this.preview;
    if (!preview) return refuse("no-preview", "Preview a correction before applying it.");
    const finding = this.findings.find((f) => f.id === preview.findingId);
    if (!finding || finding.status !== "open") {
      this.preview = null;
      return refuse("no-preview", "The previewed finding is no longer open. Preview again.");
    }
    this.undoStack.push({ edits: cloneEdits(this.edits), findingId: finding.id });
    const cuts = [...this.edits.cuts, ...clone(preview.proposedCuts)].sort((a, b) => a.start - b.start || a.end - b.end);
    this.edits = { cuts, inserts: this.edits.inserts };
    finding.status = "applied";
    this.preview = null;
    return { ok: true, snapshot: this.snapshot() };
  }

  /** Reverts the latest applied correction. Returns whether anything was undone. */
  undoCorrection(): boolean {
    const entry = this.undoStack.pop();
    if (!entry) return false;
    this.edits = entry.edits;
    const finding = this.findings.find((f) => f.id === entry.findingId);
    if (finding && finding.status === "applied") finding.status = "open";
    this.preview = null;
    return true;
  }

  dismissFinding(id: string): boolean {
    const finding = this.findings.find((f) => f.id === id);
    if (!finding || finding.status !== "open") return false;
    finding.status = "dismissed";
    if (this.preview?.findingId === id) this.preview = null;
    return true;
  }

  restoreFinding(id: string): boolean {
    const finding = this.findings.find((f) => f.id === id);
    if (!finding || finding.status !== "dismissed") return false;
    finding.status = "open";
    return true;
  }

  /** Replaces findings from a new scan. Edits are left as they are. */
  rescan(findings: Finding[], revision: unknown): Snapshot {
    const prior = new Map(this.findings.map((f) => [f.id, f.status]));
    this.findings = findings.map((f) => ({
      ...cloneFinding(f),
      status: prior.get(f.id) === "dismissed" ? ("dismissed" as const) : ("open" as const),
    }));
    const revisionChanged = revision !== this.revision;
    this.revision = revision;
    if (this.preview) {
      const target = this.findings.find((f) => f.id === this.preview!.findingId);
      if (revisionChanged || !target || target.status !== "open") this.preview = null;
    }
    return this.snapshot();
  }
}
