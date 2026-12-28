// The words of accepted takes, from the transcription every recording already gets. A take is uploaded
// like any recording (ApiClient.uploadTrack), so the API transcribes and then proofreads it by itself.
// This waits for both, hands over the words, and starts a failed transcription again when asked to. No
// React: the hook is useReplacementCaptions.ts. Unit tested in takeTranscripts.test.ts.
//
// Transcripts are kept by recording, never by replacement. A passage recorded again is a new recording,
// so an answer that comes late for the take before it has nowhere to show up.
import type { ApiClient, Cut, Word } from "../api/types";
import { subtractRange } from "../transcript/cuts";
import type { CaptionReplacement } from "./captionSync";

/** As often as the track page asks. */
export const POLL_MS = 4000;

/** A take the narrator accepted in place of a passage. */
export interface AcceptedTake extends Pick<CaptionReplacement, "id" | "original" | "trim" | "revision"> {
  /** The recording the take was uploaded as. */
  trackId: string;
}

export interface TakeTranscript {
  status: "pending" | "ready" | "failed";
  words: readonly Word[];
  /** Why the transcription failed, when that is known. */
  error?: string;
}

const PENDING: TakeTranscript = { status: "pending", words: [] };

export function createTakeTranscripts(api: Pick<ApiClient, "getTrack" | "transcribe" | "getTranscript">) {
  /** By recording. Replaced rather than changed, so React sees every change. */
  let transcripts: ReadonlyMap<string, TakeTranscript> = new Map();
  const listeners = new Set<() => void>();
  const update = (next: ReadonlyMap<string, TakeTranscript>) => { transcripts = next; listeners.forEach((listener) => listener()); };
  /** The attempt at work on each recording. What any other one still brings is late, and dropped. */
  const attempts = new Map<string, symbol>();

  async function transcribe(trackId: string, again: boolean) {
    const attempt = Symbol();
    attempts.set(trackId, attempt);
    const isLate = () => attempts.get(trackId) !== attempt;
    const report = (transcript: TakeTranscript) => { if (!isLate()) update(new Map(transcripts).set(trackId, transcript)); };
    report(PENDING);
    try {
      let track = await api.getTrack(trackId);
      if (isLate()) return;
      // The upload starts the transcription. One that did not is started here; one that failed only when the user asks for it.
      if (track.transcriptStatus === "NONE" || (again && track.transcriptStatus === "FAILED")) track = await api.transcribe(trackId);
      // Proofreading rewrites the words, so they wait for it too. If it fails they stay as Transcribe heard them.
      while (track.transcriptStatus === "TRANSCRIBING" || (track.transcriptStatus === "READY" && track.proofreadStatus === "RUNNING")) {
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        if (isLate()) return;
        track = await api.getTrack(trackId);
      }
      report(track.transcriptStatus === "READY" ? { status: "ready", words: (await api.getTranscript(track)).words } : { status: "failed", words: [] });
    } catch (error) {
      report({ status: "failed", words: [], error: error instanceof Error ? error.message : String(error) });
    }
  }

  return {
    /** Gets the words of these recordings: starts on new ones, leaves the others be, and forgets any that are not listed. */
    follow(trackIds: readonly string[]) {
      const wanted = new Set(trackIds);
      const gone = [...attempts.keys()].filter((trackId) => !wanted.has(trackId));
      if (gone.length) {
        for (const trackId of gone) attempts.delete(trackId);
        update(new Map([...transcripts].filter(([trackId]) => wanted.has(trackId))));
      }
      for (const trackId of wanted) if (!attempts.has(trackId)) void transcribe(trackId, false);
    },
    /** Tries a failed one again. */
    retry(trackId: string) {
      if (transcripts.get(trackId)?.status === "failed") void transcribe(trackId, true);
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    snapshot: () => transcripts,
  };
}

/**
 * What the captions are synced with: every accepted take with the words of its own recording (pending while there are
 * none), and the editor's cuts, which are replacements by nothing. What a take replaced is not there to be cut again.
 */
export function captionReplacements(takes: readonly AcceptedTake[], transcripts: ReadonlyMap<string, TakeTranscript>, cuts: readonly Cut[] = []): CaptionReplacement[] {
  const remaining = takes.reduce<readonly Cut[]>((rest, take) => subtractRange(rest, take.original), cuts);
  return [
    ...takes.map(({ trackId, ...take }): CaptionReplacement => {
      const { status, words, error } = transcripts.get(trackId) ?? PENDING;
      return { ...take, takeWords: words, status, error };
    }),
    ...remaining.map((cut): CaptionReplacement => ({ id: `cut-${cut.start}`, original: cut, trim: { start: 0, end: 0 }, takeWords: [], status: "ready" })),
  ];
}
