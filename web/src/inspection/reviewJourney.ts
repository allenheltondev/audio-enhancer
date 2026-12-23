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
export interface Cut {
  start: number;
  end: number;
}
export interface CorrectionPreview {
  findingId: string;
  kind: "trim-gap" | "cut-passage";
  proposedCuts: Cut[];
  resultingCutSeconds: number;
}
export interface JourneySnapshot {
  phase: JourneyPhase;
  revision: unknown;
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
export type MutationResult = Ok | Refusal;
export type PreviewResult = { ok: true; preview: CorrectionPreview } | Refusal;

const GAP_CATEGORIES = new Set(["silence", "gap", "long-gap"]);
const CUT_CATEGORIES = new Set(["repeated-phrase", "repetition"]);

const clone = <T>(v: T): T => structuredClone(v);
const refuse = (reason: string, guidance: string): Refusal => ({ ok: false, reason, guidance });

function validate(findings: unknown): Refusal | null {
  const bad = (why: string) =>
    refuse("invalid-findings", `${why} Findings need unique non-empty ids and 0 <= startSeconds < endSeconds.`);
  if (!Array.isArray(findings)) return bad("Findings must be an array.");
  const seen = new Set<string>();
  for (const f of findings) {
    if (!f || typeof f !== "object") return bad("Each finding must be an object.");
    if (typeof f.id !== "string" || f.id === "") return bad("A finding has an empty or missing id.");
    if (seen.has(f.id)) return bad(`Duplicate finding id "${f.id}".`);
    seen.add(f.id);
    const iv = f.interval;
    if (
      !iv ||
      typeof iv.startSeconds !== "number" ||
      typeof iv.endSeconds !== "number" ||
      !Number.isFinite(iv.startSeconds) ||
      !Number.isFinite(iv.endSeconds) ||
      iv.startSeconds < 0 ||
      iv.startSeconds >= iv.endSeconds
    ) {
      return bad(`Finding "${f.id}" has an invalid interval.`);
    }
  }
  return null;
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
  private findings: JourneyFindingState[] = [];
  private revision: unknown = null;
  private scanCount = 0;
  private selectedId: string | null = null;
  private cuts: Cut[] = [];
  private preview: CorrectionPreview | null = null;
  private undoStack: { cuts: Cut[]; findingId: string }[] = [];

  private find(id: string) {
    return this.findings.find((f) => f.id === id);
  }

  private phase(): JourneyPhase {
    if (this.scanCount === 0) return "idle";
    if (this.preview) return "previewing";
    return this.findings.some((f) => f.status === "applied") ? "corrected" : "reviewing";
  }

  scan(findings: JourneyFinding[], revision: unknown): MutationResult {
    if (this.scanCount > 0) {
      return refuse("already-scanned", "A scan was already done. Use rescan to refresh the findings.");
    }
    const invalid = validate(findings);
    if (invalid) return invalid;
    this.findings = clone(findings).map((f) => ({ ...f, status: "open" as const }));
    this.revision = clone(revision);
    this.scanCount = 1;
    return { ok: true };
  }

  rescan(findings: JourneyFinding[], revision: unknown): MutationResult {
    if (this.scanCount === 0) return refuse("not-scanned", "Run the first scan before rescanning.");
    const invalid = validate(findings);
    if (invalid) return invalid;
    const old = new Map(this.findings.map((f) => [f.id, f.status]));
    this.findings = clone(findings).map((f) => ({ ...f, status: old.get(f.id) ?? ("open" as const) }));
    const revisionChanged = revision !== this.revision;
    this.revision = clone(revision);
    this.scanCount += 1;
    const open = (id: string) => this.find(id)?.status === "open";
    if (this.preview && (revisionChanged || !open(this.preview.findingId))) this.preview = null;
    if (this.selectedId !== null && !open(this.selectedId)) this.selectedId = null;
    return { ok: true };
  }

  select(id: string): MutationResult {
    const f = this.find(id);
    if (!f) return refuse("unknown-finding", `No finding with id "${id}".`);
    if (f.status !== "open") return refuse("not-open", "Only open findings can be selected. Restore or undo it first.");
    this.selectedId = id;
    return { ok: true };
  }

  previewCorrection(id?: string): PreviewResult {
    const target = id ?? this.selectedId;
    if (target === null) return refuse("no-selection", "Select a finding first, or pass a finding id.");
    const f = this.find(target);
    if (!f) return refuse("unknown-finding", `No finding with id "${target}".`);
    if (f.status !== "open") {
      return refuse("not-open", "Restore a dismissed finding, or undo an applied one, before previewing.");
    }
    const { startSeconds: s, endSeconds: e } = f.interval;
    let preview: CorrectionPreview;
    if (GAP_CATEGORIES.has(f.category)) {
      if (e - s <= JOURNEY_GAP_KEEP_SECONDS) {
        return refuse("nothing-to-trim", "This gap is already short enough; there is nothing to trim.");
      }
      const half = JOURNEY_GAP_KEEP_SECONDS / 2;
      preview = {
        findingId: f.id,
        kind: "trim-gap",
        proposedCuts: [{ start: s + half, end: e - half }],
        resultingCutSeconds: e - s - JOURNEY_GAP_KEEP_SECONDS,
      };
    } else if (CUT_CATEGORIES.has(f.category)) {
      preview = { findingId: f.id, kind: "cut-passage", proposedCuts: [{ start: s, end: e }], resultingCutSeconds: e - s };
    } else {
      return refuse("needs-fresh-audio", "This can't be fixed by editing. Re-record this part.");
    }
    this.preview = preview;
    this.selectedId = f.id;
    return { ok: true, preview: clone(preview) };
  }

  applyPreview(): MutationResult {
    if (!this.preview) return refuse("no-preview", "Preview a correction before applying it.");
    const f = this.find(this.preview.findingId);
    this.undoStack.push({ cuts: clone(this.cuts), findingId: this.preview.findingId });
    this.cuts = mergeCuts([...this.cuts, ...this.preview.proposedCuts]);
    if (f) f.status = "applied";
    this.preview = null;
    return { ok: true };
  }

  undo(): MutationResult {
    const entry = this.undoStack.pop();
    if (!entry) return refuse("nothing-to-undo", "There is no correction to undo.");
    this.cuts = entry.cuts;
    const f = this.find(entry.findingId);
    if (f && f.status === "applied") f.status = "open";
    this.preview = null;
    return { ok: true };
  }

  dismiss(id: string): MutationResult {
    const f = this.find(id);
    if (!f) return refuse("unknown-finding", `No finding with id "${id}".`);
    if (f.status === "applied") return refuse("not-open", "Undo the applied correction before dismissing.");
    if (f.status === "dismissed") return { ok: true };
    f.status = "dismissed";
    if (this.preview?.findingId === id) this.preview = null;
    if (this.selectedId === id) this.selectedId = null;
    return { ok: true };
  }

  restoreFinding(id: string): MutationResult {
    const f = this.find(id);
    if (!f) return refuse("unknown-finding", `No finding with id "${id}".`);
    if (f.status === "dismissed") f.status = "open";
    return { ok: true };
  }

  snapshot(): JourneySnapshot {
    const summary = { open: 0, dismissed: 0, applied: 0 };
    for (const f of this.findings) summary[f.status] += 1;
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
}
