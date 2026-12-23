export interface Interval {
  startSeconds: number;
  endSeconds: number;
}

export interface Finding {
  id: string;
  category: string;
  interval: Interval;
  severity?: string | number;
  evidence?: unknown;
}

export type FindingStatus = "open" | "dismissed" | "applied";
export type ReviewFinding = Finding & { status: FindingStatus };

export interface Cut {
  start: number;
  end: number;
}
export interface Insert {
  at: number;
  duration: number;
}
export interface Edits {
  cuts: Cut[];
  inserts: Insert[];
}

export type CorrectionKind = "trim-gap" | "cut-passage";

export interface CorrectionPreview {
  findingId: string;
  kind: CorrectionKind;
  proposedCuts: Cut[];
  resultingCutSeconds: number;
}

export type RefusalReason = "needs-fresh-audio" | "unknown-finding" | "not-open" | "nothing-to-trim" | "no-preview" | "nothing-to-undo";

export type PreviewResult =
  | { ok: true; preview: CorrectionPreview }
  | { ok: false; reason: RefusalReason; guidance: string };

export interface ReviewSnapshot {
  revision: number | string;
  findings: ReviewFinding[];
  edits: Edits;
  preview: CorrectionPreview | null;
  canUndo: boolean;
}

/** Total length a trimmed gap keeps, in seconds. */
export const KEPT_GAP_SECONDS = 0.3;

const GAP = new Set(["silence", "gap", "long-gap"]);
const REPEAT = new Set(["repeated-phrase", "repetition"]);

const clone = <T>(value: T): T => structuredClone(value);
const round = (n: number) => Math.round(n * 1e6) / 1e6;

function refuse(reason: RefusalReason, guidance: string): { ok: false; reason: RefusalReason; guidance: string } {
  return { ok: false, reason, guidance };
}

function mergeCuts(cuts: Cut[]): Cut[] {
  const sorted = cuts.map((c) => ({ ...c })).sort((a, b) => a.start - b.start || a.end - b.end);
  const out: Cut[] = [];
  for (const cut of sorted) {
    const last = out[out.length - 1];
    if (last && cut.start <= last.end) last.end = Math.max(last.end, cut.end);
    else out.push(cut);
  }
  return out;
}

interface UndoEntry {
  edits: Edits;
  findingId: string;
}

export class CorrectionReview {
  private revision: number | string;
  private findings: ReviewFinding[];
  private edits: Edits;
  private preview: CorrectionPreview | null = null;
  private undoStack: UndoEntry[] = [];

  constructor(findings: Finding[], edits: Edits, revision: number | string) {
    this.findings = findings.map((f) => ({ ...clone(f), status: "open" as FindingStatus }));
    this.edits = clone(edits);
    this.revision = revision;
  }

  snapshot(): ReviewSnapshot {
    return clone({
      revision: this.revision,
      findings: this.findings,
      edits: this.edits,
      preview: this.preview,
      canUndo: this.undoStack.length > 0,
    });
  }

  previewCorrection(id: string): PreviewResult {
    const finding = this.findings.find((f) => f.id === id);
    if (!finding) return refuse("unknown-finding", "This finding is no longer in the list. Rescan to refresh it.");
    if (finding.status !== "open") {
      return refuse("not-open", finding.status === "dismissed" ? "Restore this finding to preview a correction." : "This correction is already applied. Undo it to preview again.");
    }
    const { startSeconds, endSeconds } = finding.interval;
    if (GAP.has(finding.category)) {
      const length = endSeconds - startSeconds;
      if (!(length > KEPT_GAP_SECONDS)) return refuse("nothing-to-trim", `This gap is already ${KEPT_GAP_SECONDS}s or shorter, so there is nothing to trim.`);
      const keep = KEPT_GAP_SECONDS / 2;
      const cut = { start: round(startSeconds + keep), end: round(endSeconds - keep) };
      return this.setPreview(id, "trim-gap", [cut]);
    }
    if (REPEAT.has(finding.category)) {
      if (!(endSeconds > startSeconds)) return refuse("nothing-to-trim", "The repeated passage has no length to cut.");
      return this.setPreview(id, "cut-passage", [{ start: startSeconds, end: endSeconds }]);
    }
    return refuse("needs-fresh-audio", "This can't be fixed by editing. Re-record the section to get clean audio.");
  }

  private setPreview(findingId: string, kind: CorrectionKind, proposedCuts: Cut[]): PreviewResult {
    this.preview = { findingId, kind, proposedCuts, resultingCutSeconds: round(proposedCuts.reduce((s, c) => s + c.end - c.start, 0)) };
    return { ok: true, preview: clone(this.preview) };
  }

  applyPreview(): { ok: true; snapshot: ReviewSnapshot } | { ok: false; reason: RefusalReason; guidance: string } {
    const preview = this.preview;
    if (!preview) return refuse("no-preview", "Preview a correction before applying it.");
    const finding = this.findings.find((f) => f.id === preview.findingId);
    if (!finding || finding.status !== "open") {
      this.preview = null;
      return refuse("no-preview", "The previewed finding changed. Preview it again.");
    }
    this.undoStack.push({ edits: clone(this.edits), findingId: finding.id });
    this.edits = { cuts: mergeCuts([...this.edits.cuts, ...preview.proposedCuts]), inserts: clone(this.edits.inserts) };
    finding.status = "applied";
    this.preview = null;
    return { ok: true, snapshot: this.snapshot() };
  }

  undoCorrection(): { ok: true; snapshot: ReviewSnapshot } | { ok: false; reason: RefusalReason; guidance: string } {
    const entry = this.undoStack.pop();
    if (!entry) return refuse("nothing-to-undo", "There is no correction to undo.");
    this.edits = entry.edits;
    const finding = this.findings.find((f) => f.id === entry.findingId);
    if (finding && finding.status === "applied") finding.status = "open";
    this.preview = null;
    return { ok: true, snapshot: this.snapshot() };
  }

  dismissFinding(id: string): ReviewSnapshot {
    const finding = this.findings.find((f) => f.id === id);
    if (finding && finding.status === "open") {
      finding.status = "dismissed";
      if (this.preview?.findingId === id) this.preview = null;
    }
    return this.snapshot();
  }

  restoreFinding(id: string): ReviewSnapshot {
    const finding = this.findings.find((f) => f.id === id);
    if (finding && finding.status === "dismissed") finding.status = "open";
    return this.snapshot();
  }

  rescan(findings: Finding[], revision: number | string): ReviewSnapshot {
    const previous = new Map(this.findings.map((f) => [f.id, f.status]));
    this.findings = findings.map((f) => ({ ...clone(f), status: previous.get(f.id) ?? "open" }));
    if (revision !== this.revision) this.preview = null;
    else if (this.preview && !this.findings.some((f) => f.id === this.preview!.findingId && f.status === "open")) this.preview = null;
    this.revision = revision;
    return this.snapshot();
  }
}
