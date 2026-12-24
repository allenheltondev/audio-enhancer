// Pure review of what audio inspection found: no React, no DOM. Unit tested in corrections.test.ts.
//
// Nothing here edits on its own. A supported finding can be previewed, which only proposes cuts; the
// edits change when that preview is applied, and each applied correction can be undone, newest first.
// Findings are told apart by their id, so a rescan has to give a defect the same id as before.
import type { Cut, Edits } from "../api/types";
import { MIN_CUT, PAUSE_SHORT, mergeCuts, subtractRange } from "../transcript/cuts";
import { formatTime } from "../transcript/timeline";

export interface Finding {
  id: string;
  category: string;
  /** Seconds of the original audio. */
  interval: { startSeconds: number; endSeconds: number };
  severity?: string | number;
  evidence?: unknown;
}

export type FindingStatus = "open" | "dismissed" | "applied";
export type CorrectionKind = "trim-gap" | "cut-passage";

export interface CorrectionPreview {
  findingId: string;
  kind: CorrectionKind;
  proposedCuts: Cut[];
  /** Total seconds cut from the recording if this is applied, the cuts already made included. */
  resultingCutSeconds: number;
}

export type RefusalReason =
  | "needs-fresh-audio" | "nothing-to-trim" | "invalid-interval"
  | "unknown-finding" | "dismissed" | "applied" | "no-preview" | "nothing-to-undo";

export interface Refusal {
  ok: false;
  reason: RefusalReason;
  guidance: string;
}

export type Result = { ok: true } | Refusal;
export type PreviewResult = { ok: true; preview: CorrectionPreview } | Refusal;

export interface ReviewSnapshot {
  revision: number;
  findings: (Finding & { status: FindingStatus })[];
  edits: Edits;
  preview: CorrectionPreview | null;
  canUndo: boolean;
}

const KINDS: ReadonlyMap<string, CorrectionKind> = new Map([
  ["silence", "trim-gap"], ["gap", "trim-gap"], ["long-gap", "trim-gap"],
  ["repeated-phrase", "cut-passage"], ["repetition", "cut-passage"],
]);

const ms = (x: number) => Math.round(x * 1000) / 1000;
const length = (cuts: readonly Cut[]) => cuts.reduce((total, cut) => total + cut.end - cut.start, 0);
const refuse = (reason: RefusalReason, guidance: string): Refusal => ({ ok: false, reason, guidance });
const unknown = () => refuse("unknown-finding", "This finding is no longer in the list. Scan the recording again.");
const alreadyApplied = () => refuse("applied", "This correction is already applied. Undo it to change it.");

/** The time reached after `seconds` of the pieces, counted from the start of the first. */
function timeAfter(pieces: readonly Cut[], seconds: number): number {
  for (const piece of pieces) {
    if (seconds <= piece.end - piece.start) return piece.start + seconds;
    seconds -= piece.end - piece.start;
  }
  return pieces[pieces.length - 1]!.end;
}

/**
 * The cut that leaves PAUSE_SHORT of a gap, split evenly before and after it. Only what still plays
 * counts, so cuts already made inside the gap never make it shorter than that.
 */
function trimGap(gap: Cut, cuts: readonly Cut[]): Cut | undefined {
  const playing = cuts.reduce<Cut[]>((pieces, cut) => subtractRange(pieces, cut), [gap]);
  const excess = length(playing) - PAUSE_SHORT;
  if (excess < MIN_CUT - 0.0005) return undefined;
  const keep = PAUSE_SHORT / 2;
  return { start: ms(timeAfter(playing, keep)), end: ms(timeAfter(playing, keep + excess)) };
}

/** What previewing this finding would propose for these edits, or why there is nothing to propose. */
function propose(finding: Finding, edits: Edits): PreviewResult {
  const { startSeconds: start, endSeconds: end } = finding.interval;
  const kind = KINDS.get(finding.category);
  if (!kind) {
    return refuse("needs-fresh-audio",
      `Editing can't fix this. Re-record the passage from ${formatTime(start)} to ${formatTime(end)}.`);
  }
  if (!(Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end > start)) {
    return refuse("invalid-interval", "This finding has no usable time range. Scan the recording again.");
  }
  const cut = kind === "trim-gap" ? trimGap({ start, end }, edits.cuts) : { start, end };
  if (!cut) return refuse("nothing-to-trim", "This gap is already short. Dismiss the finding if it sounds right.");
  return {
    ok: true,
    preview: {
      findingId: finding.id, kind, proposedCuts: [cut],
      resultingCutSeconds: ms(length(mergeCuts([...edits.cuts, cut]))),
    },
  };
}

export class CorrectionReview {
  #findings: Finding[];
  #edits: Edits;
  #revision: number;
  #dismissed = new Set<string>();
  /** Applied corrections, oldest first, each with the edits from before it. */
  #applied: { findingId: string; before: Edits }[] = [];
  #preview: CorrectionPreview | null = null;

  constructor(findings: readonly Finding[], edits: Edits, revision: number) {
    this.#findings = structuredClone([...findings]);
    this.#edits = structuredClone(edits);
    this.#revision = revision;
  }

  /** A copy of where the review stands; changing it changes nothing here. */
  snapshot(): ReviewSnapshot {
    return structuredClone({
      revision: this.#revision,
      findings: this.#findings.map((finding) => ({ ...finding, status: this.#status(finding.id) })),
      edits: this.#edits,
      preview: this.#preview,
      canUndo: this.#applied.length > 0,
    });
  }

  /** Proposes the cuts for a finding, replacing any open preview. The edits do not change. */
  previewCorrection(id: string): PreviewResult {
    this.#preview = null;
    const finding = this.#find(id);
    if (!finding) return unknown();
    const status = this.#status(id);
    if (status === "dismissed") return refuse("dismissed", "Restore this finding to preview a correction.");
    if (status === "applied") return alreadyApplied();
    const result = propose(finding, this.#edits);
    if (!result.ok) return result;
    this.#preview = result.preview;
    return structuredClone(result);
  }

  /** Adds the previewed cuts to the edits, keeping the cuts and pauses already there. */
  applyPreview(): Result {
    if (!this.#preview) return refuse("no-preview", "Preview a correction before applying it.");
    const { findingId, proposedCuts } = this.#preview;
    this.#applied.push({ findingId, before: this.#edits });
    this.#edits = { cuts: mergeCuts([...this.#edits.cuts, ...proposedCuts]), inserts: this.#edits.inserts };
    this.#preview = null;
    return { ok: true };
  }

  /** Takes back the latest applied correction: the edits return to what they were and its finding reopens. */
  undoCorrection(): Result {
    const last = this.#applied.pop();
    if (!last) return refuse("nothing-to-undo", "No correction has been applied.");
    this.#edits = last.before;
    this.#preview = null; // it was proposed for the edits just replaced
    return { ok: true };
  }

  dismissFinding(id: string): Result {
    if (!this.#find(id)) return unknown();
    if (this.#status(id) === "applied") return alreadyApplied();
    this.#dismissed.add(id);
    if (this.#preview?.findingId === id) this.#preview = null;
    return { ok: true };
  }

  restoreFinding(id: string): Result {
    if (!this.#find(id)) return unknown();
    if (this.#status(id) === "applied") return alreadyApplied();
    this.#dismissed.delete(id);
    return { ok: true };
  }

  /**
   * Replaces the findings with a new scan's. Dismissals carry over to findings still there; those of
   * vanished findings are forgotten. The edits, and what can be undone, stay. An open preview lasts
   * only if the revision is the same and its finding still calls for the same cuts.
   */
  rescan(findings: readonly Finding[], revision: number): ReviewSnapshot {
    const sameRevision = revision === this.#revision;
    this.#findings = structuredClone([...findings]);
    this.#revision = revision;
    this.#dismissed = new Set([...this.#dismissed].filter((id) => this.#find(id)));
    const finding = this.#preview && this.#find(this.#preview.findingId);
    const again = sameRevision && finding ? propose(finding, this.#edits) : undefined;
    if (!(again?.ok && JSON.stringify(again.preview) === JSON.stringify(this.#preview))) this.#preview = null;
    return this.snapshot();
  }

  #find(id: string): Finding | undefined {
    return this.#findings.find((finding) => finding.id === id);
  }

  #status(id: string): FindingStatus {
    if (this.#applied.some((correction) => correction.findingId === id)) return "applied";
    return this.#dismissed.has(id) ? "dismissed" : "open";
  }
}
