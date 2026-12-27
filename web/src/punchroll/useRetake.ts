// The retake of one passage, for the page: the workflow, the takes' audio, and what is saved of both.
//
// Every change goes through the workflow (retakeWorkflow.ts) and is saved at once, one save after the other, so
// the last change is the one that sticks. Opening the passage again, after a reload or on another day, carries
// on from there.
import { useCallback, useEffect, useRef, useState } from "react";
import type { Word } from "../api/types";
import type { SaveState } from "../transcript/useEdits";
import { renderRetake } from "./renderRetake";
import { pcmSeconds, readWav, voiceSpan, wordsForTake, wordsIn } from "./retakeFiles";
import { deleteRetake, loadRetake, saveRetake } from "./retakeStore";
import { RetakeWorkflow, type Outcome, type RetakeSnapshot } from "./retakeWorkflow";

/** Kept around the voice in a new take (seconds): a soft first sound is quieter than what voiceSpan() looks for. */
const MARGIN = 0.1;

/**
 * A retake on the transcript as it is now: the same passage, takes, trims and take in use, with today's words. Proofreading
 * can finish after a take was recorded, and changes words but not their times.
 */
export function onTranscript(retake: RetakeSnapshot, duration: number, words: readonly Word[], captions: (takeId: string) => Word[]): RetakeWorkflow {
  const workflow = new RetakeWorkflow(duration, words);
  if (retake.selection) workflow.select(retake.selection.start, retake.selection.end);
  for (const take of retake.takes) {
    workflow.addTake({ ...take, words: captions(take.id) });
    workflow.trimTake(take.id, take.trim.start, take.trim.end);
  }
  if (retake.committedTakeId !== null) workflow.commit(retake.committedTakeId);
  return workflow;
}

/** What is saved for a recording, or undefined when that is nothing this version can read. */
async function savedRetake(trackId: string) {
  const saved = await loadRetake(trackId);
  try {
    return saved && { retake: RetakeWorkflow.restore(saved.workflow).snapshot(), audio: saved.audio };
  } catch {
    return undefined;
  }
}

/** `audioSeconds` and `words` can come later than the first render; the retake is there once they are. */
export function useRetake(trackId: string, audioSeconds: number | undefined, words: readonly Word[] | undefined, start: number, end: number) {
  const workflow = useRef<RetakeWorkflow>(undefined);
  const [snapshot, setSnapshot] = useState<RetakeSnapshot>();
  const [refused, setRefused] = useState<string>();
  const [saveState, setSaveState] = useState<SaveState>("idle");
  /** Every take's WAV file, and a URL to play it from. */
  const audio = useRef(new Map<string, { wav: ArrayBuffer; url: string }>());
  /** Takes whose audio is not saved yet. */
  const unsaved = useRef(new Set<string>());
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const sequence = useRef(0);

  // The last word can end a few milliseconds after the audio does, and it can be retaken too.
  const duration = audioSeconds === undefined ? undefined : Math.max(audioSeconds, words?.[words.length - 1]?.end ?? 0);

  const show = useCallback((next: RetakeWorkflow) => { workflow.current = next; setSnapshot(next.snapshot()); }, []);
  const keep = (id: string, wav: ArrayBuffer) => audio.current.set(id, { wav, url: URL.createObjectURL(new Blob([wav], { type: "audio/wav" })) });
  const forget = () => {
    for (const { url } of audio.current.values()) URL.revokeObjectURL(url);
    audio.current.clear();
    unsaved.current.clear();
  };
  useEffect(() => forget, []);

  const begin = useCallback((seconds: number, transcript: readonly Word[]) => {
    const fresh = new RetakeWorkflow(seconds, transcript);
    const outcome = fresh.select(start, end);
    setRefused(outcome.ok ? undefined : outcome.message);
    show(fresh);
  }, [start, end, show]);

  // Carries on with what is on screen, or else with what is saved, whenever the words are new.
  useEffect(() => {
    if (duration === undefined || !words) return;
    let canceled = false;
    const open = async () => {
      let retake = workflow.current?.snapshot();
      if (!retake) {
        const saved = await savedRetake(trackId);
        if (canceled) return;
        if (saved) {
          for (const { id, wav } of saved.audio) keep(id, wav);
          setSaveState("saved");
          retake = saved.retake;
        }
      }
      const passage = retake?.selection;
      if (!retake?.takes.length || !passage) return begin(duration, words);
      const passageWords = wordsIn(words, passage);
      show(onTranscript(retake, duration, words, (id) => {
        const take = readWav(audio.current.get(id)?.wav ?? new ArrayBuffer(0));
        return take ? wordsForTake(passageWords, voiceSpan(take)) : [];
      }));
    };
    void open();
    return () => { canceled = true; };
  }, [trackId, duration, words, begin, show]);

  const save = () => {
    const json = workflow.current!.serialize();
    const takes = [...unsaved.current].map((id) => ({ id, wav: audio.current.get(id)!.wav }));
    const n = ++sequence.current;
    setSaveState("saving");
    queue.current = queue.current.then(async () => {
      const ok = await saveRetake(trackId, json, takes);
      if (ok) for (const { id } of takes) unsaved.current.delete(id);
      if (n === sequence.current) setSaveState(ok ? "saved" : "failed");
    });
  };

  /** Makes a change; when it holds, shows and saves it. */
  const change = (fn: (current: RetakeWorkflow) => Outcome): Outcome => {
    const outcome = fn(workflow.current!);
    if (outcome.ok) { show(workflow.current!); save(); }
    return outcome;
  };

  // Leaving before a take is saved, or when it could not be, would lose it: ask first.
  useEffect(() => {
    if (saveState !== "saving" && saveState !== "failed") return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [saveState]);

  const passage = snapshot?.selection;
  return {
    snapshot,
    /** Why the passage asked for cannot be retaken, if it cannot. */
    refused,
    /** Whether the takes are of another passage than the one asked for. There is one retake per recording. */
    elsewhere: !!snapshot?.takes.length && !!passage && (passage.start !== start || passage.end !== end),
    saveState,
    compare: (id: string) => workflow.current?.compare(id) ?? null,
    takeUrl: (id: string) => audio.current.get(id)?.url,
    /** Adds what was just recorded as the next take. The quiet before and after the voice is trimmed off to begin with. */
    async add(file: File): Promise<Outcome> {
      const wav = await file.arrayBuffer();
      const recorded = readWav(wav)!;
      const seconds = pcmSeconds(recorded);
      const voice = voiceSpan(recorded);
      const id = crypto.randomUUID(); // not a number: another tab with the same retake must not save its take over this one
      keep(id, wav);
      unsaved.current.add(id);
      return change((current) => {
        const added = current.addTake({ id, durationSeconds: seconds, words: wordsForTake(wordsIn(words!, passage!), voice) });
        return added.ok ? current.trimTake(id, Math.max(0, voice.start - MARGIN), Math.min(seconds, voice.end + MARGIN)) : added;
      });
    },
    trim: (id: string, from: number, to: number) => change((current) => current.trimTake(id, from, to)),
    commit: (id: string) => change((current) => current.commit(id)),
    revert: () => change((current) => current.revert()),
    permissionDenied(message?: string) {
      workflow.current?.permissionDenied(message);
      if (workflow.current) show(workflow.current);
    },
    /** Throws the takes away, saved ones too, and begins with the passage asked for. */
    startOver() {
      forget();
      sequence.current++; // a save under way has nothing to report anymore
      queue.current = queue.current.then(() => deleteRetake(trackId));
      setSaveState("idle");
      begin(duration!, words!);
    },
    /** The WAV and captions as things stand now. Made from a copy, so changing takes meanwhile cannot mix two of them up. */
    render(recordingUrl: string, name: string) {
      const copy = RetakeWorkflow.restore(workflow.current!.serialize());
      const inUse = copy.snapshot().committedTakeId;
      return renderRetake(copy, recordingUrl, inUse === null ? undefined : audio.current.get(inUse)?.wav, name);
    },
  };
}

export type Retake = ReturnType<typeof useRetake>;
