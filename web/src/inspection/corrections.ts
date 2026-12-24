// Corrections for audio-inspection findings: preview, apply, undo, dismiss and rescan. No React, no DOM.
// Nothing is edited until applyPreview. Times are source (original) seconds, like the cut list.
import type { Cut, Edits, Insert } from "../api/types";
import { mergeCuts, MIN_CUT, PAUSE_SHORT, subtractRange } from "../transcript/cuts";

export interface Finding {
  id: string;
  category: string;
  interval: { startSeconds: number; endSeconds: number };
  severity?: string;
  evidence?: Record<string, unknown>;
}

export type Revision = string | number;
export type FindingStatus = "open" | "dismissed" | "applied";
export type CorrectionKind = "trim-gap" | "cut-passage";

export interface CorrectionPreview {
  findingId: string;
  kind: CorrectionKind;
  proposedCuts: Cut[];
  /** How much shorter applying would make the audio: time already cut is not counted again. */
  resultingCutSeconds: number;
}

export type RefusalReason =
  | "needs-fresh-audio" | "unknown" | "dismissed" | "applied" | "invalid-interval" | "nothing-to-trim" | "no-preview" | "nothing-to-undo";

export type Refusal = { ok: false; reason: RefusalReason; guidance: string };
export type Outcome = { ok: true } | Refusal;
export type PreviewResult = { ok: true; preview: CorrectionPreview } | Refusal;

export interface CorrectionSnapshot {
  revision: Revision;
  findings: (Finding & { status: FindingStatus })[];
  edits: { cuts: Cut[]; inserts: Insert[] };
  preview: CorrectionPreview | null;
  canUndo: boolean;
}

/** Slack for times that went through rounding (the API and transcript keep milliseconds). */
const EPSILON = 0.0005;
const ms = (x: number) => Math.round(x * 1000) / 1000;
const seconds = (ranges: readonly Cut[]) => ranges.reduce((sum, range) => sum + range.end - range.start, 0);

const GUIDANCE: Record<Exclude<RefusalReason, "needs-fresh-audio">, string> = {
  unknown: "This finding is no longer in the list. Scan again.",
  dismissed: "This finding is dismissed. Restore it to preview a correction.",
  applied: "This correction is already applied. Undo it to change it.",
  "invalid-interval": "This finding has no usable time range. Scan again.",
  "nothing-to-trim": "There is nothing left to cut here.",
  "no-preview": "Preview a correction first.",
  "nothing-to-undo": "There is no correction to undo.",
};

const refuse = (reason: keyof typeof GUIDANCE): Refusal => ({ ok: false, reason, guidance: GUIDANCE[reason] });

function correctionKind(category: string): CorrectionKind | undefined {
  switch (category) {
    case "silence": case "gap": case "long-gap": return "trim-gap";
    case "repeated-phrase": case "repetition": return "cut-passage";
    default: return undefined;
  }
}

/** The point of the original audio where `amount` seconds of the `audible` ranges have played. */
function timeAfter(audible: readonly Cut[], amount: number): number {
  for (const range of audible) {
    if (amount <= range.end - range.start) return range.start + amount;
    amount -= range.end - range.start;
  }
  return audible[audible.length - 1]!.end;
}

/**
 * The cut that leaves PAUSE_SHORT of a gap, split evenly before and after it. Only what still plays is
 * counted, so a gap that existing cuts already shorten is not trimmed further than that.
 */
function trimGap(gap: Cut, cuts: readonly Cut[]): Cut | undefined {
  const audible = cuts.reduce<Cut[]>(subtractRange, [gap]);
  const total = seconds(audible);
  if (total - PAUSE_SHORT < MIN_CUT - EPSILON) return undefined;
  return { start: ms(timeAfter(audible, PAUSE_SHORT / 2)), end: ms(timeAfter(audible, total - PAUSE_SHORT / 2)) };
}

export class CorrectionReview {
  private findings: Finding[];
  private edits: { cuts: Cut[]; inserts: Insert[] };
  private revision: Revision;
  private preview: CorrectionPreview | null = null;
  private dismissed = new Set<string>();
  /** Applied corrections, newest last, each with the edits as they were before it. */
  private history: { findingId: string; before: { cuts: Cut[]; inserts: Insert[] } }[] = [];

  constructor(findings: readonly Finding[], edits: Edits, revision: Revision) {
    this.findings = unique(findings);
    this.edits = structuredClone({ cuts: edits.cuts, inserts: edits.inserts });
    this.revision = revision;
  }

  /** A copy of everything: changing it changes nothing here. */
  snapshot(): CorrectionSnapshot {
    return structuredClone({
      revision: this.revision,
      findings: this.findings.map((finding) => ({ ...finding, status: this.status(finding.id) })),
      edits: this.edits,
      preview: this.preview,
      canUndo: this.history.length > 0,
    });
  }

  /** What correcting this finding would cut. Edits are not touched; a refusal closes any open preview. */
  previewCorrection(id: string): PreviewResult {
    this.preview = null;
    const finding = this.find(id);
    if (!finding) return refuse("unknown");
    const status = this.status(id);
    if (status !== "open") return refuse(status);
    const kind = correctionKind(finding.category);
    if (!kind) {
      return {
        ok: false, reason: "needs-fresh-audio",
        guidance: "Cutting cannot fix this: the problem is in the recorded audio. Re-record this passage.",
      };
    }
    const { startSeconds: start, endSeconds: end } = finding.interval ?? {};
    if (!(Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end > start)) return refuse("invalid-interval");
    const cut = kind === "trim-gap" ? trimGap({ start, end }, this.edits.cuts) : { start, end };
    if (!cut) return refuse("nothing-to-trim");
    const added = seconds(mergeCuts([...this.edits.cuts, cut])) - seconds(mergeCuts(this.edits.cuts));
    if (added < MIN_CUT - EPSILON) return refuse("nothing-to-trim");
    this.preview = { findingId: id, kind, proposedCuts: [cut], resultingCutSeconds: ms(added) };
    return { ok: true, preview: structuredClone(this.preview) };
  }

  /** Makes the previewed cuts, keeping the other cuts and all the added pauses. One undo step. */
  applyPreview(): Outcome {
    if (!this.preview) return refuse("no-preview");
    this.history.push({ findingId: this.preview.findingId, before: this.edits });
    this.edits = {
      cuts: mergeCuts([...this.edits.cuts, ...this.preview.proposedCuts]),
      inserts: this.edits.inserts,
    };
    this.preview = null;
    return { ok: true };
  }

  /** Takes back the newest applied correction: the edits become what they were and its finding reopens. */
  undoCorrection(): Outcome {
    const last = this.history.pop();
    if (!last) return refuse("nothing-to-undo");
    this.edits = last.before;
    this.preview = null; // it was worked out against the edits just taken back
    return { ok: true };
  }

  dismissFinding(id: string): Outcome {
    if (!this.find(id)) return refuse("unknown");
    if (this.status(id) === "applied") return refuse("applied");
    this.dismissed.add(id);
    if (this.preview?.findingId === id) this.preview = null;
    return { ok: true };
  }

  restoreFinding(id: string): Outcome {
    if (!this.find(id)) return refuse("unknown");
    if (this.status(id) === "applied") return refuse("applied");
    this.dismissed.delete(id);
    return { ok: true };
  }

  /**
   * Takes the findings of a new scan. Edits and undo history stay. A dismissal lasts while its finding
   * is still reported. An open preview survives only a scan of the same revision that reports its
   * finding unchanged.
   */
  rescan(findings: readonly Finding[], revision: Revision): CorrectionSnapshot {
    const open = this.preview && this.find(this.preview.findingId);
    this.findings = unique(findings);
    this.dismissed = new Set([...this.dismissed].filter((id) => this.find(id)));
    const now = open && this.find(open.id);
    if (revision !== this.revision || !open || !now || now.category !== open.category
      || now.interval?.startSeconds !== open.interval.startSeconds || now.interval?.endSeconds !== open.interval.endSeconds) {
      this.preview = null;
    }
    this.revision = revision;
    return this.snapshot();
  }

  private find(id: string): Finding | undefined {
    return this.findings.find((finding) => finding.id === id);
  }

  private status(id: string): FindingStatus {
    if (this.history.some((step) => step.findingId === id)) return "applied";
    return this.dismissed.has(id) ? "dismissed" : "open";
  }
}

/** Copies of the findings, the first of each id. */
function unique(findings: readonly Finding[]): Finding[] {
  const byId = new Map<string, Finding>();
  for (const finding of findings) if (!byId.has(finding.id)) byId.set(finding.id, structuredClone(finding));
  return [...byId.values()];
}
