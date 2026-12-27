// Auditioning punch-and-roll takes: hear a candidate take in place of a selection of the recording,
// commit one as a single undoable edit, and get the original back. No React, no DOM, no audio: the
// page plays and draws what this says. Unit tested in audition.test.ts.
//
// Times are source time: seconds of the original recording. Both sides share one playhead, and where
// it falls in the take is worked out from it, so switching sides or takes never moves it.
//
// A take is rarely as long as what it replaces, so while one is committed everything after the
// selection plays later, or earlier, by the difference. The other edits are kept where they are
// without the take and moved only when read (otherEdits), so undoing gives back exactly the times
// they had.
//
// Only commit() saves. undo(), redo() and restoreOriginal() change which edit is in force here; the
// page stores serialize() to have that back after a reload.

/** Slack for times that went through rounding: saved edits keep milliseconds, a dragged selection does not. */
const EPSILON = 0.0005;

/** A range of the original recording, in seconds. */
export interface SourceRange {
  startSeconds: number;
  endSeconds: number;
}

/** A take recorded for the selection. */
export interface Candidate {
  id: string;
  durationSeconds: number;
  /** Where the take stands (still uploading, say). Passed on in the snapshot; nothing here depends on it. */
  status?: string;
}

/** An edit made elsewhere on the recording. */
export interface OtherEdit extends SourceRange {
  id: string;
}

/** What a commit saves: the selection, replaced by a take. */
export interface Edit extends SourceRange {
  id: string;
  type: "replace";
  takeId: string;
  replacementDurationSeconds: number;
  /** How much later what follows the selection plays. Negative when the take is the shorter of the two. */
  deltaSeconds: number;
}

/** Which side is heard. */
export type AuditionMode = "original" | "candidate";

/** How loud each side plays while auditioning, in dB. Not part of the edit that is saved. */
export interface Levels {
  originalDb: number;
  candidateDb: number;
}

export interface AuditionDeps {
  /** Stores a committed edit. Rejects when it could not. */
  save(edit: Edit): Promise<void>;
}

export interface AuditionInput {
  /** The part of the recording the takes are for. */
  selection: SourceRange;
  candidates: readonly Candidate[];
  otherEdits?: readonly OtherEdit[];
}

export interface AuditionSnapshot {
  mode: AuditionMode;
  /** In source time, whichever side is heard. */
  playheadSeconds: number;
  candidates: Candidate[];
  selectedCandidateId: string | null;
  levels: Levels;
  /** The edit in force, or null while the original stands. */
  committed: Edit | null;
  /** Whether a save is on its way. Until it lands nothing is committed. */
  pending: boolean;
  /** Why the last save failed, or null. */
  error: string | null;
  canUndo: boolean;
  canRedo: boolean;
}

/** What serialize() writes. */
interface SavedAudition extends AuditionInput {
  selectedCandidateId: string | null;
  mode: AuditionMode;
  playheadSeconds: number;
  levels: Levels;
  committed: Edit | null;
  undone: Edit | null;
}

/** Whether this can be a place or a length in audio. An audio element says NaN until it has loaded, and Infinity for a stream. */
const isTime = (seconds: number) => seconds >= 0 && seconds < Infinity;

/** What a failed save says went wrong. Never empty, so that a failure always shows. */
const reason = (error: unknown) => (error instanceof Error ? error.message : String(error ?? "")) || "The take could not be saved.";

/**
 * The edit that puts `take` in place of `selection`. Its id comes from the two, so saving it again
 * (a retry of a save that did arrive) is the same edit and not a second one.
 */
function replacement({ startSeconds, endSeconds }: SourceRange, take: Candidate): Edit {
  return {
    id: `replace-${take.id}-${startSeconds}-${endSeconds}`,
    type: "replace",
    takeId: take.id,
    startSeconds,
    endSeconds,
    replacementDurationSeconds: take.durationSeconds,
    deltaSeconds: take.durationSeconds - (endSeconds - startSeconds),
  };
}

export class TakeAudition {
  private readonly selection: SourceRange;
  private readonly candidates: readonly Candidate[];
  /** The other edits, where they are without a take. */
  private readonly others: readonly OtherEdit[];
  private selected: Candidate | null = null;
  private mode: AuditionMode = "original";
  private playhead: number;
  private levels: Levels = { originalDb: 0, candidateDb: 0 };
  /** The edit in force, and the one redo() puts back. */
  private committed: Edit | null = null;
  private undone: Edit | null = null;
  private pending = false;
  private error: string | null = null;

  /** Starts on the original, at the start of the selection, with no take selected. */
  constructor(private readonly deps: AuditionDeps, { selection, candidates, otherEdits = [] }: AuditionInput) {
    const { startSeconds, endSeconds } = selection;
    if (!isTime(startSeconds) || !isTime(endSeconds) || endSeconds < startSeconds) {
      throw new RangeError(`Not a range of the recording: ${startSeconds} to ${endSeconds} seconds.`);
    }
    this.selection = { startSeconds, endSeconds };
    this.candidates = candidates.map((candidate) => ({ ...candidate }));
    this.others = otherEdits.map((edit) => ({ ...edit }));
    this.playhead = startSeconds;
  }

  /** Picks the take to audition. Throws for an id that is not among the candidates, or a take of no known length. */
  selectCandidate(id: string): void {
    const candidate = this.candidates.find((c) => c.id === id);
    if (!candidate) throw new Error(`Unknown candidate: ${id}`);
    if (!isTime(candidate.durationSeconds)) throw new RangeError(`Candidate ${id} has no usable duration: ${candidate.durationSeconds}`);
    this.selected = candidate;
  }

  selectedCandidateId(): string | null {
    return this.selected?.id ?? null;
  }

  setMode(mode: AuditionMode): void {
    this.mode = mode;
  }

  toggleMode(): void {
    this.mode = this.mode === "original" ? "candidate" : "original";
  }

  /** Moves the playhead, for both sides. A time before the recording is its start; one that is not finite is ignored. */
  seek(sourceSeconds: number): void {
    if (Number.isFinite(sourceSeconds)) this.playhead = Math.max(0, sourceSeconds);
  }

  /** The playhead's place in the selected take: its start or end when the playhead is outside it, 0 with none selected. */
  candidateTimeSeconds(): number {
    return Math.max(0, Math.min(this.playhead - this.selection.startSeconds, this.selected?.durationSeconds ?? 0));
  }

  /** The playhead's place in the original, which is what it is kept in. */
  originalTimeSeconds(): number {
    return this.playhead;
  }

  /** What to mark on the waveform. The waveform is the original's, so no take or commit changes it. */
  waveformSelection(): SourceRange {
    return { ...this.selection };
  }

  /** Sets how loud each side plays. A side left out keeps its level. */
  setLevels({ originalDb, candidateDb }: Partial<Levels>): void {
    this.levels = { originalDb: originalDb ?? this.levels.originalDb, candidateDb: candidateDb ?? this.levels.candidateDb };
  }

  /**
   * The other edits where they are now: while a take is committed, those after the selection (touching
   * it counts) are moved by how much longer or shorter it is. One that overlaps the selection stays
   * put, since it was made on audio the take replaces.
   */
  otherEdits(): OtherEdit[] {
    const delta = this.committed?.deltaSeconds ?? 0;
    return this.others.map((edit) => (edit.startSeconds < this.selection.endSeconds - EPSILON ? { ...edit }
      : { ...edit, startSeconds: edit.startSeconds + delta, endSeconds: edit.endSeconds + delta }));
  }

  /** Where the audition stands. A copy: changing it changes nothing here. */
  snapshot(): AuditionSnapshot {
    return {
      mode: this.mode,
      playheadSeconds: this.playhead,
      candidates: this.candidates.map((candidate) => ({ ...candidate })),
      selectedCandidateId: this.selectedCandidateId(),
      levels: { ...this.levels },
      committed: this.committed && { ...this.committed },
      pending: this.pending,
      error: this.error,
      canUndo: this.committed !== null,
      canRedo: this.undone !== null && !this.pending,
    };
  }

  /**
   * Replaces the selection with the selected take, switches to it, and returns the edit once it is
   * saved. Returns null when this call committed nothing: no take is selected, one is committed
   * already (undo that first) or being saved, or the save failed. After a failure snapshot().error
   * says why, and calling this again retries.
   */
  async commit(): Promise<Edit | null> {
    if (!this.selected || this.committed || this.pending) return null;
    const edit = replacement(this.selection, this.selected);
    this.pending = true;
    this.error = null;
    // Now rather than once it is saved, so that a save landing never switches sides under the listener.
    this.mode = "candidate";
    try {
      await this.deps.save({ ...edit });
    } catch (error) {
      this.error = reason(error);
      return null;
    } finally {
      this.pending = false;
    }
    this.committed = edit;
    this.undone = null;
    return { ...edit };
  }

  /** Takes the committed edit back: the original is in force, and heard, again. */
  undo(): void {
    if (this.committed) this.restoreOriginal();
  }

  /** Puts the undone edit in force again, and its take is heard. It was saved when it was committed, so it is not saved again. */
  redo(): void {
    if (!this.undone || this.pending) return; // a take being saved would end up committed over this one
    this.selectCandidate(this.undone.takeId);
    this.committed = this.undone;
    this.undone = null;
    this.mode = "candidate";
    this.error = null;
  }

  /**
   * Puts the original in force, whatever was committed and also after a reload, and switches to it.
   * redo() brings the take back. While a take is being saved there is nothing to take back yet, and
   * this does nothing.
   */
  restoreOriginal(): void {
    if (this.pending) return;
    this.undone = this.committed ?? this.undone;
    this.committed = null;
    this.mode = "original";
    this.error = null;
  }

  /**
   * The audition as JSON, for deserialize() after a reload. A save on its way or failed is left out:
   * what comes back is uncommitted, and can be committed again.
   */
  serialize(): string {
    const saved: SavedAudition = {
      selection: this.selection,
      candidates: this.candidates,
      otherEdits: this.others,
      selectedCandidateId: this.selectedCandidateId(),
      mode: this.mode,
      playheadSeconds: this.playhead,
      levels: this.levels,
      committed: this.committed,
      undone: this.undone,
    };
    return JSON.stringify(saved);
  }

  static deserialize(json: string, deps: AuditionDeps): TakeAudition {
    const saved = JSON.parse(json) as SavedAudition;
    const audition = new TakeAudition(deps, saved);
    if (saved.selectedCandidateId !== null) audition.selectCandidate(saved.selectedCandidateId);
    audition.setMode(saved.mode);
    audition.seek(saved.playheadSeconds);
    audition.setLevels(saved.levels);
    audition.committed = saved.committed;
    audition.undone = saved.undone;
    return audition;
  }
}
