// Punch-and-roll take audition: A/B between the original audio and a candidate take over one
// selection, then commit the take as a single undoable replace edit. No React, no DOM. Unit
// tested in audition.test.ts.
//
// The playhead is always in SOURCE time (the original timeline). Switching between original and
// candidate never moves it; the candidate's own time is derived (candidateTimeSeconds), so the
// same playhead position maps into both timelines and seeking stays synchronized. The waveform
// selection is always the source-time range, whatever the mode.
//
// Committing saves exactly one edit: a "replace" of the selection's source range with the
// candidate take. Its delta (candidate duration minus selection length) shifts unrelated edits
// that come after the selection while committed, and they shift back on undo. A save in flight
// cannot double-commit; a failed save surfaces snapshot().error, stays uncommitted and can be
// retried. Committed state survives serialize/deserialize so the original can be restored after
// a reload.

/** A candidate take that can replace the selection. */
export interface TakeCandidate {
  id: string;
  /** Seconds; the take's own length, which may differ from the selection's. */
  durationSeconds: number;
  status?: string;
}

/** A range of the source timeline, in seconds. */
export interface Selection {
  startSeconds: number;
  endSeconds: number;
}

/** An edit elsewhere on the timeline, moved by the take's delta when it sits after the selection. */
export interface OtherEdit {
  id: string;
  startSeconds: number;
  endSeconds: number;
}

/** The one edit a commit saves: the selection replaced by the candidate take. */
export interface ReplaceEdit {
  id: string;
  type: "replace";
  /** The candidate take committed. */
  takeId: string;
  startSeconds: number;
  endSeconds: number;
  /** The take's length, in seconds. */
  replacementDurationSeconds: number;
  /** replacementDurationSeconds minus the selection's length: how much later audio moves by. */
  deltaSeconds: number;
}

export type AuditionMode = "original" | "candidate";

/** What the class was constructed with: the selection, the takes and any unrelated edits. */
export interface AuditionInput {
  selection: Selection;
  candidates: TakeCandidate[];
  otherEdits?: OtherEdit[];
}

/** What `save` receives and returns: the commit persists one replace edit. */
export interface AuditionDeps {
  save(edit: ReplaceEdit): Promise<void>;
}

/** A read-only view of the audition's state, from `snapshot()`. */
export interface AuditionSnapshot {
  mode: AuditionMode;
  selectedCandidateId: string | null;
  /** The playhead, in source time. */
  playheadSeconds: number;
  candidateTimeSeconds: number;
  originalTimeSeconds: number;
  levels: { originalDb: number; candidateDb: number };
  /** Whether the take is committed (saved and applied). */
  committed: boolean;
  /** Whether a save is in flight. */
  pendingSave: boolean;
  /** Why the last save failed, when it did. */
  error: string | null;
  canUndo: boolean;
  canRedo: boolean;
  /** Unrelated edits at their current positions (shifted by the delta while committed). */
  otherEdits: OtherEdit[];
  /** The source-time selection, always. */
  waveformSelection: Selection;
}

/** The serialized form, for `serialize()` and `TakeAudition.deserialize()`. */
export interface SerializedAudition {
  selection: Selection;
  candidates: TakeCandidate[];
  otherEdits: OtherEdit[];
  selectedCandidateId: string | null;
  mode: AuditionMode;
  playheadSeconds: number;
  levels: { originalDb: number; candidateDb: number };
  committed: boolean;
  committedEdit: ReplaceEdit | null;
  canRedo: boolean;
}

const DEFAULT_LEVEL_DB = 0;

let nextEditId = 0;

/** Auditions candidate takes against the original over one selection, and commits the chosen one. */
export class TakeAudition {
  private readonly selection: Selection;
  private readonly candidates: TakeCandidate[];
  /** Unrelated edits at their original positions, before any commit shifted them. */
  private readonly baseOtherEdits: OtherEdit[];
  private selectedId: string | null = null;
  private mode: AuditionMode = "original";
  /** The playhead, always in source time. */
  private playhead: number;
  private levels = { originalDb: DEFAULT_LEVEL_DB, candidateDb: DEFAULT_LEVEL_DB };
  /** The edit the last successful commit saved, when the take is committed. */
  private committedEdit: ReplaceEdit | null = null;
  /** Whether the committed take is currently applied (false after undo). */
  private committed = false;
  /** Whether a redone commit can be reapplied. */
  private redoAvailable = false;
  private pendingSave = false;
  private error: string | null = null;

  constructor(private readonly deps: AuditionDeps, input: AuditionInput) {
    this.selection = { ...input.selection };
    this.candidates = input.candidates.map((c) => ({ ...c }));
    this.baseOtherEdits = (input.otherEdits ?? []).map((e) => ({ ...e }));
    this.playhead = this.selection.startSeconds;
  }

  /** Selects the take to audition. Unknown ids throw. */
  selectCandidate(id: string): void {
    if (!this.candidates.some((c) => c.id === id)) {
      throw new Error(`Unknown candidate: ${id}`);
    }
    this.selectedId = id;
    this.error = null;
  }

  selectedCandidateId(): string | null {
    return this.selectedId;
  }

  /** The selected take, when one is selected. */
  private candidate(): TakeCandidate | null {
    return this.candidates.find((c) => c.id === this.selectedId) ?? null;
  }

  setMode(mode: AuditionMode): void {
    if (mode === "candidate" && !this.candidate()) {
      throw new Error("No candidate selected to audition");
    }
    this.mode = mode;
  }

  /** Switches between original and candidate. Stays on original when no take is selected. */
  toggleMode(): void {
    if (this.mode === "original" && !this.candidate()) return;
    this.mode = this.mode === "original" ? "candidate" : "original";
  }

  /** Moves the playhead, in source time. Mode switches never move it; only this does. */
  seek(sourceSeconds: number): void {
    this.playhead = Math.max(0, sourceSeconds);
  }

  /**
   * Where the playhead sits in the selected take's own time: the playhead minus the selection's
   * start, clamped to [0, the take's duration] whatever the take's length. 0 when no take is
   * selected.
   */
  candidateTimeSeconds(): number {
    const take = this.candidate();
    if (!take) return 0;
    return Math.min(Math.max(this.playhead - this.selection.startSeconds, 0), take.durationSeconds);
  }

  /** Where the playhead sits in the original audio: the playhead itself, it is source time. */
  originalTimeSeconds(): number {
    return this.playhead;
  }

  /** The selection on the source-time waveform, in every mode. */
  waveformSelection(): Selection {
    return { ...this.selection };
  }

  /** Level controls, independent per side: setting one leaves the other alone. */
  setLevels(levels: { originalDb?: number; candidateDb?: number }): void {
    if (levels.originalDb !== undefined) this.levels.originalDb = levels.originalDb;
    if (levels.candidateDb !== undefined) this.levels.candidateDb = levels.candidateDb;
  }

  /**
   * Unrelated edits at their current positions. While the take is committed, edits after the
   * selection have moved by its delta; edits before it never move. They shift back on undo.
   */
  otherEdits(): OtherEdit[] {
    if (!this.committed || !this.committedEdit) return this.baseOtherEdits.map((e) => ({ ...e }));
    const { deltaSeconds } = this.committedEdit;
    return this.baseOtherEdits.map((e) =>
      e.startSeconds >= this.selection.endSeconds
        ? { ...e, startSeconds: e.startSeconds + deltaSeconds, endSeconds: e.endSeconds + deltaSeconds }
        : { ...e });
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
      pendingSave: this.pendingSave,
      error: this.error,
      canUndo: this.committed,
      canRedo: this.redoAvailable,
      otherEdits: this.otherEdits(),
      waveformSelection: this.waveformSelection(),
    };
  }

  /**
   * Commits the selected take as one replace edit and saves it. Returns the saved edit, or null
   * when there is nothing to commit (no take selected, already committed, or a save in flight).
   * A failed save leaves the take uncommitted, surfaces snapshot().error and can be retried.
   */
  async commit(): Promise<ReplaceEdit | null> {
    const take = this.candidate();
    if (!take || this.committed || this.pendingSave) return null;

    const selectionLength = this.selection.endSeconds - this.selection.startSeconds;
    const edit: ReplaceEdit = {
      id: `replace-${++nextEditId}`,
      type: "replace",
      takeId: take.id,
      startSeconds: this.selection.startSeconds,
      endSeconds: this.selection.endSeconds,
      replacementDurationSeconds: take.durationSeconds,
      deltaSeconds: take.durationSeconds - selectionLength,
    };

    this.pendingSave = true;
    this.error = null;
    try {
      await this.deps.save(edit);
    } catch (err) {
      this.pendingSave = false;
      this.error = err instanceof Error ? err.message : String(err);
      return null;
    }
    this.pendingSave = false;
    this.committedEdit = edit;
    this.committed = true;
    this.redoAvailable = false;
    return edit;
  }

  /** Undoes the commit: back to the original audio, unrelated edits shift back. */
  undo(): void {
    if (!this.committed) return;
    this.committed = false;
    this.redoAvailable = true;
    this.mode = "original";
  }

  /** Reapplies an undone commit. */
  redo(): void {
    if (!this.redoAvailable || !this.committedEdit) return;
    this.committed = true;
    this.redoAvailable = false;
  }

  /**
   * Restores the original audio, for after a reload: drops the committed take and its redo, so
   * the selection plays as it was originally recorded.
   */
  restoreOriginal(): void {
    this.committed = false;
    this.committedEdit = null;
    this.redoAvailable = false;
    this.mode = "original";
    this.error = null;
  }

  /** Everything needed to pick the audition back up after a reload, as a JSON-safe object. */
  serialize(): SerializedAudition {
    return {
      selection: { ...this.selection },
      candidates: this.candidates.map((c) => ({ ...c })),
      otherEdits: this.baseOtherEdits.map((e) => ({ ...e })),
      selectedCandidateId: this.selectedId,
      mode: this.mode,
      playheadSeconds: this.playhead,
      levels: { ...this.levels },
      committed: this.committed,
      committedEdit: this.committedEdit ? { ...this.committedEdit } : null,
      canRedo: this.redoAvailable,
    };
  }

  /** Rebuilds an audition from `serialize()` output (a JSON string or the parsed object). */
  static deserialize(json: string | SerializedAudition, deps: AuditionDeps): TakeAudition {
    const data: SerializedAudition = typeof json === "string" ? JSON.parse(json) : json;
    const audition = new TakeAudition(deps, {
      selection: data.selection,
      candidates: data.candidates,
      otherEdits: data.otherEdits,
    });
    audition.selectedId = data.selectedCandidateId;
    audition.mode = data.mode;
    audition.playhead = data.playheadSeconds;
    audition.levels = { ...data.levels };
    audition.committed = data.committed;
    audition.committedEdit = data.committedEdit ? { ...data.committedEdit } : null;
    audition.redoAvailable = data.canRedo;
    return audition;
  }
}
