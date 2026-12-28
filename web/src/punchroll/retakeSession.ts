// One retake in progress: the workflow together with its audio, saved as it goes, so that a reload (or a
// crash) picks up where it was. No React and nothing of the browser: the store is handed in (the real
// one is retakeStore.ts). RetakePage.tsx draws it; retakeJourney.test.ts takes it through the journey.
import { captionsOf, estimateWords, RETAKE_RATE, replacePassage, slice, wavOf } from "./retakeAudio";
import { RetakeWorkflow, type RetakeComparison, type RetakeResult, type RetakeSnapshot, type RetakeWord } from "./retakeWorkflow";

export interface StoredRetake {
  /** RetakeWorkflow.serialize(). */
  workflow: string;
  /** Each take's whole audio, by the take's id. */
  audio: Map<string, Int16Array>;
}

export interface RetakeStore {
  load(trackId: string): Promise<StoredRetake | undefined>;
  /** Saves the workflow and the audio of takes not saved before, all or nothing. False when it was not kept. */
  save(trackId: string, workflow: string, added: ReadonlyMap<string, Int16Array>): Promise<boolean>;
  remove(trackId: string): Promise<void>;
}

export class RetakeSession {
  private workflow: RetakeWorkflow;
  private audio = new Map<string, Int16Array>();
  /** Takes whose audio is in the store. */
  private readonly stored = new Set<string>();
  /** The last save, which waits for those before it. */
  private saving: Promise<boolean> = Promise.resolve(true);
  /** Whether there were saved takes that could not be used. */
  unreadable = false;

  private constructor(private readonly trackId: string, private readonly original: Int16Array, private readonly words: readonly RetakeWord[], private readonly store: RetakeStore) {
    this.workflow = new RetakeWorkflow(original.length / RETAKE_RATE, words);
  }

  /** The retake saved for this track, or a new one. */
  static async open(trackId: string, original: Int16Array, words: readonly RetakeWord[], store: RetakeStore): Promise<RetakeSession> {
    const session = new RetakeSession(trackId, original, words, store);
    const saved = await store.load(trackId);
    if (saved) session.resume(saved);
    return session;
  }

  snapshot(): RetakeSnapshot { return this.workflow.snapshot(); }
  compare(id: string): RetakeComparison | null { return this.workflow.compare(id); }

  select(start: number, end: number): RetakeResult { return this.keep(this.workflow.select(start, end)); }
  trimTake(id: string, start: number, end: number): RetakeResult { return this.keep(this.workflow.trimTake(id, start, end)); }
  commit(id: string): RetakeResult { return this.keep(this.workflow.commit(id)); }
  revert(): RetakeResult { return this.keep(this.workflow.revert()); }
  permissionDenied(message?: string): RetakeResult { return this.workflow.permissionDenied(message); }

  /** Adds a recording as the next take, with `text` as what it says. */
  addTake(samples: Int16Array, text: string): RetakeResult {
    const { selection, takes } = this.workflow.snapshot();
    const id = `take-${takes.length + 1}`;
    const speaker = selection ? this.words.find((word) => word.end > selection.start)?.speaker : undefined;
    const result = this.workflow.addTake({ id, durationSeconds: samples.length / RETAKE_RATE, words: estimateWords(text, samples, speaker) });
    if (result.ok) this.audio.set(id, samples);
    return this.keep(result);
  }

  /** The selected passage as it was recorded. */
  passageAudio(): Int16Array {
    const { selection } = this.workflow.snapshot();
    return selection ? slice(this.original, selection) : new Int16Array(0);
  }

  /** The part of a take its trim keeps. */
  takeAudio(id: string): Int16Array {
    const take = this.workflow.snapshot().takes.find((t) => t.id === id);
    return take ? slice(this.audio.get(id)!, take.trim) : new Int16Array(0);
  }

  /** The recording as it stands and its captions (none when it has no words): the original while nothing is committed. */
  exportFiles(name: string): { wav: File; captions?: File } {
    const { selection, committedTakeId } = this.workflow.snapshot();
    const samples = selection && committedTakeId !== null ? replacePassage(this.original, selection, this.takeAudio(committedTakeId)) : this.original;
    return { wav: wavOf(samples, `${name}.wav`), captions: captionsOf(this.workflow.exportPlan("wav").captionWords, `${name}.srt`) };
  }

  /** Throws the takes away, here and in the store, to retake another passage. */
  startOver(): RetakeResult {
    this.workflow = new RetakeWorkflow(this.original.length / RETAKE_RATE, this.words);
    this.audio = new Map();
    // In its turn, so that a save still under way cannot put a take back.
    this.saving = this.saving.then(async () => {
      await this.store.remove(this.trackId);
      this.stored.clear();
      return true;
    });
    return { ok: true };
  }

  /** Resolves once every change so far is saved, with whether it will survive a reload. */
  saved(): Promise<boolean> { return this.saving; }

  private keep(result: RetakeResult): RetakeResult {
    if (!result.ok) return result;
    this.saving = this.saving.then(async () => {
      // Whatever an earlier save failed to keep goes along, so the workflow never names a take without its audio.
      const added = new Map([...this.audio].filter(([id]) => !this.stored.has(id)));
      const kept = await this.store.save(this.trackId, this.workflow.serialize(), added);
      if (kept) for (const id of added.keys()) this.stored.add(id);
      return kept;
    });
    return result;
  }

  private resume({ workflow, audio }: StoredRetake): void {
    try {
      const restored = RetakeWorkflow.restore(workflow, this.words);
      const { durationSeconds, takes } = restored.snapshot();
      // Another recording under the same id (mock mode numbers uploads from 1 again after a reload), or takes gone missing.
      if (Math.abs(durationSeconds - this.original.length / RETAKE_RATE) > 0.1 || takes.some((take) => !audio.has(take.id))) throw new Error("Not this recording's takes.");
      this.workflow = restored;
      this.audio = audio;
      for (const id of audio.keys()) this.stored.add(id);
    } catch {
      this.unreadable = true;
    }
  }
}
