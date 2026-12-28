// Mock-mode scan -> review -> correction -> undo -> rescan journey as a pure state machine.

export const JOURNEY_GAP_KEEP_SECONDS = 0.3;

export type FindingStatus = "open" | "dismissed" | "applied";
export type JourneyPhase = "idle" | "reviewing" | "previewing" | "corrected";

export interface JourneyFinding {
  id: string;
  category: string;
  interval: { startSeconds: number; endSeconds: number };
  severity?: string;
  [extra: string]: unknown;
}

export type JourneyFindingState = JourneyFinding & { status: FindingStatus };
export interface Cut { start: number; end: number }
export interface CorrectionPreview {
  findingId: string;
  kind: "trim-gap" | "cut-passage";
  proposedCuts: Cut[];
  resultingCutSeconds: number;
}

export interface JourneySnapshot {
  phase: JourneyPhase;
  revision: string | number | null;
  scanCount: number;
  selectedId: string | null;
  findings: JourneyFindingState[];
  edits: { cuts: Cut[] };
  preview: CorrectionPreview | null;
  canUndo: boolean;
  summary: { open: number; dismissed: number; applied: number };
}

export type Refusal = { ok: false; reason: string; guidance: string };
export type Ok = { ok: true };
export type PreviewResult = { ok: true; preview: CorrectionPreview } | Refusal;

type Revision = string | number | null;

const GAP_CATEGORIES = new Set(["silence", "gap", "long-gap"]);
const REPEAT_CATEGORIES = new Set(["repeated-phrase", "repetition"]);

function refuse(reason: string, guidance: string): Refusal {
  return { ok: false, reason, guidance };
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function validFindings(findings: unknown): findings is JourneyFinding[] {
  if (!Array.isArray(findings)) return false;
  const seen = new Set<string>();
  for (const f of findings) {
    if (!f || typeof f !== "object") return false;
    const { id, interval } = f as JourneyFinding;
    if (typeof id !== "string" || id === "" || seen.has(id)) return false;
    seen.add(id);
    if (!interval || typeof interval !== "object") return false;
    const { startSeconds: s, endSeconds: e } = interval;
    if (typeof s !== "number" || typeof e !== "number" || !Number.isFinite(s) || !Number.isFinite(e)) return false;
    if (!(s >= 0 && s < e)) return false;
  }
  return true;
}

function mergeCuts(cuts: Cut[]): Cut[] {
  const sorted = cuts.map((c) => ({ start: c.start, end: c.end })).sort((a, b) => a.start - b.start || a.end - b.end);
  const out: Cut[] = [];
  for (const c of sorted) {
    const last = out[out.length - 1];
    if (last && c.start <= last.end) last.end = Math.max(last.end, c.end);
    else out.push(c);
  }
  return out;
}

export class ReviewJourney {
  private scanned = false;
  private revision: Revision = null;
  private scanCount = 0;
  private selectedId: string | null = null;
  private findings: JourneyFindingState[] = [];
  private cuts: Cut[] = [];
  private preview: CorrectionPreview | null = null;
  private undoStack: { findingId: string; cutsBefore: Cut[] }[] = [];

  private phase(): JourneyPhase {
    if (!this.scanned) return "idle";
    if (this.preview) return "previewing";
    return this.findings.some((f) => f.status === "applied") ? "corrected" : "reviewing";
  }

  private find(id: string): JourneyFindingState | undefined {
    return this.findings.find((f) => f.id === id);
  }

  snapshot(): JourneySnapshot {
    const summary = { open: 0, dismissed: 0, applied: 0 };
    for (const f of this.findings) summary[f.status]++;
    return clone({
      phase: this.phase(),
      revision: this.revision,
      scanCount: this.scanCount,
      selectedId: this.selectedId,
      findings: this.findings,
      edits: { cuts: this.cuts },
      preview: this.preview,
      canUndo: this.undoStack.length > 0,
      summary,
    });
  }

  scan(findings: JourneyFinding[], revision: Revision): Ok | Refusal {
    if (this.scanned) return refuse("already-scanned", "This recording was already scanned. Use rescan to scan it again.");
    if (!validFindings(findings)) return refuse("invalid-findings", "Findings need unique non-empty ids and finite times with 0 <= start < end.");
    this.scanned = true;
    this.scanCount = 1;
    this.revision = revision;
    this.findings = clone(findings).map((f) => ({ ...f, status: "open" as const }));
    return { ok: true };
  }

  select(id: string): Ok | Refusal {
    const f = this.find(id);
    if (!f) return refuse("unknown-finding", "No finding has that id.");
    if (f.status !== "open") return refuse("not-open", "Only open findings can be selected. Restore or undo it first.");
    this.selectedId = id;
    return { ok: true };
  }

  previewCorrection(id?: string): PreviewResult {
    const target = id ?? this.selectedId;
    if (target === null || target === undefined) return refuse("no-selection", "Select a finding to preview its correction.");
    const f = this.find(target);
    if (!f) return refuse("unknown-finding", "No finding has that id.");
    if (f.status !== "open") return refuse("not-open", "Restore a dismissed finding, or undo an applied one, before previewing it.");
    const { startSeconds: s, endSeconds: e } = f.interval;
    let preview: CorrectionPreview;
    if (GAP_CATEGORIES.has(f.category)) {
      if (e - s <= JOURNEY_GAP_KEEP_SECONDS) return refuse("nothing-to-trim", "This gap is already short enough to keep as is.");
      preview = {
        findingId: f.id,
        kind: "trim-gap",
        proposedCuts: [{ start: s + JOURNEY_GAP_KEEP_SECONDS / 2, end: e - JOURNEY_GAP_KEEP_SECONDS / 2 }],
        resultingCutSeconds: (e - s) - JOURNEY_GAP_KEEP_SECONDS,
      };
    } else if (REPEAT_CATEGORIES.has(f.category)) {
      preview = { findingId: f.id, kind: "cut-passage", proposedCuts: [{ start: s, end: e }], resultingCutSeconds: e - s };
    } else {
      return refuse("needs-fresh-audio", "This can't be fixed by editing. Re-record this section.");
    }
    this.preview = preview;
    this.selectedId = f.id;
    return { ok: true, preview: clone(preview) };
  }

  applyPreview(): Ok | Refusal {
    if (!this.preview) return refuse("no-preview", "Preview a correction before applying it.");
    const p = this.preview;
    this.undoStack.push({ findingId: p.findingId, cutsBefore: clone(this.cuts) });
    this.cuts = mergeCuts([...this.cuts, ...p.proposedCuts]);
    const f = this.find(p.findingId);
    if (f) f.status = "applied";
    this.preview = null;
    return { ok: true };
  }

  undo(): Ok | Refusal {
    const entry = this.undoStack.pop();
    if (!entry) return refuse("nothing-to-undo", "There is no correction to undo.");
    this.cuts = entry.cutsBefore;
    const f = this.find(entry.findingId);
    if (f && f.status === "applied") f.status = "open";
    this.preview = null;
    return { ok: true };
  }

  dismiss(id: string): Ok | Refusal {
    const f = this.find(id);
    if (!f) return refuse("unknown-finding", "No finding has that id.");
    if (f.status === "dismissed") return { ok: true };
    if (f.status === "applied") return refuse("not-open", "Undo the correction before dismissing this finding.");
    f.status = "dismissed";
    if (this.preview?.findingId === id) this.preview = null;
    if (this.selectedId === id) this.selectedId = null;
    return { ok: true };
  }

  restoreFinding(id: string): Ok | Refusal {
    const f = this.find(id);
    if (!f) return refuse("unknown-finding", "No finding has that id.");
    if (f.status === "dismissed") f.status = "open";
    return { ok: true };
  }

  rescan(findings: JourneyFinding[], revision: Revision): Ok | Refusal {
    if (!this.scanned) return refuse("not-scanned", "Scan the recording before rescanning.");
    if (!validFindings(findings)) return refuse("invalid-findings", "Findings need unique non-empty ids and finite times with 0 <= start < end.");
    const previous = new Map(this.findings.map((f) => [f.id, f.status]));
    this.findings = clone(findings).map((f) => ({ ...f, status: previous.get(f.id) ?? ("open" as const) }));
    const open = (id: string | null | undefined) => !!id && this.find(id)?.status === "open";
    if (this.preview && (revision !== this.revision || !open(this.preview.findingId))) this.preview = null;
    if (this.selectedId !== null && !open(this.selectedId)) this.selectedId = null;
    this.revision = revision;
    this.scanCount++;
    return { ok: true };
  }
}
