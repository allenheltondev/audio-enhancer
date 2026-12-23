// Mock-mode inspection review journey as a pure state machine:
// scan -> review -> correction preview -> apply -> undo -> rescan.

export const JOURNEY_GAP_KEEP_SECONDS = 0.3;

export interface JourneyInterval { startSeconds: number; endSeconds: number }
export interface JourneyFinding {
  id: string;
  category: string;
  interval: JourneyInterval;
  severity?: string;
  [extra: string]: unknown;
}
export type FindingStatus = "open" | "dismissed" | "applied";
export type JourneyFindingView = JourneyFinding & { status: FindingStatus };
export interface Cut { start: number; end: number }
export type JourneyPhase = "idle" | "reviewing" | "previewing" | "corrected";
export interface JourneyPreview {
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
  findings: JourneyFindingView[];
  edits: { cuts: Cut[] };
  preview: JourneyPreview | null;
  canUndo: boolean;
  summary: { open: number; dismissed: number; applied: number };
}
export type JourneyRevision = string | number;
export type MutationResult = { ok: true } | { ok: false; reason: string; guidance: string };
export type PreviewResult = { ok: true; preview: JourneyPreview } | { ok: false; reason: string; guidance: string };

const GAP_CATEGORIES = ["silence", "gap", "long-gap"];
const REPEAT_CATEGORIES = ["repeated-phrase", "repetition"];
const HALF_KEEP = JOURNEY_GAP_KEEP_SECONDS / 2;

function refuse(reason: string, guidance: string): { ok: false; reason: string; guidance: string } {
  return { ok: false, reason, guidance };
}

function clone<T>(v: T): T {
  return structuredClone(v);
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

function validFindings(findings: unknown): boolean {
  if (!Array.isArray(findings)) return false;
  const ids = new Set<string>();
  for (const f of findings) {
    if (!f || typeof f !== "object") return false;
    const { id, category, interval } = f as Partial<JourneyFinding>;
    if (typeof id !== "string" || id === "" || ids.has(id)) return false;
    ids.add(id);
    if (typeof category !== "string") return false;
    if (!interval || typeof interval !== "object") return false;
    const { startSeconds: s, endSeconds: e } = interval;
    if (typeof s !== "number" || typeof e !== "number" || !Number.isFinite(s) || !Number.isFinite(e)) return false;
    if (!(s >= 0 && s < e)) return false;
  }
  return true;
}

interface Entry { finding: JourneyFinding; status: FindingStatus }
interface UndoEntry { cuts: Cut[]; findingId: string }

const INVALID_GUIDANCE =
  "Findings need unique non-empty ids and finite intervals with 0 <= startSeconds < endSeconds.";

export class ReviewJourney {
  private scanned = false;
  private revision: JourneyRevision | null = null;
  private scanCount = 0;
  private selectedId: string | null = null;
  private entries: Entry[] = [];
  private cuts: Cut[] = [];
  private preview: JourneyPreview | null = null;
  private undoStack: UndoEntry[] = [];

  private find(id: string): Entry | undefined {
    return this.entries.find((e) => e.finding.id === id);
  }

  private phase(): JourneyPhase {
    if (!this.scanned) return "idle";
    if (this.preview) return "previewing";
    return this.entries.some((e) => e.status === "applied") ? "corrected" : "reviewing";
  }

  scan(findings: JourneyFinding[], revision: JourneyRevision): MutationResult {
    if (this.scanned) return refuse("already-scanned", "A scan already ran. Use rescan to refresh the findings.");
    if (!validFindings(findings)) return refuse("invalid-findings", INVALID_GUIDANCE);
    this.scanned = true;
    this.scanCount = 1;
    this.revision = revision;
    this.entries = clone(findings).map((finding) => ({ finding, status: "open" as FindingStatus }));
    return { ok: true };
  }

  select(id: string): MutationResult {
    const e = this.find(id);
    if (!e) return refuse("unknown-finding", "No finding has that id. Pick one from the list.");
    if (e.status !== "open") return refuse("not-open", "Only open findings can be selected. Restore or undo it first.");
    this.selectedId = id;
    return { ok: true };
  }

  previewCorrection(id?: string): PreviewResult {
    const target = id ?? this.selectedId;
    if (target === null) return refuse("no-selection", "Select a finding first, or pass a finding id.");
    const e = this.find(target);
    if (!e) return refuse("unknown-finding", "No finding has that id. Pick one from the list.");
    if (e.status !== "open") {
      return refuse("not-open", "Restore a dismissed finding, or undo an applied one, before previewing it.");
    }
    const { category, interval } = e.finding;
    const duration = interval.endSeconds - interval.startSeconds;
    let preview: JourneyPreview;
    if (GAP_CATEGORIES.includes(category)) {
      if (duration <= JOURNEY_GAP_KEEP_SECONDS) {
        return refuse("nothing-to-trim", "This gap is already short enough; there is nothing to trim.");
      }
      preview = {
        findingId: target,
        kind: "trim-gap",
        proposedCuts: [{ start: interval.startSeconds + HALF_KEEP, end: interval.endSeconds - HALF_KEEP }],
        resultingCutSeconds: duration - JOURNEY_GAP_KEEP_SECONDS,
      };
    } else if (REPEAT_CATEGORIES.includes(category)) {
      preview = {
        findingId: target,
        kind: "cut-passage",
        proposedCuts: [{ start: interval.startSeconds, end: interval.endSeconds }],
        resultingCutSeconds: duration,
      };
    } else {
      return refuse("needs-fresh-audio", "This can't be fixed by cutting. Re-record this part and rescan.");
    }
    this.preview = preview;
    this.selectedId = target;
    return { ok: true, preview: clone(preview) };
  }

  applyPreview(): MutationResult {
    if (!this.preview) return refuse("no-preview", "Preview a correction before applying it.");
    const p = this.preview;
    this.undoStack.push({ cuts: clone(this.cuts), findingId: p.findingId });
    this.cuts = mergeCuts([...this.cuts, ...p.proposedCuts]);
    const e = this.find(p.findingId);
    if (e) e.status = "applied";
    this.preview = null;
    return { ok: true };
  }

  undo(): MutationResult {
    const entry = this.undoStack.pop();
    if (!entry) return refuse("nothing-to-undo", "No applied correction is left to undo.");
    this.cuts = entry.cuts;
    const e = this.find(entry.findingId);
    if (e && e.status === "applied") e.status = "open";
    this.preview = null;
    return { ok: true };
  }

  dismiss(id: string): MutationResult {
    const e = this.find(id);
    if (!e) return refuse("unknown-finding", "No finding has that id.");
    if (e.status === "dismissed") return { ok: true };
    if (e.status === "applied") return refuse("not-open", "Undo the applied correction before dismissing.");
    e.status = "dismissed";
    if (this.preview?.findingId === id) this.preview = null;
    if (this.selectedId === id) this.selectedId = null;
    return { ok: true };
  }

  restoreFinding(id: string): MutationResult {
    const e = this.find(id);
    if (!e) return refuse("unknown-finding", "No finding has that id.");
    if (e.status === "dismissed") e.status = "open";
    return { ok: true };
  }

  rescan(findings: JourneyFinding[], revision: JourneyRevision): MutationResult {
    if (!this.scanned) return refuse("not-scanned", "Run the first scan before rescanning.");
    if (!validFindings(findings)) return refuse("invalid-findings", INVALID_GUIDANCE);
    const prior = new Map(this.entries.map((e) => [e.finding.id, e.status]));
    this.entries = clone(findings).map((finding) => ({
      finding,
      status: prior.get(finding.id) ?? "open",
    }));
    if (revision !== this.revision) this.preview = null;
    this.revision = revision;
    this.scanCount += 1;
    if (this.preview) {
      const e = this.find(this.preview.findingId);
      if (!e || e.status !== "open") this.preview = null;
    }
    if (this.selectedId !== null) {
      const e = this.find(this.selectedId);
      if (!e || e.status !== "open") this.selectedId = null;
    }
    return { ok: true };
  }

  snapshot(): JourneySnapshot {
    const summary = { open: 0, dismissed: 0, applied: 0 };
    for (const e of this.entries) summary[e.status] += 1;
    return clone({
      phase: this.phase(),
      revision: this.revision,
      scanCount: this.scanCount,
      selectedId: this.selectedId,
      findings: this.entries.map((e) => ({ ...e.finding, status: e.status })),
      edits: { cuts: this.cuts },
      preview: this.preview,
      canUndo: this.undoStack.length > 0,
      summary,
    });
  }
}
