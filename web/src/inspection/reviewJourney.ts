// The mock-mode review journey as a pure state machine: scan -> review -> correction -> undo ->
// rescan. No React, no DOM, no I/O. Unit tested in reviewJourney.test.ts.
//
// Findings keep the exact input order of the most recent successful scan/rescan; nothing re-sorts
// them. A refused mutation changes no state at all and returns {ok:false, reason, guidance} with
// the pinned reason strings below. The phase is derived: "idle" before the first scan, otherwise
// "previewing" while a preview is open, else "corrected" when any finding is applied, else
// "reviewing". Undo is an unbounded LIFO stack with one entry per successful applyPreview; there
// is no redo.

/** How much of a gap a trim-gap correction keeps (seconds): 0.15 s on each side. */
export const JOURNEY_GAP_KEEP_SECONDS = 0.3;

export type FindingStatus = "open" | "dismissed" | "applied";
export type JourneyPhase = "idle" | "reviewing" | "previewing" | "corrected";

/** One finding from a scan. Extra fields and `severity` are carried through to the snapshot unchanged. */
export interface JourneyFinding {
  id: string;
  category: string;
  interval: { startSeconds: number; endSeconds: number };
  severity?: string;
  [key: string]: unknown;
}

export interface JourneyCut {
  start: number;
  end: number;
}

export type PreviewKind = "trim-gap" | "cut-passage";

export interface JourneyPreview {
  findingId: string;
  kind: PreviewKind;
  proposedCuts: JourneyCut[];
  resultingCutSeconds: number;
}

export interface JourneySnapshot {
  phase: JourneyPhase;
  revision: unknown;
  scanCount: number;
  selectedId: string | null;
  findings: (JourneyFinding & { status: FindingStatus })[];
  edits: { cuts: JourneyCut[] };
  preview: JourneyPreview | null;
  canUndo: boolean;
  summary: { open: number; dismissed: number; applied: number };
}

export type MutationResult =
  | { ok: true; preview?: JourneyPreview }
  | { ok: false; reason: string; guidance: string };

interface StoredFinding {
  finding: JourneyFinding;
  status: FindingStatus;
}

interface UndoEntry {
  /** The exact edits.cuts from immediately before the apply that pushed this entry. */
  cutsBefore: JourneyCut[];
  findingId: string;
}

const ok = (): MutationResult => ({ ok: true });
const refuse = (reason: string, guidance: string): MutationResult => ({ ok: false, reason, guidance });

/** Findings need unique non-empty ids and finite 0 <= startSeconds < endSeconds. Empty is valid. */
function findingsProblem(findings: readonly JourneyFinding[]): string | undefined {
  const ids = new Set<string>();
  for (const finding of findings) {
    if (typeof finding.id !== "string" || finding.id.length === 0) return "every finding needs a non-empty id";
    if (ids.has(finding.id)) return `duplicate finding id "${finding.id}"`;
    ids.add(finding.id);
    const { startSeconds, endSeconds } = finding.interval ?? {};
    if (typeof startSeconds !== "number" || !Number.isFinite(startSeconds)
      || typeof endSeconds !== "number" || !Number.isFinite(endSeconds)
      || !(0 <= startSeconds) || !(startSeconds < endSeconds)) {
      return `finding "${finding.id}" needs finite 0 <= startSeconds < endSeconds`;
    }
  }
  return undefined;
}

/** Sorts cuts by start and merges overlapping or touching ones, so next.start > prev.end always holds. */
function mergeCuts(cuts: readonly JourneyCut[]): JourneyCut[] {
  const sorted = cuts.map((cut) => ({ start: cut.start, end: cut.end })).sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: JourneyCut[] = [];
  for (const cut of sorted) {
    const previous = merged[merged.length - 1];
    if (previous && cut.start <= previous.end) {
      if (cut.end > previous.end) previous.end = cut.end;
    } else {
      merged.push({ start: cut.start, end: cut.end });
    }
  }
  return merged;
}

const cloneCuts = (cuts: readonly JourneyCut[]): JourneyCut[] => cuts.map((cut) => ({ start: cut.start, end: cut.end }));
const clonePreview = (preview: JourneyPreview): JourneyPreview => ({
  findingId: preview.findingId,
  kind: preview.kind,
  proposedCuts: cloneCuts(preview.proposedCuts),
  resultingCutSeconds: preview.resultingCutSeconds,
});

/**
 * The mock-mode scan -> review -> correction -> undo -> rescan journey. Every mutation returns
 * {ok:true} or {ok:false, reason, guidance} and never throws for the documented refusals; a
 * refused mutation changes no state.
 */
export class ReviewJourney {
  private findings: StoredFinding[] = [];
  private revision: unknown = null;
  private scanCount = 0;
  private selectedId: string | null = null;
  private cuts: JourneyCut[] = [];
  private preview: JourneyPreview | null = null;
  private undoStack: UndoEntry[] = [];
  private scanned = false;

  private stored(id: string): StoredFinding | undefined {
    return this.findings.find((entry) => entry.finding.id === id);
  }

  private phase(): JourneyPhase {
    if (!this.scanned) return "idle";
    if (this.preview) return "previewing";
    if (this.findings.some((entry) => entry.status === "applied")) return "corrected";
    return "reviewing";
  }

  /** First scan only; later calls refuse with "already-scanned". */
  scan(findings: readonly JourneyFinding[], revision: unknown): MutationResult {
    if (this.scanned) return refuse("already-scanned", "This journey already scanned; use rescan to bring new findings in.");
    const problem = findingsProblem(findings);
    if (problem) return refuse("invalid-findings", problem);
    this.scanned = true;
    this.findings = findings.map((finding) => ({ finding: structuredClone(finding), status: "open" as FindingStatus }));
    this.revision = revision;
    this.scanCount = 1;
    return ok();
  }

  /** Selects an open finding. Sets selectedId only: no preview, no phase change. */
  select(id: string): MutationResult {
    const entry = this.stored(id);
    if (!entry) return refuse("unknown-finding", `No finding "${id}" in the latest scan.`);
    if (entry.status !== "open") return refuse("not-open", "Only an open finding can be selected; restore a dismissed one or undo an applied one first.");
    this.selectedId = id;
    return ok();
  }

  /**
   * Opens a correction preview for a finding (the selection when id is omitted). Never mutates
   * edits. Category rules: silence/gap/long-gap trim 0.15 s from each side; repeated-phrase/
   * repetition cut the whole interval; anything else needs fresh audio.
   */
  previewCorrection(id?: string): MutationResult {
    const target = id ?? this.selectedId;
    if (target === null || target === undefined) return refuse("no-selection", "Select a finding first, or pass a finding id.");
    const entry = this.stored(target);
    if (!entry) return refuse("unknown-finding", `No finding "${target}" in the latest scan.`);
    if (entry.status !== "open") return refuse("not-open", "Only an open finding can be previewed; restore a dismissed one or undo an applied one first.");
    const { startSeconds, endSeconds } = entry.finding.interval;
    const duration = endSeconds - startSeconds;
    const category = entry.finding.category;
    let preview: JourneyPreview;
    if (category === "silence" || category === "gap" || category === "long-gap") {
      if (duration <= JOURNEY_GAP_KEEP_SECONDS) {
        return refuse("nothing-to-trim", `The gap is ${duration}s and trimming keeps ${JOURNEY_GAP_KEEP_SECONDS}s, so there is nothing to cut.`);
      }
      const keep = JOURNEY_GAP_KEEP_SECONDS / 2;
      preview = {
        findingId: target,
        kind: "trim-gap",
        proposedCuts: [{ start: startSeconds + keep, end: endSeconds - keep }],
        resultingCutSeconds: duration - JOURNEY_GAP_KEEP_SECONDS,
      };
    } else if (category === "repeated-phrase" || category === "repetition") {
      preview = {
        findingId: target,
        kind: "cut-passage",
        proposedCuts: [{ start: startSeconds, end: endSeconds }],
        resultingCutSeconds: duration,
      };
    } else {
      return refuse("needs-fresh-audio", `There is no automatic correction for "${category}"; re-record that passage.`);
    }
    this.preview = preview;
    this.selectedId = target;
    return { ok: true, preview: clonePreview(preview) };
  }

  /** Applies the open preview: merges its cuts into edits.cuts, marks the finding applied, pushes one undo entry. */
  applyPreview(): MutationResult {
    if (!this.preview) return refuse("no-preview", "Preview a correction first.");
    const preview = this.preview;
    this.undoStack.push({ cutsBefore: cloneCuts(this.cuts), findingId: preview.findingId });
    this.cuts = mergeCuts([...this.cuts, ...preview.proposedCuts]);
    const entry = this.stored(preview.findingId);
    if (entry) entry.status = "applied";
    this.preview = null;
    return ok();
  }

  /**
   * Pops the most recent apply: restores the exact cuts from before it, reopens the finding if it
   * is still present and applied, clears any open preview. No redo; an undone correction is
   * discarded. Dismiss/restore/rescan never touch the undo stack.
   */
  undo(): MutationResult {
    const entry = this.undoStack.pop();
    if (!entry) return refuse("nothing-to-undo", "There is no applied correction to undo.");
    this.cuts = cloneCuts(entry.cutsBefore);
    const finding = this.stored(entry.findingId);
    if (finding && finding.status === "applied") finding.status = "open";
    this.preview = null;
    return ok();
  }

  /** Marks an open finding dismissed, clearing its preview and selection if they point at it. Idempotent on a dismissed finding. */
  dismiss(id: string): MutationResult {
    const entry = this.stored(id);
    if (!entry) return refuse("unknown-finding", `No finding "${id}" in the latest scan.`);
    if (entry.status === "applied") return refuse("not-open", "Undo the applied correction before dismissing this finding.");
    if (entry.status === "dismissed") return ok();
    entry.status = "dismissed";
    if (this.preview?.findingId === id) this.preview = null;
    if (this.selectedId === id) this.selectedId = null;
    return ok();
  }

  /** Reopens a dismissed finding without selecting or previewing it. Idempotent on an open or applied finding. */
  restoreFinding(id: string): MutationResult {
    const entry = this.stored(id);
    if (!entry) return refuse("unknown-finding", `No finding "${id}" in the latest scan.`);
    if (entry.status === "dismissed") entry.status = "open";
    return ok();
  }

  /**
   * Brings in a new set of findings. Dismissals and applied marks persist for findings still
   * present (their data is replaced by the rescan input); new findings open, vanished ones drop.
   * Edits and the undo stack are untouched. A revision change invalidates any open preview; a
   * same-revision rescan keeps a preview whose finding survives open.
   */
  rescan(findings: readonly JourneyFinding[], revision: unknown): MutationResult {
    if (!this.scanned) return refuse("not-scanned", "Scan before rescanning.");
    const problem = findingsProblem(findings);
    if (problem) return refuse("invalid-findings", problem);
    const previous = new Map(this.findings.map((entry) => [entry.finding.id, entry]));
    this.findings = findings.map((finding) => {
      const before = previous.get(finding.id);
      return { finding: structuredClone(finding), status: before ? before.status : ("open" as FindingStatus) };
    });
    this.scanCount += 1;
    const revisionChanged = revision !== this.revision;
    this.revision = revision;
    if (this.preview) {
      const entry = this.stored(this.preview.findingId);
      if (revisionChanged || !entry || entry.status !== "open") this.preview = null;
    }
    if (this.selectedId !== null) {
      const entry = this.stored(this.selectedId);
      if (!entry || entry.status !== "open") this.selectedId = null;
    }
    return ok();
  }

  /** A deep copy of the current state; mutating it never affects the journey. */
  snapshot(): JourneySnapshot {
    const findings = this.findings.map((entry) => ({ ...structuredClone(entry.finding), status: entry.status }));
    const summary = { open: 0, dismissed: 0, applied: 0 };
    for (const entry of this.findings) summary[entry.status] += 1;
    return {
      phase: this.phase(),
      revision: this.revision,
      scanCount: this.scanCount,
      selectedId: this.selectedId,
      findings,
      edits: { cuts: cloneCuts(this.cuts) },
      preview: this.preview ? clonePreview(this.preview) : null,
      canUndo: this.undoStack.length > 0,
      summary,
    };
  }
}
