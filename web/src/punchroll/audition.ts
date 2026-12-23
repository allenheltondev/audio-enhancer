// Punch-and-roll audition state: no React, no DOM. Unit tested in audition.test.ts.
//
// A selection of the source audio has candidate takes recorded over it. Auditioning switches
// between the original and the selected candidate in matching context: the playhead is always
// source time, so switching sides never moves it, and the candidate side maps the playhead into
// the take, clamped to the take's length whether the take is shorter or longer than the
// selection. Levels are independent per side.
//
// Committing saves exactly one replace edit through `deps.save`. The commit is one undoable
// step: undo restores the original, redo reapplies the commit, and restoreOriginal drops it for
// good. The committed state survives serialize/deserialize, so the original can be restored
// after a reload. Edits unrelated to the selection keep their places, except that ones after the
// selection shift by the commit's delta while it is committed and shift back when it is undone.

/** Which side of the selection the audition hears. */
export type AuditionMode = "original" | "candidate";

/** The source-time range the takes were recorded over. */
export interface AuditionSelection {
  startSeconds: number;
  endSeconds: number;
}

/** One recorded take that can replace the selection. */
export interface TakeCandidate {
  id: string;
  /** Seconds; may be shorter or longer than the selection. */
  durationSeconds: number;
  status?: string;
}

/** An edit unrelated to the selection, in source time. */
export interface OtherEdit {
  id: string;
  startSeconds: number;
  endSeconds: number;
}

/** The edit a commit saves: the selection replaced by a take. */
export interface Edit {
  id: string;
  type: "replace";
  /** The candidate take that replaces the selection. */
  takeId: string;
  startSeconds: number;
  endSeconds: number;
  /** Length of the take that replaces the selection. */
  replacementDurationSeconds: number;
  /** replacementDurationSeconds minus the selection's length: how much later everything after the selection moves. */
  deltaSeconds: number;
}

/** What the audition needs from its host: save one edit. */
export interface AuditionDeps {
  save(edit: Edit): Promise<void>;
}

/** The state an audition starts from. */
export interface AuditionInput {
  selection: AuditionSelection;
  candidates: TakeCandidate[];
  otherEdits?: OtherEdit[];
}

/** A read-only view of the audition's state; each call returns fresh copies. */
export interface AuditionSnapshot {
  mode: AuditionMode;
  /** Source time. */
  playheadSeconds: number;
  selectedCandidateId: string | null;
  selection: AuditionSelection;
  levels: { originalDb: number; candidateDb: number };
  /** The commit currently applied, if any. */
  committed: Edit | null;
  canUndo: boolean;
  canRedo: boolean;
  /** A save is in flight. */
  pending: boolean;
  /** Why the last save failed, if it did. */
  error: string | null;
}

const clamp = (value: number, min: number, max: number): number => Math.min(Math.max(value, min), max);

/** A new id for a saved edit, in the shape the recorder gives its sessions. */
const newEditId = (): string => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

export class TakeAudition {
  private readonly deps: AuditionDeps;
  private readonly selection: AuditionSelection;
  private readonly candidates: readonly TakeCandidate[];
  private readonly unrelated: readonly OtherEdit[];
  private selectedId: string | null;
  private mode: AuditionMode = "original";
  private playhead: number;
  private levels = { originalDb: 0, candidateDb: 0 };
  private committed: Edit | null = null;
  private undone: Edit | null = null;
  private pending = false;
  private error: string | null = null;

  constructor(deps: AuditionDeps, input: AuditionInput) {
    this.deps = deps;
    this.selection = { startSeconds: input.selection.startSeconds, endSeconds: input.selection.endSeconds };
    this.candidates = input.candidates.map((candidate) => ({ ...candidate }));
    this.unrelated = (input.otherEdits ?? []).map((edit) => ({ ...edit }));
    // The first take is selected to start; the playhead waits at the selection's start.
    this.selectedId = this.candidates[0]?.id ?? null;
    this.playhead = this.selection.startSeconds;
  }

  /** Selects the take to audition. Throws for an id that is not one of the candidates. */
  selectCandidate(id: string): void {
    this.selectedId = this.candidate(id).id;
  }

  selectedCandidateId(): string | null {
    return this.selectedId;
  }

  setMode(mode: AuditionMode): void {
    this.mode = mode;
  }

  /** Switches sides and returns the new mode. The playhead does not move. */
  toggleMode(): AuditionMode {
    this.mode = this.mode === "original" ? "candidate" : "original";
    return this.mode;
  }

  /** Moves the playhead, in source time. */
  seek(sourceSeconds: number): void {
    this.playhead = sourceSeconds;
  }

  /**
   * The playhead mapped into the selected take: playhead minus the selection's start, clamped to
   * [0, the take's length] whether the take is shorter or longer than the selection. 0 when no
   * take is selected.
   */
  candidateTimeSeconds(): number {
    const candidate = this.selectedCandidate();
    if (!candidate) return 0;
    return clamp(this.playhead - this.selection.startSeconds, 0, candidate.durationSeconds);
  }

  /** The playhead in the original's time: source time itself. */
  originalTimeSeconds(): number {
    return this.playhead;
  }

  /** The selection as the source-time waveform renders it, in either mode and committed or not. */
  waveformSelection(): AuditionSelection {
    return { ...this.selection };
  }

  /** Sets either side's level; a side left undefined keeps its level. */
  setLevels(levels: { originalDb?: number; candidateDb?: number }): void {
    if (levels.originalDb !== undefined) this.levels.originalDb = levels.originalDb;
    if (levels.candidateDb !== undefined) this.levels.candidateDb = levels.candidateDb;
  }

  /**
   * The unrelated edits as they stand now: while a commit is applied, edits starting at or after
   * the selection's end shift by its delta; edits before the selection never move. Undoing the
   * commit shifts them back.
   */
  otherEdits(): OtherEdit[] {
    const committed = this.committed;
    return this.unrelated.map((edit) => (committed && edit.startSeconds >= this.selection.endSeconds
      ? { id: edit.id, startSeconds: edit.startSeconds + committed.deltaSeconds, endSeconds: edit.endSeconds + committed.deltaSeconds }
      : { ...edit }));
  }

  snapshot(): AuditionSnapshot {
    return {
      mode: this.mode,
      playheadSeconds: this.playhead,
      selectedCandidateId: this.selectedId,
      selection: { ...this.selection },
      levels: { ...this.levels },
      committed: this.committed ? { ...this.committed } : null,
      canUndo: this.committed !== null,
      canRedo: this.undone !== null,
      pending: this.pending,
      error: this.error,
    };
  }

  /**
   * Saves the selected take as one replace edit and applies it. Returns the edit saved, or null
   * when this call saved nothing: a save is already in flight (a pending save cannot
   * double-commit), no take is selected, the selected take is already committed, or the save
   * failed — a failure sets snapshot().error, leaves the audition uncommitted and can be
   * retried by calling commit() again.
   */
  async commit(): Promise<Edit | null> {
    if (this.pending) return null;
    const candidate = this.selectedCandidate();
    if (!candidate || this.committed?.takeId === candidate.id) return null;
    const edit: Edit = {
      id: newEditId(),
      type: "replace",
      takeId: candidate.id,
      startSeconds: this.selection.startSeconds,
      endSeconds: this.selection.endSeconds,
      replacementDurationSeconds: candidate.durationSeconds,
      deltaSeconds: candidate.durationSeconds - (this.selection.endSeconds - this.selection.startSeconds),
    };
    this.pending = true;
    try {
      await this.deps.save(edit);
    } catch (error) {
      this.pending = false;
      this.error = error instanceof Error ? error.message : String(error);
      return null;
    }
    this.pending = false;
    this.error = null;
    this.committed = edit;
    this.undone = null;
    return edit;
  }

  /** Restores the original: the commit is undone and the mode returns to original. Redo reapplies it. */
  undo(): void {
    if (!this.committed) return;
    this.undone = this.committed;
    this.committed = null;
    this.mode = "original";
  }

  /** Reapplies the undone commit and returns to the candidate side. */
  redo(): void {
    if (!this.undone) return;
    this.committed = this.undone;
    this.undone = null;
    this.mode = "candidate";
  }

  /** Restores the original for good: the commit and any undone commit are dropped, so redo has nothing to reapply. */
  restoreOriginal(): void {
    this.committed = null;
    this.undone = null;
    this.mode = "original";
  }

  /**
   * The whole state as JSON, including the committed edit and the undo/redo history, so a
   * deserialized audition can still undo, redo and restore the original after a reload. A save
   * still in flight and the last error are not serialized.
   */
  serialize(): string {
    return JSON.stringify({
      version: 1,
      selection: this.selection,
      candidates: this.candidates,
      otherEdits: this.unrelated,
      selectedCandidateId: this.selectedId,
      mode: this.mode,
      playheadSeconds: this.playhead,
      levels: this.levels,
      committed: this.committed,
      undone: this.undone,
    });
  }

  /** Rebuilds an audition from serialize() output. Throws for invalid JSON, a missing selection or an unknown candidate id. */
  static deserialize(json: string, deps: AuditionDeps): TakeAudition {
    const data = JSON.parse(json) as {
      selection?: AuditionSelection;
      candidates?: TakeCandidate[];
      otherEdits?: OtherEdit[];
      selectedCandidateId?: string | null;
      mode?: AuditionMode;
      playheadSeconds?: number;
      levels?: { originalDb?: number; candidateDb?: number };
      committed?: Edit | null;
      undone?: Edit | null;
    } | null;
    const selection = data?.selection;
    if (!selection || typeof selection.startSeconds !== "number" || typeof selection.endSeconds !== "number") {
      throw new Error("Invalid audition state: no selection");
    }
    const asEdit = (value: unknown): Edit | null => {
      if (value === null || value === undefined) return null;
      if (typeof value !== "object" || (value as Edit).type !== "replace") throw new Error("Invalid audition state: edit");
      return value as Edit;
    };
    const audition = new TakeAudition(deps, {
      selection,
      candidates: Array.isArray(data?.candidates) ? data.candidates : [],
      otherEdits: Array.isArray(data?.otherEdits) ? data.otherEdits : [],
    });
    if (typeof data?.selectedCandidateId === "string") audition.selectCandidate(data.selectedCandidateId);
    if (data?.mode === "original" || data?.mode === "candidate") audition.mode = data.mode;
    if (typeof data?.playheadSeconds === "number") audition.playhead = data.playheadSeconds;
    if (typeof data?.levels?.originalDb === "number") audition.levels.originalDb = data.levels.originalDb;
    if (typeof data?.levels?.candidateDb === "number") audition.levels.candidateDb = data.levels.candidateDb;
    audition.committed = asEdit(data?.committed);
    audition.undone = asEdit(data?.undone);
    return audition;
  }

  private candidate(id: string): TakeCandidate {
    const found = this.candidates.find((candidate) => candidate.id === id);
    if (!found) throw new Error(`Unknown candidate id: ${id}`);
    return found;
  }

  private selectedCandidate(): TakeCandidate | null {
    return this.candidates.find((candidate) => candidate.id === this.selectedId) ?? null;
  }
}
