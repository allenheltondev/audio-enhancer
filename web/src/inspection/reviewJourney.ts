// The mock-mode review journey — scan -> review -> correction -> undo -> rescan — as a pure state
// machine: no React, no DOM, no I/O. Unit tested in reviewJourney.test.ts. Run it with
// `npm run test -- inspection` in web/ (or `npx vitest run src/inspection`); `npm run verify`
// typechecks, tests and builds everything.
//
// Findings keep the exact input order of the most recent successful scan/rescan; no mutation ever
// re-sorts them. The phase is derived, never stored: "idle" before the first scan, then
// "previewing" while a preview is open, else "corrected" while any finding is applied, else
// "reviewing". Every refusal returns {ok:false, reason, guidance} and changes no state at all.
//
// Undo is an unbounded LIFO stack with one entry per successful applyPreview, holding the exact
// cuts from immediately before that apply and the finding it marked. Dismiss, restore and rescan
// never touch the stack, so an undo after a rescan still restores the pre-apply cuts, reopening
// the finding if it survived. There is no redo.

/** What a trim-gap preview keeps of a gap: 0.3 s total, 0.15 s at each side. */
export const JOURNEY_GAP_KEEP_SECONDS = 0.3;

/** A scan revision: opaque to the journey, compared with strict inequality, stored as given. */
export type Revision = string | number | null;

/** A finding as scan/rescan take it. Extra fields are carried through to the snapshot unchanged. */
export interface Finding {
  id: string;
  category: string;
  interval: { startSeconds: number; endSeconds: number };
  severity?: string;
  [extra: string]: unknown;
}

export type FindingStatus = "open" | "dismissed" | "applied";

/** A finding in a snapshot: the carried-through finding plus its status. */
export type SnapshotFinding = Finding & { status: FindingStatus };

export type PreviewKind = "trim-gap" | "cut-passage";

/** A proposed correction. proposedCuts are {start, end} ranges of the original audio, in seconds. */
export interface CorrectionPreview {
  findingId: string;
  kind: PreviewKind;
  proposedCuts: { start: number; end: number }[];
  resultingCutSeconds: number;
}

export interface JourneyOk {
  ok: true;
  /** Present on a successful previewCorrection. */
  preview?: CorrectionPreview;
}

export interface JourneyRefusal {
  ok: false;
  reason: string;
  guidance: string;
}

export type JourneyResult = JourneyOk | JourneyRefusal;

export type JourneyPhase = "idle" | "reviewing" | "previewing" | "corrected";

export interface JourneySnapshot {
  phase: JourneyPhase;
  revision: Revision;
  scanCount: number;
  selectedId: string | null;
  findings: SnapshotFinding[];
  edits: { cuts: { start: number; end: number }[] };
  preview: CorrectionPreview | null;
  canUndo: boolean;
  summary: { open: number; dismissed: number; applied: number };
}

/** Deep copy for plain JSON-ish values; anything else (a function, say) is kept by reference. */
function deepCopy<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => deepCopy(item)) as T;
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = deepCopy(item);
    return out as T;
  }
  return value;
}

/** Why a findings list is invalid, or null when it is fine: unique non-empty ids, finite 0 <= start < end. */
function invalidFindings(findings: readonly Finding[]): string | null {
  if (!Array.isArray(findings)) return "Findings must be an array.";
  const ids = new Set<string>();
  for (const finding of findings) {
    if (finding === null || typeof finding !== "object") return "Every finding must be an object.";
    if (typeof finding.id !== "string" || finding.id.length === 0) return "Every finding needs a non-empty id.";
    if (ids.has(finding.id)) return `Duplicate finding id ${finding.id}.`;
    ids.add(finding.id);
    const interval = finding.interval;
    if (interval === null || typeof interval !== "object") return `Finding ${finding.id} needs an interval.`;
    const { startSeconds, endSeconds } = interval;
    if (typeof startSeconds !== "number" || typeof endSeconds !== "number" || !Number.isFinite(startSeconds) || !Number.isFinite(endSeconds)) {
      return `Finding ${finding.id} needs finite startSeconds and endSeconds.`;
    }
    if (!(0 <= startSeconds && startSeconds < endSeconds)) return `Finding ${finding.id} needs 0 <= startSeconds < endSeconds.`;
  }
  return null;
}

/**
 * Cuts sorted by start with overlapping or touching cuts merged into one, so consecutive cuts
 * always satisfy next.start > prev.end.
 */
function mergeCuts(cuts: readonly { start: number; end: number }[]): { start: number; end: number }[] {
  const sorted = cuts.map((cut) => ({ start: cut.start, end: cut.end })).sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: { start: number; end: number }[] = [];
  for (const cut of sorted) {
    const previous = merged[merged.length - 1];
    if (previous && cut.start <= previous.end) {
      if (cut.end > previous.end) previous.end = cut.end;
    } else {
      merged.push(cut);
    }
  }
  return merged;
}

/** One undo entry: the exact cuts before an apply, and the finding that apply marked. */
interface UndoEntry {
  cuts: { start: number; end: number }[];
  findingId: string;
}

interface StoredFinding {
  data: Finding;
  status: FindingStatus;
}

export class ReviewJourney {
  private findings: StoredFinding[] = [];
  private revision: Revision = null;
  private scanCount = 0;
  private selectedId: string | null = null;
  private cuts: { start: number; end: number }[] = [];
  private preview: CorrectionPreview | null = null;
  private undoStack: UndoEntry[] = [];

  private refusal(reason: string, guidance: string): JourneyRefusal {
    return { ok: false, reason, guidance };
  }

  private find(id: string): StoredFinding | undefined {
    return this.findings.find((finding) => finding.data.id === id);
  }

  private phase(): JourneyPhase {
    if (this.scanCount === 0) return "idle";
    if (this.preview) return "previewing";
    if (this.findings.some((finding) => finding.status === "applied")) return "corrected";
    return "reviewing";
  }

  /** The first scan. Later calls refuse with "already-scanned"; use rescan for new findings. */
  scan(findings: readonly Finding[], revision: Revision): JourneyResult {
    if (this.scanCount > 0) return this.refusal("already-scanned", "This journey already scanned; use rescan to load new findings.");
    const invalid = invalidFindings(findings);
    if (invalid) return this.refusal("invalid-findings", invalid);
    this.findings = findings.map((finding) => ({ data: deepCopy(finding), status: "open" as FindingStatus }));
    this.revision = revision;
    this.scanCount = 1;
    return { ok: true };
  }

  /** New findings on an already-scanned journey. Statuses persist by id; edits and undo are untouched. */
  rescan(findings: readonly Finding[], revision: Revision): JourneyResult {
    if (this.scanCount === 0) return this.refusal("not-scanned", "Scan before rescanning.");
    const invalid = invalidFindings(findings);
    if (invalid) return this.refusal("invalid-findings", invalid);
    const previousRevision = this.revision;
    this.findings = findings.map((finding) => {
      const existing = this.find(finding.id);
      return { data: deepCopy(finding), status: existing ? existing.status : ("open" as FindingStatus) };
    });
    this.scanCount += 1;
    this.revision = revision;
    if (this.preview) {
      const survived = this.find(this.preview.findingId);
      if (revision !== previousRevision || !survived || survived.status !== "open") this.preview = null;
    }
    if (this.selectedId !== null) {
      const selected = this.find(this.selectedId);
      if (!selected || selected.status !== "open") this.selectedId = null;
    }
    return { ok: true };
  }

  /** Selects an open finding. Creates no preview and does not change the phase. */
  select(id: string): JourneyResult {
    const finding = this.find(id);
    if (!finding) return this.refusal("unknown-finding", `No finding with id ${id}.`);
    if (finding.status !== "open") return this.refusal("not-open", `Finding ${id} is ${finding.status}; only open findings can be selected.`);
    this.selectedId = id;
    return { ok: true };
  }

  /**
   * Previews a correction for a finding (the selection by default). Never mutates the edits; a
   * refusal leaves any surviving preview, the selection and the edits untouched.
   */
  previewCorrection(id?: string): JourneyResult {
    const targetId = id ?? this.selectedId;
    if (targetId === null || targetId === undefined) return this.refusal("no-selection", "Select a finding first, or pass its id.");
    const finding = this.find(targetId);
    if (!finding) return this.refusal("unknown-finding", `No finding with id ${targetId}.`);
    if (finding.status !== "open") {
      return this.refusal("not-open", `Finding ${targetId} is ${finding.status}; restore a dismissed finding, or undo an applied one, first.`);
    }
    const { startSeconds, endSeconds } = finding.data.interval;
    const category = finding.data.category;
    let preview: CorrectionPreview;
    if (category === "silence" || category === "gap" || category === "long-gap") {
      const duration = endSeconds - startSeconds;
      if (duration <= JOURNEY_GAP_KEEP_SECONDS) {
        return this.refusal("nothing-to-trim", `Finding ${targetId} is ${duration} s long; a gap of ${JOURNEY_GAP_KEEP_SECONDS} s or less is kept as is.`);
      }
      const side = JOURNEY_GAP_KEEP_SECONDS / 2;
      preview = {
        findingId: targetId,
        kind: "trim-gap",
        proposedCuts: [{ start: startSeconds + side, end: endSeconds - side }],
        resultingCutSeconds: duration - JOURNEY_GAP_KEEP_SECONDS,
      };
    } else if (category === "repeated-phrase" || category === "repetition") {
      preview = {
        findingId: targetId,
        kind: "cut-passage",
        proposedCuts: [{ start: startSeconds, end: endSeconds }],
        resultingCutSeconds: endSeconds - startSeconds,
      };
    } else {
      return this.refusal("needs-fresh-audio", `Finding ${targetId} (${category}) needs fresh audio: re-record the passage; no edit can fix it.`);
    }
    this.preview = preview;
    this.selectedId = targetId;
    return { ok: true, preview: deepCopy(preview) };
  }

  /** Applies the open preview: merges its cuts into the edits, marks the finding applied, pushes one undo entry. */
  applyPreview(): JourneyResult {
    if (!this.preview) return this.refusal("no-preview", "Preview a correction first.");
    const preview = this.preview;
    this.undoStack.push({ cuts: deepCopy(this.cuts), findingId: preview.findingId });
    this.cuts = mergeCuts([...this.cuts, ...preview.proposedCuts]);
    const finding = this.find(preview.findingId);
    if (finding) finding.status = "applied";
    this.preview = null;
    return { ok: true };
  }

  /**
   * Pops the most recent apply: restores the exact cuts from before it, reopens its finding if it
   * is still present and applied, and clears any open preview. No redo.
   */
  undo(): JourneyResult {
    if (this.undoStack.length === 0) return this.refusal("nothing-to-undo", "No correction has been applied.");
    const entry = this.undoStack.pop()!;
    this.cuts = deepCopy(entry.cuts);
    const finding = this.find(entry.findingId);
    if (finding && finding.status === "applied") finding.status = "open";
    this.preview = null;
    return { ok: true };
  }

  /** Dismisses an open finding, clearing its preview and selection if they point at it. */
  dismiss(id: string): JourneyResult {
    const finding = this.find(id);
    if (!finding) return this.refusal("unknown-finding", `No finding with id ${id}.`);
    if (finding.status === "applied") return this.refusal("not-open", `Finding ${id} is applied; undo the correction first.`);
    if (finding.status === "dismissed") return { ok: true };
    finding.status = "dismissed";
    if (this.preview && this.preview.findingId === id) this.preview = null;
    if (this.selectedId === id) this.selectedId = null;
    return { ok: true };
  }

  /** Reopens a dismissed finding, without selecting or previewing it. Open and applied findings are a no-op. */
  restoreFinding(id: string): JourneyResult {
    const finding = this.find(id);
    if (!finding) return this.refusal("unknown-finding", `No finding with id ${id}.`);
    if (finding.status === "dismissed") finding.status = "open";
    return { ok: true };
  }

  /** A deep copy of the current state; mutating it never affects the journey. */
  snapshot(): JourneySnapshot {
    const summary = { open: 0, dismissed: 0, applied: 0 };
    for (const finding of this.findings) summary[finding.status] += 1;
    return {
      phase: this.phase(),
      revision: this.revision,
      scanCount: this.scanCount,
      selectedId: this.selectedId,
      findings: this.findings.map((finding) => ({ ...deepCopy(finding.data), status: finding.status })),
      edits: { cuts: deepCopy(this.cuts) },
      preview: this.preview ? deepCopy(this.preview) : null,
      canUndo: this.undoStack.length > 0,
      summary,
    };
  }
}
