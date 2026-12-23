export type Mode = "original" | "candidate";

export interface Selection {
  startSeconds: number;
  endSeconds: number;
}

export interface Candidate {
  id: string;
  durationSeconds: number;
  status?: string;
}

export interface OtherEdit {
  id: string;
  startSeconds: number;
  endSeconds: number;
}

export interface Edit {
  id: string;
  type: "replace";
  takeId: string;
  startSeconds: number;
  endSeconds: number;
  replacementDurationSeconds: number;
  deltaSeconds: number;
}

export interface AuditionDeps {
  save(edit: Edit): Promise<void>;
}

export interface AuditionInput {
  selection: Selection;
  candidates: Candidate[];
  otherEdits?: OtherEdit[];
}

export interface Levels {
  originalDb: number;
  candidateDb: number;
}

export interface AuditionSnapshot {
  mode: Mode;
  selectedCandidateId: string | null;
  playheadSeconds: number;
  candidateTimeSeconds: number;
  originalTimeSeconds: number;
  levels: Levels;
  committed: boolean;
  pending: boolean;
  error: string | null;
  canUndo: boolean;
  canRedo: boolean;
  edit: Edit | null;
}

interface Stored {
  input: AuditionInput;
  mode: Mode;
  selectedId: string | null;
  playhead: number;
  levels: Levels;
  edit: Edit | null;
  committed: boolean;
}

let counter = 0;
const newEditId = () => `edit-${Date.now().toString(36)}-${(counter++).toString(36)}`;

export class TakeAudition {
  private readonly selection: Selection;
  private readonly candidates: Candidate[];
  private readonly base: OtherEdit[];
  private mode: Mode = "original";
  private selectedId: string | null;
  private playhead: number;
  private levels: Levels = { originalDb: 0, candidateDb: 0 };
  private edit: Edit | null = null;
  private committed = false;
  private pending = false;
  private error: string | null = null;

  constructor(private readonly deps: AuditionDeps, input: AuditionInput) {
    const { startSeconds: s, endSeconds: e } = input.selection;
    if (!Number.isFinite(s) || !Number.isFinite(e) || s < 0 || e < s) throw new Error("Invalid selection");
    this.selection = { startSeconds: s, endSeconds: e };
    this.candidates = input.candidates.map((c) => {
      if (!Number.isFinite(c.durationSeconds) || c.durationSeconds < 0) throw new Error(`Invalid candidate duration: ${c.id}`);
      return { ...c };
    });
    this.base = (input.otherEdits ?? []).map((o) => ({ ...o }));
    this.selectedId = this.candidates[0]?.id ?? null;
    this.playhead = s;
  }

  private find(id: string): Candidate {
    const c = this.candidates.find((x) => x.id === id);
    if (!c) throw new Error(`Unknown candidate: ${id}`);
    return c;
  }

  private selected(): Candidate | null {
    return this.selectedId === null ? null : this.find(this.selectedId);
  }

  private locked(): boolean {
    return this.pending || this.committed;
  }

  selectCandidate(id: string): void {
    this.find(id);
    if (this.locked()) throw new Error("Undo the committed take before choosing another");
    this.selectedId = id;
  }

  selectedCandidateId(): string | null {
    return this.selectedId;
  }

  setMode(mode: Mode): void {
    if (mode !== "original" && mode !== "candidate") throw new Error(`Unknown mode: ${String(mode)}`);
    this.mode = mode;
  }

  toggleMode(): void {
    this.mode = this.mode === "original" ? "candidate" : "original";
  }

  seek(sourceSeconds: number): void {
    if (!Number.isFinite(sourceSeconds)) return;
    this.playhead = Math.max(0, sourceSeconds);
  }

  candidateTimeSeconds(): number {
    const c = this.selected();
    if (!c) return 0;
    return Math.min(Math.max(this.playhead - this.selection.startSeconds, 0), c.durationSeconds);
  }

  originalTimeSeconds(): number {
    return this.playhead;
  }

  waveformSelection(): Selection {
    return { ...this.selection };
  }

  setLevels(levels: { originalDb?: number; candidateDb?: number }): void {
    for (const v of [levels.originalDb, levels.candidateDb]) {
      if (v !== undefined && !Number.isFinite(v)) throw new Error("Level must be a finite number");
    }
    if (levels.originalDb !== undefined) this.levels.originalDb = levels.originalDb;
    if (levels.candidateDb !== undefined) this.levels.candidateDb = levels.candidateDb;
  }

  private delta(): number {
    return this.committed && this.edit ? this.edit.deltaSeconds : 0;
  }

  otherEdits(): OtherEdit[] {
    const d = this.delta();
    return this.base.map((o) =>
      d !== 0 && o.startSeconds >= this.selection.endSeconds
        ? { ...o, startSeconds: o.startSeconds + d, endSeconds: o.endSeconds + d }
        : { ...o },
    );
  }

  snapshot(): AuditionSnapshot {
    return {
      mode: this.mode,
      selectedCandidateId: this.selectedId,
      playheadSeconds: this.playhead,
      candidateTimeSeconds: this.candidateTimeSeconds(),
      originalTimeSeconds: this.originalTimeSeconds(),
      levels: { ...this.levels },
      committed: this.committed,
      pending: this.pending,
      error: this.error,
      canUndo: this.committed && !this.pending,
      canRedo: !this.committed && !this.pending && this.edit !== null,
      edit: this.edit && this.committed ? { ...this.edit } : null,
    };
  }

  async commit(): Promise<Edit | null> {
    if (this.pending || this.committed) return null;
    const c = this.selected();
    if (!c) return null;
    const { startSeconds, endSeconds } = this.selection;
    const edit: Edit = {
      id: newEditId(),
      type: "replace",
      takeId: c.id,
      startSeconds,
      endSeconds,
      replacementDurationSeconds: c.durationSeconds,
      deltaSeconds: c.durationSeconds - (endSeconds - startSeconds),
    };
    this.pending = true;
    this.error = null;
    try {
      await this.deps.save(edit);
    } catch (err) {
      this.pending = false;
      this.error = err instanceof Error ? err.message : String(err);
      return null;
    }
    this.pending = false;
    this.edit = edit;
    this.committed = true;
    return { ...edit };
  }

  undo(): void {
    if (this.pending || !this.committed) return;
    this.committed = false;
    this.mode = "original";
  }

  redo(): void {
    if (this.pending || this.committed || !this.edit) return;
    this.committed = true;
  }

  /** Back to the original audio; the committed edit stays available to redo. */
  restoreOriginal(): void {
    this.undo();
    this.mode = "original";
  }

  serialize(): string {
    const stored: Stored = {
      input: {
        selection: { ...this.selection },
        candidates: this.candidates.map((c) => ({ ...c })),
        otherEdits: this.base.map((o) => ({ ...o })),
      },
      mode: this.mode,
      selectedId: this.selectedId,
      playhead: this.playhead,
      levels: { ...this.levels },
      edit: this.edit,
      committed: this.committed,
    };
    return JSON.stringify(stored);
  }

  static deserialize(json: string, deps: AuditionDeps): TakeAudition {
    const s = JSON.parse(json) as Stored;
    const a = new TakeAudition(deps, s.input);
    if (s.selectedId !== null) a.find(s.selectedId);
    a.selectedId = s.selectedId;
    a.mode = s.mode === "candidate" ? "candidate" : "original";
    a.playhead = s.playhead;
    a.levels = { ...s.levels };
    a.edit = s.edit;
    a.committed = !!s.edit && s.committed;
    return a;
  }
}
