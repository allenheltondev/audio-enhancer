// Auditioning takes of a passage (punch and roll): hear the original and a candidate take in the same
// place, commit one as an edit, and undo it. No React, no DOM and no audio here: this says which side is
// heard and from where, and the page plays it and stores what is committed. Unit tested in audition.test.ts.
//
// The playhead is a time of the original recording (source time, as on the timeline), whichever side is
// heard. A take lies over the passage from the passage's start, so the take's own time is how far the
// playhead is past that, whatever the take's length. That is why switching sides never moves the playhead.
//
// Every commit is one edit and one undo step. Commits are kept in order, with how many of them are
// applied; the last applied one is in force. Undo, redo and restoring the original only change that
// count, and it is serialized with the rest, so all three still work after a reload.
//
// A take is seldom exactly as long as the passage, so the edits after it move by the difference while a
// replacement is in force. They are always worked out from where they were at first, so undoing puts
// them back exactly there.

export type AuditionMode = "original" | "candidate";

/** The passage being replaced, in seconds of the original recording. */
export interface SourceSelection { startSeconds: number; endSeconds: number }

/** A take that could replace the passage. */
export interface TakeCandidate {
  id: string;
  durationSeconds: number;
  /** Where the take stands in storage. Carried along for the page to show; nothing here acts on it. */
  status?: string;
}

/** Another edit of the recording. Only its place matters here. */
export interface OtherEdit { id: string; startSeconds: number; endSeconds: number }

/** What a commit saves: the passage, and the take that plays in its place. */
export interface ReplaceEdit {
  /** The passage's own id, the same for every take of it. */
  id: string;
  type: "replace";
  takeId: string;
  startSeconds: number;
  endSeconds: number;
  replacementDurationSeconds: number;
  /** How much longer the recording gets: negative when the take is shorter than the passage. */
  deltaSeconds: number;
}

/** Listening levels, so the two sides can be compared fairly. They are not part of the edit. */
export interface AuditionLevels { originalDb: number; candidateDb: number }

export interface AuditionDeps {
  /**
   * Stores an edit, replacing any stored under the same id. Saving again, after a failure or with
   * another take, therefore never leaves a passage with two replacements.
   */
  save(edit: ReplaceEdit): Promise<void>;
}

export interface AuditionInput {
  selection: SourceSelection;
  candidates: readonly TakeCandidate[];
  /** The recording's other edits, where they are while the passage is the original. */
  otherEdits?: readonly OtherEdit[];
}

export interface AuditionSnapshot {
  /** The side being heard. */
  mode: AuditionMode;
  selectedCandidateId: string | null;
  candidates: TakeCandidate[];
  /** In source time. */
  playheadSeconds: number;
  levels: AuditionLevels;
  /**
   * The replacement in force, or null while the passage is the original. Only commit() calls save():
   * a page that stores edits has to follow this after undo(), redo() and restoreOriginal().
   */
  committed: ReplaceEdit | null;
  /** Whether a commit is still being saved. Until it is, nothing else can be committed, undone or redone. */
  saving: boolean;
  /** Why the last save failed, until the next attempt or until the audition moves on. */
  error: string | null;
  canUndo: boolean;
  canRedo: boolean;
}

/** Everything about an audition that survives a reload. A save in progress, and its error, do not. */
interface AuditionState {
  mode: AuditionMode;
  selectedCandidateId: string | null;
  playheadSeconds: number;
  levels: AuditionLevels;
  /** Oldest first, undone ones included. */
  commits: ReplaceEdit[];
  /** How many of the commits are applied. */
  applied: number;
}

interface SavedAudition { version: 1; input: AuditionInput; state: AuditionState }

const isNumber = (x: unknown): x is number => Number.isFinite(x);
const isTime = (x: unknown): x is number => isNumber(x) && x >= 0;
/** Edits keep milliseconds, like the API and the transcript. Adding 0 turns -0 into 0. */
const ms = (seconds: number) => Math.round(seconds * 1000) / 1000 + 0;
const explain = (error: unknown) =>
  (error instanceof Error ? error.message : typeof error === "string" ? error : "") || "The take could not be saved. Try again.";

export class TakeAudition {
  private readonly input: Required<AuditionInput>;
  private state: AuditionState;
  private saving = false;
  private error: string | null = null;

  /** Starts on the original, at the start of the passage, with no candidate selected. */
  constructor(private readonly deps: AuditionDeps, { selection, candidates, otherEdits = [] }: AuditionInput) {
    const { startSeconds, endSeconds } = selection;
    if (!isTime(startSeconds) || !isTime(endSeconds) || ms(endSeconds) <= ms(startSeconds)) {
      throw new Error(`A passage must start at 0 or later and end after it starts (got ${startSeconds}s to ${endSeconds}s).`);
    }
    // Browsers report NaN or Infinity for a take they have not measured yet. Saved, that would corrupt the edit.
    for (const { id, durationSeconds } of candidates) {
      if (!isTime(durationSeconds)) throw new Error(`Take "${id}" needs its length in seconds (got ${durationSeconds}).`);
    }
    this.input = {
      selection: { ...selection },
      candidates: candidates.map((candidate) => ({ ...candidate })),
      otherEdits: otherEdits.map((edit) => ({ ...edit })),
    };
    this.state = {
      mode: "original", selectedCandidateId: null, playheadSeconds: startSeconds,
      levels: { originalDb: 0, candidateDb: 0 }, commits: [], applied: 0,
    };
  }

  /** Picks the take the candidate side plays, keeping the side and the playhead. Throws for an id that is not a candidate. */
  selectCandidate(id: string): void {
    if (!this.input.candidates.some((candidate) => candidate.id === id)) throw new Error(`There is no take "${id}" to audition.`);
    this.state.selectedCandidateId = id;
    this.error = null; // it was about the take selected before
  }

  selectedCandidateId(): string | null {
    return this.state.selectedCandidateId;
  }

  setMode(mode: AuditionMode): void {
    this.state.mode = mode;
  }

  toggleMode(): void {
    this.setMode(this.state.mode === "original" ? "candidate" : "original");
  }

  /** Moves the playhead for both sides. It may leave the passage: what is around it is the context. */
  seek(sourceSeconds: number): void {
    if (isNumber(sourceSeconds)) this.state.playheadSeconds = Math.max(0, sourceSeconds);
  }

  /** Where the playhead is in the selected take: held at its start before the passage and at its end once it is over. */
  candidateTimeSeconds(): number {
    const duration = this.selectedCandidate()?.durationSeconds ?? 0;
    return Math.min(Math.max(0, this.state.playheadSeconds - this.input.selection.startSeconds), duration);
  }

  /** Where the playhead is in the original, which is the playhead itself. */
  originalTimeSeconds(): number {
    return this.state.playheadSeconds;
  }

  /** The passage to mark on the waveform, which shows source time: the same for every take, committed or not. */
  waveformSelection(): SourceSelection {
    return { ...this.input.selection };
  }

  /** Sets either side's level or both. A side left out, or given no finite level, keeps its own. */
  setLevels({ originalDb, candidateDb }: Partial<AuditionLevels>): void {
    if (isNumber(originalDb)) this.state.levels.originalDb = originalDb;
    if (isNumber(candidateDb)) this.state.levels.candidateDb = candidateDb;
  }

  /**
   * The other edits, where they are now: those after the passage move with its new length. One that
   * overlaps the passage has no single place to move to, so it is left where it is.
   */
  otherEdits(): OtherEdit[] {
    const committed = this.committed();
    return this.input.otherEdits.map((edit) => {
      if (!committed || ms(edit.startSeconds) < committed.endSeconds) return { ...edit };
      const { deltaSeconds } = committed;
      return { ...edit, startSeconds: ms(edit.startSeconds + deltaSeconds), endSeconds: ms(edit.endSeconds + deltaSeconds) };
    });
  }

  /** A copy of where the audition stands; changing it changes nothing here. */
  snapshot(): AuditionSnapshot {
    const { mode, selectedCandidateId, playheadSeconds, levels, commits, applied } = this.state;
    const committed = this.committed();
    return {
      mode, selectedCandidateId, playheadSeconds,
      candidates: this.input.candidates.map((candidate) => ({ ...candidate })),
      levels: { ...levels },
      committed: committed && { ...committed },
      saving: this.saving,
      error: this.error,
      canUndo: !this.saving && applied > 0,
      canRedo: !this.saving && applied < commits.length,
    };
  }

  /**
   * Saves the selected take as the passage's replacement, in place of any take committed before, and
   * switches to it. Resolves with the edit once it is saved, or with null when there is nothing to
   * save (no take is selected, or it is the one in force), when another save is still pending, or when
   * this one failed: the reason is in the snapshot, nothing else changed, and calling it again retries.
   */
  async commit(): Promise<ReplaceEdit | null> {
    const candidate = this.selectedCandidate();
    if (this.saving || !candidate || candidate.id === this.committed()?.takeId) return null;
    const edit = this.replacement(candidate);
    const { mode } = this.state;
    this.saving = true;
    this.error = null;
    try {
      await this.deps.save({ ...edit });
    } catch (error) {
      this.error = explain(error);
      return null;
    } finally {
      this.saving = false;
    }
    // What was undone before this commit can no longer be redone.
    this.state.commits = [...this.state.commits.slice(0, this.state.applied), edit];
    this.state.applied = this.state.commits.length;
    // Switch to the take, unless the listener went on to something else while it was saving.
    if (this.state.mode === mode && this.state.selectedCandidateId === edit.takeId) this.state.mode = "candidate";
    return { ...edit };
  }

  /**
   * Takes back the last commit: the passage is the original again, or the take committed before it.
   * Returns whether it did. This, redo() and restoreOriginal() do nothing while a save is pending.
   */
  undo(): boolean {
    return this.apply(this.state.applied - 1);
  }

  /** Puts back the next commit that undo() or restoreOriginal() took back. Returns whether it did. */
  redo(): boolean {
    return this.apply(this.state.applied + 1);
  }

  /** Goes back to the original at once, however many takes were committed. Returns whether it did. */
  restoreOriginal(): boolean {
    return this.apply(0);
  }

  /** The audition as JSON, for deserialize() to pick up after a reload. */
  serialize(): string {
    const saved: SavedAudition = { version: 1, input: this.input, state: this.state };
    return JSON.stringify(saved);
  }

  /** The audition serialize() wrote. Throws when `json` is not one. */
  static deserialize(json: string, deps: AuditionDeps): TakeAudition {
    const saved = JSON.parse(json) as SavedAudition | null;
    if (saved?.version !== 1) throw new Error(`Audition version ${String(saved?.version)} is not supported; only version 1 is.`);
    const audition = new TakeAudition(deps, saved.input);
    audition.state = saved.state;
    return audition;
  }

  /**
   * Applies the first `count` commits and switches to what that leaves in force. Not while a save is
   * pending: its commit goes on top of what was in force when it started.
   */
  private apply(count: number): boolean {
    if (this.saving || count < 0 || count > this.state.commits.length) return false;
    this.state.applied = count;
    this.error = null;
    const committed = this.committed();
    this.state.mode = committed ? "candidate" : "original";
    if (committed) this.state.selectedCandidateId = committed.takeId;
    return true;
  }

  private committed(): ReplaceEdit | null {
    return this.state.commits[this.state.applied - 1] ?? null;
  }

  private selectedCandidate(): TakeCandidate | undefined {
    return this.input.candidates.find((candidate) => candidate.id === this.state.selectedCandidateId);
  }

  private replacement({ id: takeId, durationSeconds }: TakeCandidate): ReplaceEdit {
    const startSeconds = ms(this.input.selection.startSeconds);
    const endSeconds = ms(this.input.selection.endSeconds);
    const replacementDurationSeconds = ms(durationSeconds);
    return {
      id: `replace-${startSeconds}-${endSeconds}`, type: "replace", takeId, startSeconds, endSeconds, replacementDurationSeconds,
      deltaSeconds: ms(replacementDurationSeconds - (endSeconds - startSeconds)),
    };
  }
}
