// The mock-mode scan -> review -> correction -> undo -> rescan journey as a pure state machine.
// No React, no DOM, no I/O. Unit tested in reviewJourney.test.ts.
//
// Verify: cd web && npx vitest run src/inspection/reviewJourney.test.ts
// (or the whole web gate: cd web && npm run verify)
//
// Findings are {id, category, interval:{startSeconds,endSeconds}, severity?}; extra fields and
// severity are carried through to the snapshot unchanged. Mutations return {ok:true} or
// {ok:false, reason, guidance} and never throw for the refusals below; a refused mutation
// changes no state at all. snapshot() is a deep copy: mutating it, the findings array passed
// to scan/rescan, or a returned preview never affects the journey.
//
// Findings order is pinned: snapshot().findings is always in the exact input order of the most
// recent successful scan/rescan, never re-sorted. Select/preview/apply/undo/dismiss/restore
// never reorder; on rescan, vanished findings drop out and new findings appear at their input
// positions.
//
// Phase: "idle" before the first scan; otherwise "previewing" iff a preview is open, else
// "corrected" iff at least one finding is applied, else "reviewing".

/** How much of a gap a trim-gap correction keeps: 0.15 s on each side, 0.3 s total. */
export const JOURNEY_GAP_KEEP_SECONDS = 0.3;

/** One inspection finding, as scanned. Extra fields are carried through to the snapshot. */
export interface JourneyFinding {
  id: string;
  category: string;
  interval: { startSeconds: number; endSeconds: number };
  severity?: string;
  [key: string]: unknown;
}

export type FindingStatus = "open" | "dismissed" | "applied";

export interface SnapshotFinding extends JourneyFinding {
  status: FindingStatus;
}

export interface ProposedCut {
  start: number;
  end: number;
}

export interface Preview {
  findingId: string;
  kind: "trim-gap" | "cut-passage";
  proposedCuts: ProposedCut[];
  resultingCutSeconds: number;
}

export interface JourneySnapshot {
  phase: "idle" | "previewing" | "corrected" | "reviewing";
  revision: unknown;
  scanCount: number;
  selectedId: string | null;
  findings: SnapshotFinding[];
  edits: { cuts: ProposedCut[] };
  preview: Preview | null;
  canUndo: boolean;
  summary: { open: number; dismissed: number; applied: number };
}

export type MutationResult = { ok: true } | { ok: false; reason: string; guidance: string };
export type PreviewResult = { ok: true; preview: Preview } | { ok: false; reason: string; guidance: string };

interface StoredFinding {
  finding: JourneyFinding;
  status: FindingStatus;
}

interface UndoEntry {
  findingId: string;
  /** The exact edits.cuts from immediately before the apply that pushed this entry. */
  cutsBefore: ProposedCut[];
}

const GAP_CATEGORIES = new Set(["silence", "gap", "long-gap"]);
const REPETITION_CATEGORIES = new Set(["repeated-phrase", "repetition"]);
/** Each side of a gap a trim keeps: half of JOURNEY_GAP_KEEP_SECONDS. */
const GAP_KEEP_EACH_SIDE = JOURNEY_GAP_KEEP_SECONDS / 2;

function refuse(reason: string, guidance: string): { ok: false; reason: string; guidance: string } {
  return { ok: false, reason, guidance };
}

/** Findings need unique non-empty ids and finite 0 <= startSeconds < endSeconds. */
function findingsProblem(findings: readonly JourneyFinding[]): string | null {
  const ids = new Set<string>();
  for (const finding of findings) {
    if (typeof finding.id !== "string" || finding.id.length === 0) return "every finding needs a non-empty id";
    if (ids.has(finding.id)) return `duplicate finding id ${finding.id}`;
    ids.add(finding.id);
    const { startSeconds, endSeconds } = finding.interval;
    if (!Number.isFinite(startSeconds) || !Number.isFinite(endSeconds)) return `finding ${finding.id} has non-finite times`;
    if (!(0 <= startSeconds && startSeconds < endSeconds)) return `finding ${finding.id} needs 0 <= startSeconds < endSeconds`;
  }
  return null;
}

/** Deep copy of a finding, so the journey never aliases the caller's objects. */
function copyFinding(finding: JourneyFinding): JourneyFinding {
  return { ...finding, interval: { ...finding.interval } };
}

function copyPreview(preview: Preview): Preview {
  return { ...preview, proposedCuts: preview.proposedCuts.map((cut) => ({ ...cut })) };
}

/**
 * Merges cuts into a sorted list where overlapping or touching cuts become one, so
 * consecutive cuts always satisfy next.start > prev.end.
 */
function mergeCuts(existing: readonly ProposedCut[], added: readonly ProposedCut[]): ProposedCut[] {
  const all = [...existing.map((cut) => ({ ...cut })), ...added.map((cut) => ({ ...cut }))]
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: ProposedCut[] = [];
  for (const cut of all) {
    const previous = merged[merged.length - 1];
    if (previous && cut.start <= previous.end) {
      previous.end = Math.max(previous.end, cut.end);
    } else {
      merged.push({ ...cut });
    }
  }
  return merged;
}

export class ReviewJourney {
  private scanned = false;
  private revision: unknown = null;
  private scanCount = 0;
  private selectedId: string | null = null;
  private findings: StoredFinding[] = [];
  private cuts: ProposedCut[] = [];
  private preview: Preview | null = null;
  private undoStack: UndoEntry[] = [];

  private find(id: string): StoredFinding | undefined {
    return this.findings.find((stored) => stored.finding.id === id);
  }

  private computePhase(): JourneySnapshot["phase"] {
    if (!this.scanned) return "idle";
    if (this.preview !== null) return "previewing";
    if (this.findings.some((stored) => stored.status === "applied")) return "corrected";
    return "reviewing";
  }

  /** First scan only; later calls refuse with "already-scanned". */
  scan(findings: readonly JourneyFinding[], revision: unknown): MutationResult {
    if (this.scanned) return refuse("already-scanned", "This journey has already scanned; use rescan for new findings.");
    const problem = findingsProblem(findings);
    if (problem) return refuse("invalid-findings", problem);
    this.scanned = true;
    this.revision = revision;
    this.scanCount = 1;
    this.findings = findings.map((finding) => ({ finding: copyFinding(finding), status: "open" as FindingStatus }));
    return { ok: true };
  }

  /** Selects an open finding. Sets selectedId only: no preview, no phase change. */
  select(id: string): MutationResult {
    const stored = this.find(id);
    if (!stored) return refuse("unknown-finding", `No finding with id ${id}.`);
    if (stored.status !== "open") return refuse("not-open", `Finding ${id} is ${stored.status}; only open findings can be selected.`);
    this.selectedId = id;
    return { ok: true };
  }

  /**
   * Opens a correction preview for a finding (default: the selection). Never mutates edits.
   * A refused preview leaves any surviving preview, the selection and the edits untouched.
   */
  previewCorrection(id?: string): PreviewResult {
    const targetId = id ?? this.selectedId;
    if (targetId === null) return refuse("no-selection", "Select a finding first, or pass an id to previewCorrection.");
    const stored = this.find(targetId);
    if (!stored) return refuse("unknown-finding", `No finding with id ${targetId}.`);
    if (stored.status !== "open") {
      return refuse("not-open", `Finding ${targetId} is ${stored.status}; restore a dismissed finding, or undo an applied one, first.`);
    }
    const { startSeconds, endSeconds } = stored.finding.interval;
    const category = stored.finding.category;
    let preview: Preview;
    if (GAP_CATEGORIES.has(category)) {
      const duration = endSeconds - startSeconds;
      if (duration <= JOURNEY_GAP_KEEP_SECONDS) {
        return refuse("nothing-to-trim", `Finding ${targetId} is ${duration}s long; a gap of ${JOURNEY_GAP_KEEP_SECONDS}s or less is already tight enough to keep.`);
      }
      preview = {
        findingId: targetId,
        kind: "trim-gap",
        proposedCuts: [{ start: startSeconds + GAP_KEEP_EACH_SIDE, end: endSeconds - GAP_KEEP_EACH_SIDE }],
        resultingCutSeconds: duration - JOURNEY_GAP_KEEP_SECONDS,
      };
    } else if (REPETITION_CATEGORIES.has(category)) {
      preview = {
        findingId: targetId,
        kind: "cut-passage",
        proposedCuts: [{ start: startSeconds, end: endSeconds }],
        resultingCutSeconds: endSeconds - startSeconds,
      };
    } else {
      return refuse("needs-fresh-audio", `Finding ${targetId} is a ${category}, which a cut cannot fix; re-record that passage.`);
    }
    this.preview = preview;
    this.selectedId = targetId;
    return { ok: true, preview: copyPreview(preview) };
  }

  /** Applies the open preview: merges its cuts into edits.cuts and marks the finding applied. */
  applyPreview(): MutationResult {
    if (this.preview === null) return refuse("no-preview", "Open a correction preview first.");
    const preview = this.preview;
    this.undoStack.push({ findingId: preview.findingId, cutsBefore: this.cuts.map((cut) => ({ ...cut })) });
    this.cuts = mergeCuts(this.cuts, preview.proposedCuts);
    const stored = this.find(preview.findingId);
    if (stored) stored.status = "applied";
    this.preview = null;
    return { ok: true };
  }

  /**
   * Pops the most recent apply: restores the exact edits.cuts from before it, reopens that
   * finding (if still present and applied), clears any open preview. No redo: an undone
   * correction is discarded. Dismiss/restore/rescan never touch the undo stack.
   */
  undo(): MutationResult {
    const entry = this.undoStack.pop();
    if (!entry) return refuse("nothing-to-undo", "There is no applied correction to undo.");
    this.cuts = entry.cutsBefore.map((cut) => ({ ...cut }));
    const stored = this.find(entry.findingId);
    if (stored && stored.status === "applied") stored.status = "open";
    this.preview = null;
    return { ok: true };
  }

  /** Dismisses an open finding, clearing its preview and selection if they point at it. */
  dismiss(id: string): MutationResult {
    const stored = this.find(id);
    if (!stored) return refuse("unknown-finding", `No finding with id ${id}.`);
    if (stored.status === "applied") return refuse("not-open", `Finding ${id} is applied; undo the correction first.`);
    if (stored.status === "dismissed") return { ok: true };
    stored.status = "dismissed";
    if (this.preview?.findingId === id) this.preview = null;
    if (this.selectedId === id) this.selectedId = null;
    return { ok: true };
  }

  /** Reopens a dismissed finding. Restoring an open or applied finding is a no-op. */
  restoreFinding(id: string): MutationResult {
    const stored = this.find(id);
    if (!stored) return refuse("unknown-finding", `No finding with id ${id}.`);
    if (stored.status === "dismissed") stored.status = "open";
    return { ok: true };
  }

  /**
   * Rescans with new findings. Dismissals and applied marks persist for findings still present
   * (their stored data is replaced by the rescan input); new findings open, vanished ones drop.
   * Edits and the undo stack are untouched. A revision change invalidates any open preview; a
   * same-revision rescan keeps a preview whose finding survives open.
   */
  rescan(findings: readonly JourneyFinding[], revision: unknown): MutationResult {
    if (!this.scanned) return refuse("not-scanned", "Scan before rescanning.");
    const problem = findingsProblem(findings);
    if (problem) return refuse("invalid-findings", problem);
    const previous = new Map(this.findings.map((stored) => [stored.finding.id, stored]));
    this.findings = findings.map((finding) => {
      const prior = previous.get(finding.id);
      return { finding: copyFinding(finding), status: prior ? prior.status : ("open" as FindingStatus) };
    });
    this.scanCount += 1;
    const revisionChanged = revision !== this.revision;
    this.revision = revision;
    if (revisionChanged) {
      this.preview = null;
    } else if (this.preview !== null) {
      const previewed = this.find(this.preview.findingId);
      if (!previewed || previewed.status !== "open") this.preview = null;
    }
    if (this.selectedId !== null) {
      const selected = this.find(this.selectedId);
      if (!selected || selected.status !== "open") this.selectedId = null;
    }
    return { ok: true };
  }

  /** A deep copy of the journey's state; mutating it never affects the journey. */
  snapshot(): JourneySnapshot {
    const findings = this.findings.map((stored) => ({ ...copyFinding(stored.finding), status: stored.status }));
    const summary = { open: 0, dismissed: 0, applied: 0 };
    for (const stored of this.findings) summary[stored.status] += 1;
    return {
      phase: this.computePhase(),
      revision: this.revision,
      scanCount: this.scanCount,
      selectedId: this.selectedId,
      findings,
      edits: { cuts: this.cuts.map((cut) => ({ ...cut })) },
      preview: this.preview === null ? null : copyPreview(this.preview),
      canUndo: this.undoStack.length > 0,
      summary,
    };
  }
}
