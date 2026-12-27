// Auditioning recorded takes against the original and committing one of them (#31): no React, no DOM, no
// audio element. Unit tested in audition.test.ts.
//
// There is one playhead, in source time (seconds of the original recording). Where each side should be
// playing is worked out from it, so switching sides, seeking and the waveform stay in step whatever the
// take's length.
//
// An audition makes at most one edit: its selection replaced by a take. Committing another take replaces
// that edit, and undoing it always brings back the original. The other edits are kept where they were and
// only shifted when read, so nothing drifts or adds up over commits, undos and reloads.
//
// Only commit() saves. Undo, redo and restoring the original change what is in place here; whoever stores
// the edits follows `edit` in the snapshot to drop the saved one or put it back.

/** Slack for times that went through rounding (the API and transcript keep milliseconds). */
const EPSILON = 0.0005;

export type AuditionMode = "original" | "candidate";

/** A passage of the original recording, in seconds. */
export interface SourceRange {
  startSeconds: number;
  endSeconds: number;
}

/** A take that could replace the selection. */
export interface Candidate {
  id: string;
  durationSeconds: number;
  /** Where the take stands, passed through for display: nothing here depends on it. */
  status?: string;
}

/** An edit made elsewhere in the recording. */
export interface OtherEdit extends SourceRange {
  id: string;
}

/** What a commit saves: the selection replaced by the whole of a take. */
export interface Edit extends SourceRange {
  id: string;
  type: "replace";
  takeId: string;
  replacementDurationSeconds: number;
  /** How much longer the recording gets; negative when the take is shorter than what it replaces. */
  deltaSeconds: number;
}

export interface AuditionLevels {
  originalDb: number;
  candidateDb: number;
}

export interface AuditionDeps {
  /** Stores the edit, in place of any stored with the same id. */
  save(edit: Edit): Promise<void>;
}

export interface AuditionInput {
  selection: SourceRange;
  candidates: readonly Candidate[];
  otherEdits?: readonly OtherEdit[];
}

export interface AuditionSnapshot {
  mode: AuditionMode;
  /** Source time. */
  playheadSeconds: number;
  candidates: Candidate[];
  selectedCandidateId: string | null;
  levels: AuditionLevels;
  /** Whether a take is in place of the selection, and the edit that put it there. */
  committed: boolean;
  edit: Edit | null;
  /** A commit is being saved. */
  pending: boolean;
  /** Why the last commit could not be saved, until the next one starts. */
  error: string | null;
  canUndo: boolean;
  canRedo: boolean;
}

/** What serialize() writes. A save in flight is not in it: until it lands, nothing is committed. */
interface SavedAudition extends AuditionInput {
  mode: AuditionMode;
  playheadSeconds: number;
  selectedCandidateId: string | null;
  levels: AuditionLevels;
  committed: Edit | null;
  undone: Edit | null;
}

const isTime = (x: number) => Number.isFinite(x) && x >= 0;

export class TakeAudition {
  private readonly selection: SourceRange;
  private readonly candidates: readonly Candidate[];
  /** As they are with the original in place. */
  private readonly others: readonly OtherEdit[];
  private mode: AuditionMode = "original";
  private playhead: number;
  private selectedId: string | null = null;
  private readonly levels: AuditionLevels = { originalDb: 0, candidateDb: 0 };
  /** The edit in place of the selection, and the one redo would put back. */
  private committed: Edit | null = null;
  private undone: Edit | null = null;
  private pending = false;
  private error: string | null = null;

  /** Starts on the original, at the start of the selection, with no take selected. */
  constructor(private readonly deps: AuditionDeps, input: AuditionInput) {
    const { startSeconds, endSeconds } = input.selection;
    if (!isTime(startSeconds) || !isTime(endSeconds) || endSeconds <= startSeconds) {
      throw new RangeError(`The selection is not a passage of the recording: ${startSeconds} to ${endSeconds}.`);
    }
    // An audio element's duration is NaN before it has loaded and Infinity for a streamed recording. Either
    // would spread into the edit and every edit after it.
    const unusable = input.candidates.find((candidate) => !isTime(candidate.durationSeconds));
    if (unusable) throw new RangeError(`Take ${unusable.id} has no usable duration: ${unusable.durationSeconds}.`);
    this.selection = { startSeconds, endSeconds };
    this.candidates = input.candidates.map((candidate) => ({ ...candidate }));
    this.others = (input.otherEdits ?? []).map((other) => ({ ...other }));
    this.playhead = startSeconds;
  }

  /** Picks the take to listen to and commit. Throws when there is no such take. */
  selectCandidate(id: string): void {
    if (!this.candidates.some((candidate) => candidate.id === id)) throw new Error(`Unknown candidate: ${id}`);
    this.selectedId = id;
  }

  selectedCandidateId(): string | null {
    return this.selectedId;
  }

  /** Switches the side that is heard. The playhead stays where it is. */
  setMode(mode: AuditionMode): void {
    this.mode = mode;
  }

  toggleMode(): void {
    this.setMode(this.mode === "original" ? "candidate" : "original");
  }

  /** Moves the playhead, and so both sides, to a source time. */
  seek(sourceSeconds: number): void {
    if (Number.isFinite(sourceSeconds)) this.playhead = Math.max(0, sourceSeconds);
  }

  /** Where the take should be playing: held at its start before the selection and at its end once it has run out. */
  candidateTimeSeconds(): number {
    const duration = this.selected()?.durationSeconds ?? 0;
    return Math.min(Math.max(this.playhead - this.selection.startSeconds, 0), duration);
  }

  /** Where the original should be playing: the playhead itself. */
  originalTimeSeconds(): number {
    return this.playhead;
  }

  /** The passage to mark on the waveform. That shows source time, so a commit does not change it. */
  waveformSelection(): SourceRange {
    return { ...this.selection };
  }

  /** Sets the level of either side or both. A side that is left out, or is not a number, keeps its level. */
  setLevels(levels: Partial<AuditionLevels>): void {
    for (const side of ["originalDb", "candidateDb"] as const) {
      const db = levels[side];
      if (db !== undefined && Number.isFinite(db)) this.levels[side] = db;
    }
  }

  /**
   * The other edits, where they are now: with a take in place, those after the selection have moved by the
   * difference in length. One that overlaps the selection is neither before nor after it, and stays.
   */
  otherEdits(): OtherEdit[] {
    const delta = this.committed?.deltaSeconds ?? 0;
    return this.others.map((other) => {
      const shift = other.startSeconds >= this.selection.endSeconds - EPSILON ? delta : 0;
      return { ...other, startSeconds: other.startSeconds + shift, endSeconds: other.endSeconds + shift };
    });
  }

  /** A copy of where the audition stands; changing it changes nothing here. */
  snapshot(): AuditionSnapshot {
    return {
      mode: this.mode,
      playheadSeconds: this.playhead,
      candidates: this.candidates.map((candidate) => ({ ...candidate })),
      selectedCandidateId: this.selectedId,
      levels: { ...this.levels },
      committed: this.committed !== null,
      edit: this.committed && { ...this.committed },
      pending: this.pending,
      error: this.error,
      canUndo: this.committed !== null && !this.pending,
      canRedo: this.undone !== null && !this.pending,
    };
  }

  /**
   * Saves the selected take as the replacement of the selection; it is in place once the save lands.
   * Resolves with the edit, or with null when this call committed nothing: no take is selected, the
   * selected one is in place already, another save is in flight, or the save failed (the snapshot has the
   * error, and calling this again retries).
   */
  async commit(): Promise<Edit | null> {
    const take = this.selected();
    if (this.pending || !take || take.id === this.committed?.takeId) return null;
    const { startSeconds, endSeconds } = this.selection;
    const edit: Edit = {
      // One id per selection, so that a retry of a save that got through after all, or another take,
      // overwrites the stored edit rather than adding a second one over the same passage.
      id: `replacement-${startSeconds}-${endSeconds}`,
      type: "replace",
      takeId: take.id,
      startSeconds,
      endSeconds,
      replacementDurationSeconds: take.durationSeconds,
      deltaSeconds: take.durationSeconds - (endSeconds - startSeconds),
    };
    this.pending = true;
    this.error = null;
    try {
      await this.deps.save({ ...edit });
      this.committed = edit;
      this.undone = null;
      return { ...edit };
    } catch (error) {
      this.error = (error instanceof Error ? error.message : String(error ?? "")) || "The take could not be saved.";
      return null;
    } finally {
      this.pending = false;
    }
  }

  // While a commit is being saved the three below do nothing: it is about to change what they would act on.

  /** Takes the committed take out, back to the original. */
  undo(): void {
    if (this.committed) this.restoreOriginal();
  }

  /** Puts back the take that was taken out, and switches to it. */
  redo(): void {
    if (this.pending || !this.undone) return;
    this.committed = this.undone;
    this.undone = null;
    this.selectedId = this.committed.takeId;
    this.mode = "candidate";
  }

  /** Switches to the original and takes out the committed take, if there is one. Redo puts it back. */
  restoreOriginal(): void {
    if (this.pending) return;
    if (this.committed) {
      this.undone = this.committed;
      this.committed = null;
    }
    this.mode = "original";
  }

  /** The whole audition as JSON, undo and redo included, to pick up after a reload. */
  serialize(): string {
    const saved: SavedAudition = {
      selection: this.selection,
      candidates: this.candidates,
      otherEdits: this.others,
      mode: this.mode,
      playheadSeconds: this.playhead,
      selectedCandidateId: this.selectedId,
      levels: this.levels,
      committed: this.committed,
      undone: this.undone,
    };
    return JSON.stringify(saved);
  }

  /** The audition serialize() wrote. Throws when `json` is not one. */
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

  private selected(): Candidate | undefined {
    return this.candidates.find((candidate) => candidate.id === this.selectedId);
  }
}
