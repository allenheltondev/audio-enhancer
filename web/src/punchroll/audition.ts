// Punch and roll audition: hear a candidate take against the original over one selection,
// commit the take as a single replace edit, and undo, redo or restore the original afterwards.
//
// Pure TypeScript: no React, no DOM. Unit tested in audition.test.ts.
//
// The playhead is always source time, and the selection is a range of the source audio that a
// take would replace. Switching mode never moves the playhead: in candidate mode the take plays
// at playhead - selection.start, clamped to the take's length, so the two sides stay in matching
// context whatever the take's length, and the source-time waveform renders the same selection in
// both modes. Seeking sets the one playhead, so both sides follow it.
//
// Committing saves one replace edit through the `save` dependency. Its delta (take length minus
// selection length) shifts the unrelated edits after the selection while committed; undoing
// shifts them back, and the ones before the selection never move. A save in flight cannot
// double-commit; a failed save leaves the audition uncommitted, puts the reason on the snapshot
// and can be retried with the same edit. The committed state survives serialize/deserialize, so
// the original can still be restored after a reload.

/** Which side of the selection plays. */
export type AuditionMode = "original" | "candidate";

/** A range of the source audio, in seconds. */
export interface Selection {
  startSeconds: number;
  endSeconds: number;
}

/** A take that could replace the selection. */
export interface Candidate {
  id: string;
  durationSeconds: number;
  status?: string;
}

/** An edit elsewhere on the timeline, unrelated to the selection. */
export interface OtherEdit {
  id: string;
  startSeconds: number;
  endSeconds: number;
}

/** The one edit a commit saves: the selection replaced by a take. */
export interface Edit {
  id: string;
  type: "replace";
  takeId: string;
  startSeconds: number;
  endSeconds: number;
  replacementDurationSeconds: number;
  /** Take length minus selection length: what later edits shift by while committed. */
  deltaSeconds: number;
}

export interface AuditionDeps {
  save(edit: Edit): Promise<void>;
}

export interface AuditionInput {
  selection: Selection;
  candidates: readonly Candidate[];
  otherEdits?: readonly OtherEdit[];
}

/** Where the commit stands. A failed save reads "uncommitted": it never applied. */
export type CommitStatus = "uncommitted" | "pending" | "committed";

/** A read-only view of the whole audition state. */
export interface AuditionSnapshot {
  mode: AuditionMode;
  selectedCandidateId: string | null;
  candidates: readonly Candidate[];
  selection: Selection;
  /** The playhead, in source time. */
  playheadSeconds: number;
  originalTimeSeconds: number;
  candidateTimeSeconds: number;
  waveformSelection: Selection;
  levels: { originalDb: number; candidateDb: number };
  otherEdits: readonly OtherEdit[];
  status: CommitStatus;
  committed: boolean;
  /** A save is in flight. */
  pending: boolean;
  /** The applied replace edit, while committed. */
  edit: Edit | null;
  /** Why the last save failed, while uncommitted. */
  error: string | null;
  canUndo: boolean;
  canRedo: boolean;
}

/** The shape serialize() writes. deserialize() tolerates missing fields. */
interface SerializedAudition {
  version: number;
  selection: Selection;
  candidates: Candidate[];
  selectedCandidateId: string | null;
  mode: AuditionMode;
  playheadSeconds: number;
  levels: { originalDb: number; candidateDb: number };
  otherEdits: OtherEdit[];
  applied: Edit | null;
  redoStack: Edit[];
  error: string | null;
  retryEdit: Edit | null;
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

let fallbackIdCounter = 0;

/** A unique id for a saved edit. */
function newEditId(): string {
  const crypto = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (crypto?.randomUUID) return crypto.randomUUID();
  fallbackIdCounter += 1;
  return `edit-${Date.now().toString(36)}-${fallbackIdCounter.toString(36)}`;
}

export class TakeAudition {
  private readonly deps: AuditionDeps;
  private readonly selection: Selection;
  private readonly candidates: readonly Candidate[];
  /** The unrelated edits at their original positions; otherEdits() shifts them. */
  private readonly baseOtherEdits: readonly OtherEdit[];
  private selectedId: string | null = null;
  private mode: AuditionMode = "original";
  private playhead: number;
  private levels = { originalDb: 0, candidateDb: 0 };
  /** The committed replace edit currently applied, if any. */
  private applied: Edit | null = null;
  /** Committed edits that were undone and can be redone. */
  private redoStack: Edit[] = [];
  private saving = false;
  private error: string | null = null;
  /** The edit a failed save tried, reused so a retry saves the same edit again. */
  private retryEdit: Edit | null = null;

  constructor(deps: AuditionDeps, input: AuditionInput) {
    this.deps = deps;
    this.selection = { startSeconds: input.selection.startSeconds, endSeconds: input.selection.endSeconds };
    this.candidates = input.candidates.map((candidate) => ({ ...candidate }));
    this.baseOtherEdits = (input.otherEdits ?? []).map((edit) => ({ ...edit }));
    this.playhead = this.selection.startSeconds;
  }

  /** Selects the take to audition. Unknown ids throw. */
  selectCandidate(id: string): void {
    if (!this.candidates.some((candidate) => candidate.id === id)) throw new Error(`Unknown candidate "${id}"`);
    this.selectedId = id;
  }

  selectedCandidateId(): string | null {
    return this.selectedId;
  }

  /** Switches which side plays. The playhead (source time) does not move. */
  setMode(mode: AuditionMode): AuditionMode {
    this.mode = mode;
    return this.mode;
  }

  toggleMode(): AuditionMode {
    return this.setMode(this.mode === "original" ? "candidate" : "original");
  }

  /** Moves the playhead, in source time. */
  seek(sourceSeconds: number): void {
    this.playhead = Math.max(0, sourceSeconds);
  }

  /**
   * Where the selected take plays: the playhead relative to the selection's start, clamped to
   * the take's length, so a shorter take stops early and a longer one plays past the selection.
   */
  candidateTimeSeconds(): number {
    const candidate = this.selectedCandidate();
    return clamp(this.playhead - this.selection.startSeconds, 0, candidate ? candidate.durationSeconds : 0);
  }

  /** Where the original plays: the playhead itself, in source time. */
  originalTimeSeconds(): number {
    return this.playhead;
  }

  /** The selection as the source-time waveform renders it, in either mode. */
  waveformSelection(): Selection {
    return { ...this.selection };
  }

  /** Sets the two sides' levels independently; either may be left out. */
  setLevels(levels: { originalDb?: number; candidateDb?: number }): void {
    if (levels.originalDb !== undefined) this.levels.originalDb = levels.originalDb;
    if (levels.candidateDb !== undefined) this.levels.candidateDb = levels.candidateDb;
  }

  /**
   * The unrelated edits as they stand now: while a commit is applied, the ones starting at or
   * after the selection's end are shifted by its delta; the ones before it never move.
   */
  otherEdits(): OtherEdit[] {
    const delta = this.applied?.deltaSeconds ?? 0;
    return this.baseOtherEdits.map((edit) =>
      this.applied && edit.startSeconds >= this.selection.endSeconds
        ? { ...edit, startSeconds: edit.startSeconds + delta, endSeconds: edit.endSeconds + delta }
        : { ...edit });
  }

  snapshot(): AuditionSnapshot {
    return {
      mode: this.mode,
      selectedCandidateId: this.selectedId,
      candidates: this.candidates.map((candidate) => ({ ...candidate })),
      selection: { ...this.selection },
      playheadSeconds: this.playhead,
      originalTimeSeconds: this.originalTimeSeconds(),
      candidateTimeSeconds: this.candidateTimeSeconds(),
      waveformSelection: this.waveformSelection(),
      levels: { ...this.levels },
      otherEdits: this.otherEdits(),
      status: this.saving ? "pending" : this.applied ? "committed" : "uncommitted",
      committed: this.applied !== null,
      pending: this.saving,
      edit: this.applied ? { ...this.applied } : null,
      error: this.error,
      canUndo: this.applied !== null,
      canRedo: this.redoStack.length > 0,
    };
  }

  /**
   * Saves the selected take as one replace edit and applies it. Returns the edit, or null when
   * there is nothing to commit (no take selected, a save already in flight, or a commit already
   * applied) or the save failed. A failure sets snapshot().error, leaves the audition
   * uncommitted and can be retried; the retry saves the same edit again.
   */
  async commit(): Promise<Edit | null> {
    if (this.saving || this.applied) return null;
    const candidate = this.selectedCandidate();
    if (!candidate) return null;
    const retry = this.retryEdit;
    const edit = retry && retry.takeId === candidate.id ? retry : this.buildEdit(candidate);
    this.retryEdit = null;
    this.error = null;
    this.saving = true;
    try {
      await this.deps.save(edit);
    } catch (cause) {
      this.saving = false;
      this.error = cause instanceof Error ? cause.message : String(cause);
      this.retryEdit = edit;
      return null;
    }
    this.saving = false;
    this.applied = edit;
    this.redoStack = [];
    return edit;
  }

  /** Takes the applied commit back off: the original plays again (mode original). */
  undo(): Edit | null {
    const edit = this.applied;
    if (!edit) return null;
    this.applied = null;
    this.redoStack.push(edit);
    this.mode = "original";
    this.error = null;
    this.retryEdit = null;
    return edit;
  }

  /** Reapplies the last undone commit. */
  redo(): Edit | null {
    const edit = this.redoStack.pop();
    if (!edit) return null;
    this.applied = edit;
    this.error = null;
    this.retryEdit = null;
    return edit;
  }

  /**
   * Restores the original over the selection, taking the applied commit off. This works after a
   * reload too, whenever the committed state came from deserialize().
   */
  restoreOriginal(): Edit | null {
    return this.undo();
  }

  /** The whole state as JSON, so a reload can pick the audition up where it left off. */
  serialize(): string {
    const state: SerializedAudition = {
      version: 1,
      selection: this.selection,
      candidates: this.candidates.map((candidate) => ({ ...candidate })),
      selectedCandidateId: this.selectedId,
      mode: this.mode,
      playheadSeconds: this.playhead,
      levels: { ...this.levels },
      otherEdits: this.baseOtherEdits.map((edit) => ({ ...edit })),
      applied: this.applied,
      redoStack: this.redoStack,
      error: this.error,
      retryEdit: this.retryEdit,
    };
    return JSON.stringify(state);
  }

  /**
   * Rebuilds an audition from serialize()'s output (a JSON string or the parsed object). A save
   * in flight is not serialized: it reads back as uncommitted.
   */
  static deserialize(json: unknown, deps: AuditionDeps): TakeAudition {
    const data = (typeof json === "string" ? JSON.parse(json) : json) as Partial<SerializedAudition> | null;
    const selection = data?.selection;
    if (!data || typeof data !== "object" || !selection
      || typeof selection.startSeconds !== "number" || typeof selection.endSeconds !== "number") {
      throw new Error("Not a serialized TakeAudition");
    }
    const audition = new TakeAudition(deps, {
      selection,
      candidates: data.candidates ?? [],
      otherEdits: data.otherEdits ?? [],
    });
    if (data.selectedCandidateId && audition.candidates.some((candidate) => candidate.id === data.selectedCandidateId)) {
      audition.selectedId = data.selectedCandidateId;
    }
    audition.mode = data.mode === "candidate" ? "candidate" : "original";
    if (typeof data.playheadSeconds === "number") audition.playhead = Math.max(0, data.playheadSeconds);
    audition.levels = {
      originalDb: data.levels?.originalDb ?? 0,
      candidateDb: data.levels?.candidateDb ?? 0,
    };
    audition.applied = data.applied ?? null;
    audition.redoStack = Array.isArray(data.redoStack) ? data.redoStack : [];
    audition.error = data.error ?? null;
    audition.retryEdit = data.retryEdit ?? null;
    return audition;
  }

  private selectedCandidate(): Candidate | undefined {
    return this.candidates.find((candidate) => candidate.id === this.selectedId);
  }

  private buildEdit(candidate: Candidate): Edit {
    const { startSeconds, endSeconds } = this.selection;
    return {
      id: newEditId(),
      type: "replace",
      takeId: candidate.id,
      startSeconds,
      endSeconds,
      replacementDurationSeconds: candidate.durationSeconds,
      deltaSeconds: candidate.durationSeconds - (endSeconds - startSeconds),
    };
  }
}
