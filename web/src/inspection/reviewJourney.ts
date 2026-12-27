// The review of what an audio scan found, from the first scan to the next: select a finding, preview a
// correction, apply it, undo it, scan again. Pure: no React, no DOM. Unit tested in
// reviewJourney.test.ts, which also takes mock mode's sample recording through all of it.
//
// Nothing here edits on its own. A preview only proposes cuts; the edits change when it is applied, and
// applied corrections are undone newest first. There is no redo. Findings are told apart by their id,
// so a rescan has to give a defect the same id as before. A refused call says why and changes nothing.
import type { Cut } from "../api/types";
import { mergeCuts } from "../transcript/cuts";
import { formatTime } from "../transcript/timeline";

/** What trimming leaves of a gap, half of it on each side of the cut. */
export const JOURNEY_GAP_KEEP_SECONDS = 0.3;
/** Slack for floating point: 1.3 - 1 is a hair over 0.3, and trimming that would cut nothing. */
const EPSILON = 1e-9;

export interface JourneyFinding {
  id: string;
  category: string;
  /** Seconds of the original audio. */
  interval: { startSeconds: number; endSeconds: number };
  severity?: unknown;
}

export type FindingStatus = "open" | "dismissed" | "applied";
/** After the first scan: previewing while a preview is open, else corrected while a listed finding is applied. */
export type JourneyPhase = "idle" | "reviewing" | "previewing" | "corrected";
export type JourneyRevision = string | number;

export interface CorrectionPreview {
  findingId: string;
  kind: "trim-gap" | "cut-passage";
  proposedCuts: Cut[];
  /** How much this correction removes, whatever is already cut. */
  resultingCutSeconds: number;
}

export type RefusalReason =
  | "already-scanned" | "not-scanned" | "invalid-findings"
  | "unknown-finding" | "not-open" | "no-selection"
  | "nothing-to-trim" | "needs-fresh-audio"
  | "no-preview" | "nothing-to-undo";

export interface Refusal {
  ok: false;
  reason: RefusalReason;
  /** What to do about it, in words for the user. */
  guidance: string;
}

export type JourneyResult = { ok: true } | Refusal;
export type PreviewResult = { ok: true; preview: CorrectionPreview } | Refusal;

export interface JourneySnapshot {
  phase: JourneyPhase;
  /** Of the latest scan; null before the first. */
  revision: JourneyRevision | null;
  scanCount: number;
  selectedId: string | null;
  /** In the order the latest scan gave them, with every field it gave. */
  findings: (JourneyFinding & { status: FindingStatus } & Record<string, unknown>)[];
  edits: { cuts: Cut[] };
  preview: CorrectionPreview | null;
  canUndo: boolean;
  summary: Record<FindingStatus, number>;
}

interface Entry {
  finding: JourneyFinding;
  status: FindingStatus;
}

const refuse = (reason: RefusalReason, guidance: string): Refusal => ({ ok: false, reason, guidance });
const unknownFinding = () => refuse("unknown-finding", "This finding is not in the latest scan. Pick one from the list.");
const notOpen = (status: FindingStatus) => refuse("not-open", status === "applied"
  ? "This correction is already applied. Undo it first."
  : "This finding is dismissed. Restore it first.");

const isStretch = (interval: JourneyFinding["interval"] | undefined) => !!interval
  && Number.isFinite(interval.startSeconds) && Number.isFinite(interval.endSeconds)
  && interval.startSeconds >= 0 && interval.startSeconds < interval.endSeconds;

/** Whether each finding has an id of its own and a stretch of audio. Checked, since they come from detectors. */
function reviewable(findings: readonly JourneyFinding[]): boolean {
  return Array.isArray(findings)
    && findings.every((finding) => typeof finding?.id === "string" && finding.id !== "" && isStretch(finding.interval))
    && new Set(findings.map((finding) => finding.id)).size === findings.length;
}

/** The correction editing can make for a finding, or why there is none. */
function propose({ id, category, interval: { startSeconds, endSeconds } }: JourneyFinding): PreviewResult {
  const seconds = endSeconds - startSeconds;
  const proposal = (kind: CorrectionPreview["kind"], cut: Cut, resultingCutSeconds: number): PreviewResult =>
    ({ ok: true, preview: { findingId: id, kind, proposedCuts: [cut], resultingCutSeconds } });
  switch (category) {
    case "silence":
    case "gap":
    case "long-gap": {
      if (seconds <= JOURNEY_GAP_KEEP_SECONDS + EPSILON) {
        return refuse("nothing-to-trim", "This gap is already short. Dismiss the finding if it sounds right.");
      }
      const keep = JOURNEY_GAP_KEEP_SECONDS / 2;
      return proposal("trim-gap", { start: startSeconds + keep, end: endSeconds - keep }, seconds - JOURNEY_GAP_KEEP_SECONDS);
    }
    case "repeated-phrase":
    case "repetition":
      return proposal("cut-passage", { start: startSeconds, end: endSeconds }, seconds);
    default:
      return refuse("needs-fresh-audio",
        `Editing can't fix this. Re-record the passage from ${formatTime(startSeconds)} to ${formatTime(endSeconds)}.`);
  }
}

export class ReviewJourney {
  #entries: Entry[] = [];
  #revision: JourneyRevision | null = null;
  #scanCount = 0;
  #selectedId: string | null = null;
  #preview: CorrectionPreview | null = null;
  /** Replaced by each edit, never changed in place, so #applied can hold on to the lists before it. */
  #cuts: readonly Cut[] = [];
  /** What can be undone, oldest first: each applied correction with the cuts from before it. */
  #applied: { findingId: string; before: readonly Cut[] }[] = [];

  /** The first scan. Findings may have fields of their own; snapshots give them back. */
  scan<F extends JourneyFinding>(findings: readonly F[], revision: JourneyRevision): JourneyResult {
    if (this.#scanCount > 0) return refuse("already-scanned", "This recording is already scanned. Rescan it instead.");
    return this.#load(findings, revision);
  }

  /**
   * Replaces the findings with a new scan's. One that is still there stays dismissed or applied; one that
   * is gone is forgotten, so it opens again if it ever comes back. The edits and what can be undone stay.
   */
  rescan<F extends JourneyFinding>(findings: readonly F[], revision: JourneyRevision): JourneyResult {
    if (this.#scanCount === 0) return refuse("not-scanned", "Scan the recording first.");
    return this.#load(findings, revision);
  }

  /** Selects an open finding. A preview that is open stays open, whichever finding it is for. */
  select(id: string): JourneyResult {
    const entry = this.#find(id);
    if (!entry) return unknownFinding();
    if (entry.status !== "open") return notOpen(entry.status);
    this.#selectedId = id;
    return { ok: true };
  }

  /** Proposes a correction for a finding (by default the selected one) and selects it. The edits do not change. */
  previewCorrection(id: string | null = this.#selectedId): PreviewResult {
    if (id === null) return refuse("no-selection", "Select a finding to preview its correction.");
    const entry = this.#find(id);
    if (!entry) return unknownFinding();
    if (entry.status !== "open") return notOpen(entry.status);
    const result = propose(entry.finding);
    if (!result.ok) return result;
    this.#preview = result.preview;
    this.#selectedId = id;
    return structuredClone(result);
  }

  /**
   * Adds the previewed cuts to the edits. Cuts that overlap or touch become one; to mergeCuts, up to half
   * a millisecond apart is touching.
   */
  applyPreview(): JourneyResult {
    if (!this.#preview) return refuse("no-preview", "Preview a correction before applying it.");
    const { findingId, proposedCuts } = this.#preview;
    this.#applied.push({ findingId, before: this.#cuts });
    this.#cuts = mergeCuts([...this.#cuts, ...proposedCuts], true);
    this.#find(findingId)!.status = "applied"; // a preview is only ever open for an open finding
    this.#preview = null;
    return { ok: true };
  }

  /** Takes back the latest applied correction: the cuts return to what they were and its finding reopens. */
  undo(): JourneyResult {
    const last = this.#applied.pop();
    if (!last) return refuse("nothing-to-undo", "There is no applied correction to undo.");
    this.#cuts = last.before;
    const entry = this.#find(last.findingId); // a rescan may have dropped it, or brought it back open
    if (entry?.status === "applied") entry.status = "open";
    this.#preview = null;
    return { ok: true };
  }

  dismiss(id: string): JourneyResult {
    const entry = this.#find(id);
    if (!entry) return unknownFinding();
    if (entry.status === "applied") return notOpen(entry.status);
    entry.status = "dismissed";
    if (this.#preview?.findingId === id) this.#preview = null;
    if (this.#selectedId === id) this.#selectedId = null;
    return { ok: true };
  }

  /** Reopens a dismissed finding. One that is open or applied stays as it is. */
  restoreFinding(id: string): JourneyResult {
    const entry = this.#find(id);
    if (!entry) return unknownFinding();
    if (entry.status === "dismissed") entry.status = "open";
    return { ok: true };
  }

  /** A copy of where the review stands; changing it changes nothing here. */
  snapshot(): JourneySnapshot {
    const summary = { open: 0, dismissed: 0, applied: 0 };
    for (const { status } of this.#entries) summary[status]++;
    return structuredClone({
      phase: this.#phase(),
      revision: this.#revision,
      scanCount: this.#scanCount,
      selectedId: this.#selectedId,
      findings: this.#entries.map(({ finding, status }) => ({ ...finding, status })),
      edits: { cuts: [...this.#cuts] },
      preview: this.#preview,
      canUndo: this.#applied.length > 0,
      summary,
    });
  }

  #phase(): JourneyPhase {
    if (this.#scanCount === 0) return "idle";
    if (this.#preview) return "previewing";
    return this.#entries.some((entry) => entry.status === "applied") ? "corrected" : "reviewing";
  }

  #load(findings: readonly JourneyFinding[], revision: JourneyRevision): JourneyResult {
    if (!reviewable(findings)) {
      return refuse("invalid-findings",
        "The scan gave a finding without its own id or a usable time range. Scan the recording again.");
    }
    const before = new Map(this.#entries.map(({ finding, status }) => [finding.id, status]));
    this.#entries = structuredClone(findings).map((finding) => ({ finding, status: before.get(finding.id) ?? "open" }));
    // A preview belongs to the revision it was made on, and to a finding that is still open.
    if (this.#preview && (revision !== this.#revision || !this.#isOpen(this.#preview.findingId))) this.#preview = null;
    if (this.#selectedId !== null && !this.#isOpen(this.#selectedId)) this.#selectedId = null;
    this.#revision = revision;
    this.#scanCount++;
    return { ok: true };
  }

  #find(id: string): Entry | undefined {
    return this.#entries.find((entry) => entry.finding.id === id);
  }

  #isOpen(id: string): boolean {
    return this.#find(id)?.status === "open";
  }
}
