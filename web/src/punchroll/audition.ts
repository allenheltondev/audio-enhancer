export type AuditionMode = "original" | "candidate";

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

export interface Levels {
  originalDb: number;
  candidateDb: number;
}

export interface AuditionDeps {
  save(edit: Edit): Promise<void>;
}

export interface AuditionInput {
  selection: Selection;
  candidates: Candidate[];
  otherEdits?: OtherEdit[];
}

export interface AuditionSnapshot {
  mode: AuditionMode;
  playheadSeconds: number;
  selectedCandidateId: string | null;
  levels: Levels;
  committed: boolean;
  canUndo: boolean;
  canRedo: boolean;
  saving: boolean;
  error: string | null;
  edit: Edit | null;
}

interface Stored {
  input: AuditionInput;
  mode: AuditionMode;
  playheadSeconds: number;
  selectedId: string | null;
  levels: Levels;
  edit: Edit | null;
  committed: boolean;
}

let counter = 0;
const newId = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `edit-${Date.now()}-${++counter}`;

const finite = (n: number, what: string) => {
  if (!Number.isFinite(n)) throw new Error(`${what} must be a finite number`);
  return n;
};

export class TakeAudition {
  private mode: AuditionMode = "original";
  private playhead: number;
  private selectedId: string | null = null;
  private levels: Levels = { originalDb: 0, candidateDb: 0 };
  private edit: Edit | null = null;
  private committed = false;
  private pending: Promise<Edit | null> | null = null;
  private error: string | null = null;
  private readonly input: AuditionInput;

  constructor(private readonly deps: AuditionDeps, input: AuditionInput) {
    const { startSeconds, endSeconds } = input.selection;
    finite(startSeconds, "startSeconds");
    finite(endSeconds, "endSeconds");
    if (endSeconds < startSeconds) throw new Error("selection end is before its start");
    this.input = {
      selection: { startSeconds, endSeconds },
      candidates: input.candidates.map((c) => ({ ...c })),
      otherEdits: (input.otherEdits ?? []).map((e) => ({ ...e })),
    };
    this.playhead = startSeconds;
  }

  private candidate(id: string): Candidate {
    const found = this.input.candidates.find((c) => c.id === id);
    if (!found) throw new Error(`Unknown candidate: ${id}`);
    return found;
  }

  private selected(): Candidate | null {
    return this.selectedId === null ? null : this.candidate(this.selectedId);
  }

  private locked() {
    return this.pending !== null;
  }

  selectCandidate(id: string): void {
    this.candidate(id);
    if (this.locked() || this.committed) return;
    this.selectedId = id;
    this.error = null;
  }

  selectedCandidateId(): string | null {
    return this.selectedId;
  }

  setMode(mode: AuditionMode): void {
    if (mode !== "original" && mode !== "candidate") throw new Error(`Unknown mode: ${String(mode)}`);
    this.mode = mode;
  }

  toggleMode(): void {
    this.mode = this.mode === "original" ? "candidate" : "original";
  }

  seek(sourceSeconds: number): void {
    this.playhead = Math.max(0, finite(sourceSeconds, "sourceSeconds"));
  }

  candidateTimeSeconds(): number {
    const duration = this.selected()?.durationSeconds ?? 0;
    const t = this.playhead - this.input.selection.startSeconds;
    return Math.min(Math.max(t, 0), Math.max(duration, 0));
  }

  originalTimeSeconds(): number {
    return this.playhead;
  }

  waveformSelection(): Selection {
    return { ...this.input.selection };
  }

  setLevels(levels: { originalDb?: number; candidateDb?: number }): void {
    if (levels.originalDb !== undefined) this.levels.originalDb = finite(levels.originalDb, "originalDb");
    if (levels.candidateDb !== undefined) this.levels.candidateDb = finite(levels.candidateDb, "candidateDb");
  }

  private delta(): number {
    const c = this.selected();
    if (!c) return 0;
    return c.durationSeconds - (this.input.selection.endSeconds - this.input.selection.startSeconds);
  }

  otherEdits(): OtherEdit[] {
    const shift = this.committed && this.edit ? this.edit.deltaSeconds : 0;
    const end = this.input.selection.endSeconds;
    return (this.input.otherEdits ?? []).map((e) =>
      shift !== 0 && e.startSeconds >= end
        ? { ...e, startSeconds: e.startSeconds + shift, endSeconds: e.endSeconds + shift }
        : { ...e },
    );
  }

  snapshot(): AuditionSnapshot {
    return {
      mode: this.mode,
      playheadSeconds: this.playhead,
      selectedCandidateId: this.selectedId,
      levels: { ...this.levels },
      committed: this.committed,
      canUndo: this.committed && !this.locked(),
      canRedo: !this.committed && this.edit !== null && !this.locked(),
      saving: this.locked(),
      error: this.error,
      edit: this.edit ? { ...this.edit } : null,
    };
  }

  commit(): Promise<Edit | null> {
    if (this.pending) return this.pending;
    const c = this.selected();
    if (!c || this.committed) return Promise.resolve(null);
    const { startSeconds, endSeconds } = this.input.selection;
    const edit: Edit = {
      id: newId(),
      type: "replace",
      takeId: c.id,
      startSeconds,
      endSeconds,
      replacementDurationSeconds: c.durationSeconds,
      deltaSeconds: this.delta(),
    };
    this.error = null;
    const run = async (): Promise<Edit | null> => {
      try {
        await this.deps.save({ ...edit });
        this.edit = edit;
        this.committed = true;
        return { ...edit };
      } catch (e) {
        this.error = e instanceof Error ? e.message : String(e);
        return null;
      } finally {
        this.pending = null;
      }
    };
    this.pending = run();
    return this.pending;
  }

  undo(): void {
    if (this.locked() || !this.committed) return;
    this.committed = false;
    this.mode = "original";
  }

  redo(): void {
    if (this.locked() || this.committed || !this.edit) return;
    this.committed = true;
  }

  restoreOriginal(): void {
    this.undo();
    this.mode = "original";
  }

  serialize(): string {
    const stored: Stored = {
      input: this.input,
      mode: this.mode,
      playheadSeconds: this.playhead,
      selectedId: this.selectedId,
      levels: this.levels,
      edit: this.edit,
      committed: this.committed,
    };
    return JSON.stringify(stored);
  }

  static deserialize(json: string, deps: AuditionDeps): TakeAudition {
    const s = JSON.parse(json) as Stored;
    const a = new TakeAudition(deps, s.input);
    if (s.selectedId !== null) a.candidate(s.selectedId);
    a.selectedId = s.selectedId;
    a.mode = s.mode === "candidate" ? "candidate" : "original";
    a.playhead = Math.max(0, finite(s.playheadSeconds, "playheadSeconds"));
    a.levels = { originalDb: s.levels?.originalDb ?? 0, candidateDb: s.levels?.candidateDb ?? 0 };
    a.edit = s.edit;
    a.committed = Boolean(s.committed && s.edit);
    return a;
  }
}
