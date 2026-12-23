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

export interface Deps {
  save(edit: Edit): Promise<void>;
}

export interface Input {
  selection: Selection;
  candidates: Candidate[];
  otherEdits?: OtherEdit[];
}

export interface Levels {
  originalDb: number;
  candidateDb: number;
}

export interface Snapshot {
  mode: Mode;
  selectedCandidateId: string | null;
  playheadSeconds: number;
  candidateTimeSeconds: number;
  originalTimeSeconds: number;
  levels: Levels;
  committed: boolean;
  canUndo: boolean;
  canRedo: boolean;
  saving: boolean;
  error: string | null;
  edit: Edit | null;
}

interface Stored {
  input: Input;
  selectedId: string | null;
  mode: Mode;
  playhead: number;
  levels: Levels;
  edit: Edit | null;
  applied: boolean;
}

const finite = (n: number, fallback = 0) => (Number.isFinite(n) ? n : fallback);

export class TakeAudition {
  private readonly selection: Selection;
  private readonly candidates: Candidate[];
  private readonly base: OtherEdit[];
  private selectedId: string | null = null;
  private mode: Mode = "original";
  private playhead: number;
  private levels: Levels = { originalDb: 0, candidateDb: 0 };
  private edit: Edit | null = null;
  private applied = false;
  private pending: Promise<Edit | null> | null = null;
  private error: string | null = null;

  constructor(private readonly deps: Deps, input: Input) {
    this.selection = { ...input.selection };
    this.candidates = input.candidates.map((c) => ({ ...c }));
    this.base = (input.otherEdits ?? []).map((e) => ({ ...e }));
    this.playhead = this.selection.startSeconds;
  }

  selectCandidate(id: string): void {
    if (!this.candidates.some((c) => c.id === id)) throw new Error(`Unknown candidate: ${id}`);
    if (this.pending || this.applied) return;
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
    this.playhead = Math.max(0, finite(sourceSeconds, this.playhead));
  }

  candidateTimeSeconds(): number {
    const c = this.selected();
    const duration = c ? Math.max(0, c.durationSeconds) : 0;
    return Math.min(Math.max(this.playhead - this.selection.startSeconds, 0), duration);
  }

  originalTimeSeconds(): number {
    return this.playhead;
  }

  waveformSelection(): Selection {
    return { ...this.selection };
  }

  setLevels(levels: { originalDb?: number; candidateDb?: number }): void {
    if (levels.originalDb !== undefined) this.levels.originalDb = finite(levels.originalDb, this.levels.originalDb);
    if (levels.candidateDb !== undefined) this.levels.candidateDb = finite(levels.candidateDb, this.levels.candidateDb);
  }

  otherEdits(): OtherEdit[] {
    const delta = this.applied && this.edit ? this.edit.deltaSeconds : 0;
    return this.base.map((e) =>
      delta !== 0 && e.startSeconds >= this.selection.endSeconds
        ? { ...e, startSeconds: e.startSeconds + delta, endSeconds: e.endSeconds + delta }
        : { ...e },
    );
  }

  snapshot(): Snapshot {
    return {
      mode: this.mode,
      selectedCandidateId: this.selectedId,
      playheadSeconds: this.playhead,
      candidateTimeSeconds: this.candidateTimeSeconds(),
      originalTimeSeconds: this.originalTimeSeconds(),
      levels: { ...this.levels },
      committed: this.applied,
      canUndo: this.applied && !this.pending,
      canRedo: !this.applied && this.edit !== null && !this.pending,
      saving: this.pending !== null,
      error: this.error,
      edit: this.applied && this.edit ? { ...this.edit } : null,
    };
  }

  commit(): Promise<Edit | null> {
    if (this.pending) return this.pending;
    const c = this.selected();
    if (!c || this.applied) return Promise.resolve(null);
    const edit: Edit = {
      id: `edit-${c.id}-${this.selection.startSeconds}-${this.selection.endSeconds}`,
      type: "replace",
      takeId: c.id,
      startSeconds: this.selection.startSeconds,
      endSeconds: this.selection.endSeconds,
      replacementDurationSeconds: c.durationSeconds,
      deltaSeconds: c.durationSeconds - (this.selection.endSeconds - this.selection.startSeconds),
    };
    this.error = null;
    const run = async (): Promise<Edit | null> => {
      try {
        await this.deps.save({ ...edit });
      } catch (e) {
        this.error = e instanceof Error ? e.message : String(e);
        return null;
      } finally {
        this.pending = null;
      }
      this.edit = edit;
      this.applied = true;
      return { ...edit };
    };
    this.pending = run();
    return this.pending;
  }

  undo(): void {
    if (this.pending || !this.applied) return;
    this.applied = false;
    this.mode = "original";
  }

  redo(): void {
    if (this.pending || this.applied || !this.edit) return;
    this.applied = true;
  }

  restoreOriginal(): void {
    this.undo();
    this.mode = "original";
  }

  serialize(): string {
    const s: Stored = {
      input: {
        selection: this.selection,
        candidates: this.candidates,
        otherEdits: this.base,
      },
      selectedId: this.selectedId,
      mode: this.mode,
      playhead: this.playhead,
      levels: this.levels,
      edit: this.edit,
      applied: this.applied,
    };
    return JSON.stringify(s);
  }

  static deserialize(json: string, deps: Deps): TakeAudition {
    const s = JSON.parse(json) as Stored;
    const a = new TakeAudition(deps, s.input);
    a.selectedId = s.selectedId;
    a.mode = s.mode;
    a.playhead = s.playhead;
    a.levels = { ...s.levels };
    a.edit = s.edit;
    a.applied = s.applied && s.edit !== null;
    return a;
  }

  private selected(): Candidate | undefined {
    return this.candidates.find((c) => c.id === this.selectedId);
  }
}
