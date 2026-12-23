export type Interval = { startSeconds: number; endSeconds: number };
export type Finding = {
  id: string;
  category: string;
  interval: Interval;
  severity?: string | number;
  evidence?: unknown;
};
export type FindingStatus = "open" | "dismissed" | "applied";
export type ReviewFinding = Finding & { status: FindingStatus };
export type Cut = { start: number; end: number };
export type Insert = { at: number; duration: number };
export type Edits = { cuts: Cut[]; inserts: Insert[] };
export type CorrectionKind = "trim-gap" | "cut-passage";
export type Preview = {
  findingId: string;
  kind: CorrectionKind;
  proposedCuts: Cut[];
  resultingCutSeconds: number;
};
export type RefusalReason = "needs-fresh-audio" | "nothing-to-trim" | "unknown-finding" | "dismissed" | "applied" | "no-preview";
export type Refusal = { ok: false; reason: RefusalReason; guidance: string };
export type PreviewResult = { ok: true; preview: Preview } | Refusal;
export type ApplyResult = { ok: true; findingId: string } | Refusal;
export type Snapshot = {
  revision: number | string;
  findings: ReviewFinding[];
  edits: Edits;
  preview: Preview | null;
  canUndo: boolean;
};

export const KEPT_GAP_SECONDS = 0.3;
const GAP = new Set(["silence", "gap", "long-gap"]);
const REPEAT = new Set(["repeated-phrase", "repetition"]);

const copyEdits = (e: Edits): Edits => ({
  cuts: e.cuts.map((c) => ({ ...c })),
  inserts: e.inserts.map((i) => ({ ...i })),
});
const copyFinding = (f: ReviewFinding): ReviewFinding => ({
  ...f,
  interval: { ...f.interval },
  ...(f.evidence && typeof f.evidence === "object" ? { evidence: structuredClone(f.evidence) } : {}),
});
const copyPreview = (p: Preview): Preview => ({ ...p, proposedCuts: p.proposedCuts.map((c) => ({ ...c })) });
const round = (n: number) => Math.round(n * 1e6) / 1e6;
const refuse = (reason: RefusalReason, guidance: string): Refusal => ({ ok: false, reason, guidance });

export class CorrectionReview {
  private findings: ReviewFinding[];
  private edits: Edits;
  private revision: number | string;
  private preview: Preview | null = null;
  private undoStack: { findingId: string; edits: Edits }[] = [];

  constructor(findings: Finding[], edits: Edits, revision: number | string) {
    this.findings = findings.map((f) => copyFinding({ ...f, status: "open" }));
    this.edits = copyEdits(edits);
    this.revision = revision;
  }

  snapshot(): Snapshot {
    return {
      revision: this.revision,
      findings: this.findings.map(copyFinding),
      edits: copyEdits(this.edits),
      preview: this.preview ? copyPreview(this.preview) : null,
      canUndo: this.undoStack.length > 0,
    };
  }

  previewCorrection(id: string): PreviewResult {
    const f = this.find(id);
    if (!f) return refuse("unknown-finding", "This finding is no longer present. Rescan to refresh the list.");
    if (f.status === "dismissed") return refuse("dismissed", "Restore this finding before previewing a correction.");
    if (f.status === "applied") return refuse("applied", "This correction is already applied. Undo it to preview again.");
    const { startSeconds: s, endSeconds: e } = f.interval;
    let preview: Preview;
    if (GAP.has(f.category)) {
      const excess = e - s - KEPT_GAP_SECONDS;
      if (!(excess > 1e-9)) return refuse("nothing-to-trim", "This gap is already short; there is nothing to trim.");
      const cut = { start: round(s + (e - s - excess) / 2), end: round(e - (e - s - excess) / 2) };
      preview = { findingId: id, kind: "trim-gap", proposedCuts: [cut], resultingCutSeconds: round(cut.end - cut.start) };
    } else if (REPEAT.has(f.category)) {
      if (!(e > s)) return refuse("nothing-to-trim", "This passage has no length to cut.");
      preview = { findingId: id, kind: "cut-passage", proposedCuts: [{ start: s, end: e }], resultingCutSeconds: round(e - s) };
    } else {
      return refuse(
        "needs-fresh-audio",
        "This problem can't be fixed by editing. Re-record this section in a quiet space and replace it with fresh audio.",
      );
    }
    this.preview = preview;
    return { ok: true, preview: copyPreview(preview) };
  }

  applyPreview(): ApplyResult {
    const p = this.preview;
    if (!p) return refuse("no-preview", "Preview a correction first, then apply it.");
    const f = this.find(p.findingId);
    if (!f) {
      this.preview = null;
      return refuse("unknown-finding", "This finding is no longer present. Rescan to refresh the list.");
    }
    this.undoStack.push({ findingId: f.id, edits: copyEdits(this.edits) });
    this.edits = { cuts: [...this.edits.cuts, ...p.proposedCuts.map((c) => ({ ...c }))], inserts: this.edits.inserts };
    f.status = "applied";
    this.preview = null;
    return { ok: true, findingId: f.id };
  }

  undoCorrection(): ApplyResult {
    const last = this.undoStack.pop();
    if (!last) return refuse("no-preview", "There is no correction to undo.");
    this.edits = copyEdits(last.edits);
    const f = this.find(last.findingId);
    if (f && f.status === "applied") f.status = "open";
    this.preview = null;
    return { ok: true, findingId: last.findingId };
  }

  dismissFinding(id: string): boolean {
    const f = this.find(id);
    if (!f || f.status === "applied") return false;
    f.status = "dismissed";
    if (this.preview?.findingId === id) this.preview = null;
    return true;
  }

  restoreFinding(id: string): boolean {
    const f = this.find(id);
    if (!f || f.status !== "dismissed") return false;
    f.status = "open";
    return true;
  }

  rescan(findings: Finding[], revision: number | string): Snapshot {
    const old = new Map(this.findings.map((f) => [f.id, f.status]));
    this.findings = findings.map((f) => copyFinding({ ...f, status: old.get(f.id) ?? "open" }));
    if (revision !== this.revision) this.preview = null;
    else if (this.preview && !this.find(this.preview.findingId)) this.preview = null;
    this.revision = revision;
    return this.snapshot();
  }

  private find(id: string) {
    return this.findings.find((f) => f.id === id);
  }
}
