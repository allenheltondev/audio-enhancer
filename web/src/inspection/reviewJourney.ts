// The mock-mode review of a recording's scan, from the first scan to a rescan, as a pure state machine:
// no React, no DOM, no API. Unit tested in reviewJourney.test.ts, on mock mode's sample recording too.
//
// A scan's findings start open. An open one can be dismissed, or corrected: preview what the correction
// would cut, then apply it. Undo takes corrections back, the latest first. A rescan replaces the findings
// and keeps what was decided about the ones that are still there.
//
// Only cutting is offered. A silence is trimmed to JOURNEY_GAP_KEEP_SECONDS and a repeated passage is cut
// out; anything else (clipping, a click, hum) needs fresh audio, which previewing it says.
//
// Whatever cannot be done is refused with a reason and what to do instead, and changes nothing.
import type { Cut } from "../api/types";

/** What trimming a silence leaves of it (seconds), half on either side of the cut. */
export const JOURNEY_GAP_KEEP_SECONDS = 0.3;

/** Slack for floating-point error, no more: 1.3 - 1 comes out a hair over 0.3. */
const EPSILON = 1e-9;

/** What a scan reports. The severity and any fields beyond these are kept and shown as they came. */
export interface Finding {
  /** Unique within a scan, and the same in the next scan if the finding is still there. */
  id: string;
  category: string;
  interval: { startSeconds: number; endSeconds: number };
  severity?: unknown;
}

export type FindingStatus = "open" | "dismissed" | "applied";
export type JourneyPhase = "idle" | "reviewing" | "previewing" | "corrected";

/** Which version of the recording a scan read, such as a track's transcriptRevision. */
export type Revision = string | number;

/** What correcting a finding would cut. */
export interface CorrectionPreview {
  findingId: string;
  kind: "trim-gap" | "cut-passage";
  proposedCuts: Cut[];
  resultingCutSeconds: number;
}

export interface JourneySnapshot<F extends Finding = Finding> {
  phase: JourneyPhase;
  /** The latest scan's; null before the first. */
  revision: Revision | null;
  scanCount: number;
  selectedId: string | null;
  /** In the order the latest scan reported them. */
  findings: (F & { status: FindingStatus })[];
  /** The cuts of the applied corrections: sorted, no two overlapping or touching. */
  edits: { cuts: Cut[] };
  preview: CorrectionPreview | null;
  canUndo: boolean;
  summary: Record<FindingStatus, number>;
}

/** Why something was refused, and what the user can do about it. */
const GUIDANCE = {
  "already-scanned": "This recording has been scanned already. Rescan it to look again.",
  "not-scanned": "Scan the recording first.",
  "invalid-findings": "The scan's findings cannot be used: each needs an id of its own and a start before its end. Scan again.",
  "unknown-finding": "That finding is not in the latest scan.",
  "not-open": "That finding is not open. Restore it if it was dismissed, or undo its correction if one was applied.",
  "no-selection": "Select a finding first.",
  "nothing-to-trim": `That silence is ${JOURNEY_GAP_KEEP_SECONDS} s or shorter, which is what trimming would leave.`,
  "needs-fresh-audio": "Cutting cannot fix this. Re-record the passage.",
  "no-preview": "Preview a correction first.",
  "nothing-to-undo": "There is no correction to undo.",
};

export type RefusalReason = keyof typeof GUIDANCE;
export interface Refusal { ok: false; reason: RefusalReason; guidance: string }
export type Outcome = { ok: true } | Refusal;
export type PreviewOutcome = { ok: true; preview: CorrectionPreview } | Refusal;

const refuse = (reason: RefusalReason): Refusal => ({ ok: false, reason, guidance: GUIDANCE[reason] });

/** Whether a scan can be reviewed. Findings come from outside, so their shape is not taken for granted. */
function areValid(findings: readonly Finding[]): boolean {
  const ids = new Set<string>();
  return Array.isArray(findings) && findings.every((finding: Finding) => {
    const { id, interval } = finding ?? {};
    if (typeof id !== "string" || !id || ids.has(id)) return false;
    ids.add(id);
    const { startSeconds, endSeconds } = interval ?? {};
    return Number.isFinite(startSeconds) && Number.isFinite(endSeconds) && startSeconds >= 0 && startSeconds < endSeconds;
  });
}

/** The correction for a finding of this category, or why there is none. */
function correctionOf({ id, category, interval: { startSeconds, endSeconds } }: Finding): PreviewOutcome {
  const duration = endSeconds - startSeconds;
  switch (category) {
    case "silence":
    case "gap":
    case "long-gap":
      if (duration <= JOURNEY_GAP_KEEP_SECONDS + EPSILON) return refuse("nothing-to-trim");
      return { ok: true, preview: {
        findingId: id, kind: "trim-gap",
        proposedCuts: [{ start: startSeconds + JOURNEY_GAP_KEEP_SECONDS / 2, end: endSeconds - JOURNEY_GAP_KEEP_SECONDS / 2 }],
        resultingCutSeconds: duration - JOURNEY_GAP_KEEP_SECONDS,
      } };
    case "repeated-phrase":
    case "repetition":
      return { ok: true, preview: {
        findingId: id, kind: "cut-passage", proposedCuts: [{ start: startSeconds, end: endSeconds }], resultingCutSeconds: duration,
      } };
    default:
      return refuse("needs-fresh-audio");
  }
}

/**
 * Sorts cuts and joins the ones that overlap or touch. Not mergeCuts (transcript/cuts.ts), which also
 * joins cuts up to half a millisecond apart: only audio a correction proposed is cut here.
 */
function joinCuts(cuts: readonly Cut[]): Cut[] {
  const joined: Cut[] = [];
  for (const { start, end } of [...cuts].sort((a, b) => a.start - b.start)) {
    const previous = joined[joined.length - 1];
    if (previous && start <= previous.end + EPSILON) previous.end = Math.max(previous.end, end);
    else joined.push({ start, end });
  }
  return joined;
}

export class ReviewJourney<F extends Finding = Finding> {
  private scanCount = 0;
  private revision: Revision | null = null;
  /** The latest scan's findings by id, in its order. */
  private findings = new Map<string, { finding: F; status: FindingStatus }>();
  private selectedId: string | null = null;
  /** Its finding is always an open one. */
  private preview: CorrectionPreview | null = null;
  private cuts: readonly Cut[] = [];
  /** Every correction applied and not undone, the latest last, with the cuts as they were before it. */
  private readonly undoStack: { findingId: string; cutsBefore: readonly Cut[] }[] = [];

  /** Takes in the first scan. */
  scan(findings: readonly F[], revision: Revision): Outcome {
    return this.scanCount ? refuse("already-scanned") : this.load(findings, revision);
  }

  /**
   * Takes in a later scan. Findings still there stay dismissed or applied, and the edits and what can be
   * undone stay as they are. A preview only outlives a rescan of the same revision.
   */
  rescan(findings: readonly F[], revision: Revision): Outcome {
    return this.scanCount ? this.load(findings, revision) : refuse("not-scanned");
  }

  private load(findings: readonly F[], revision: Revision): Outcome {
    if (!areValid(findings)) return refuse("invalid-findings");
    const before = this.findings;
    this.findings = new Map(structuredClone(findings).map((finding) =>
      [finding.id, { finding, status: before.get(finding.id)?.status ?? "open" }]));
    const isOpen = (id: string) => this.findings.get(id)?.status === "open";
    if (this.preview && (revision !== this.revision || !isOpen(this.preview.findingId))) this.preview = null;
    if (this.selectedId !== null && !isOpen(this.selectedId)) this.selectedId = null;
    this.revision = revision;
    this.scanCount++;
    return { ok: true };
  }

  select(id: string): Outcome {
    const entry = this.findings.get(id);
    if (!entry) return refuse("unknown-finding");
    if (entry.status !== "open") return refuse("not-open");
    this.selectedId = id;
    return { ok: true };
  }

  /** Works out the correction of a finding (the selected one by default) and selects it. Cuts nothing yet. */
  previewCorrection(id: string | null = this.selectedId): PreviewOutcome {
    if (id === null) return refuse("no-selection");
    const entry = this.findings.get(id);
    if (!entry) return refuse("unknown-finding");
    if (entry.status !== "open") return refuse("not-open");
    const outcome = correctionOf(entry.finding);
    if (outcome.ok) {
      this.selectedId = id;
      this.preview = structuredClone(outcome.preview);
    }
    return outcome;
  }

  /** Makes the previewed cuts, as one undo step. */
  applyPreview(): Outcome {
    if (!this.preview) return refuse("no-preview");
    const { findingId, proposedCuts } = this.preview;
    this.undoStack.push({ findingId, cutsBefore: this.cuts });
    this.cuts = joinCuts([...this.cuts, ...proposedCuts]);
    this.findings.get(findingId)!.status = "applied";
    this.preview = null;
    return { ok: true };
  }

  /** Takes back the latest correction, even one whose finding a rescan no longer reported. There is no redo. */
  undo(): Outcome {
    const latest = this.undoStack.pop();
    if (!latest) return refuse("nothing-to-undo");
    this.cuts = latest.cutsBefore;
    const entry = this.findings.get(latest.findingId);
    if (entry?.status === "applied") entry.status = "open";
    this.preview = null;
    return { ok: true };
  }

  /** Sets a finding aside. An applied one has to be undone instead. */
  dismiss(id: string): Outcome {
    const entry = this.findings.get(id);
    if (!entry) return refuse("unknown-finding");
    if (entry.status === "applied") return refuse("not-open");
    entry.status = "dismissed";
    if (this.preview?.findingId === id) this.preview = null;
    if (this.selectedId === id) this.selectedId = null;
    return { ok: true };
  }

  /** Reopens a dismissed finding. Any other stays as it is. */
  restoreFinding(id: string): Outcome {
    const entry = this.findings.get(id);
    if (!entry) return refuse("unknown-finding");
    if (entry.status === "dismissed") entry.status = "open";
    return { ok: true };
  }

  /** Everything there is to show, as a copy: changing it does not change the journey. */
  snapshot(): JourneySnapshot<F> {
    const findings = [...this.findings.values()].map(({ finding, status }) => ({ ...finding, status }));
    const count = (status: FindingStatus) => findings.filter((finding) => finding.status === status).length;
    const summary = { open: count("open"), dismissed: count("dismissed"), applied: count("applied") };
    const snapshot: JourneySnapshot<F> = {
      phase: !this.scanCount ? "idle" : this.preview ? "previewing" : summary.applied ? "corrected" : "reviewing",
      revision: this.revision,
      scanCount: this.scanCount,
      selectedId: this.selectedId,
      findings,
      edits: { cuts: [...this.cuts] },
      preview: this.preview,
      canUndo: this.undoStack.length > 0,
      summary,
    };
    return structuredClone(snapshot);
  }
}
