// What a retake sounds like and what its captions say: the recording with a take in place of a passage,
// as a WAV file, and its words as an .srt. Pure: no DOM and no decoder. Unit tested in retakeAudio.test.ts.
//
// All audio here is mono 16-bit PCM at RETAKE_RATE, so parts join sample by sample and a time in the
// workflow is a place in the file.
import { buildSrt } from "../../../api/src/captions";
import { wavFile } from "../recorder/wav";
import type { RetakeWord, TimeRange } from "./retakeWorkflow";

export const RETAKE_RATE = 48000;
/** How long the audio takes to fade out before a join and in after it, so that it does not click. */
const FADE_FRAMES = 0.005 * RETAKE_RATE;

const frame = (seconds: number) => Math.round(seconds * RETAKE_RATE);

/** start..end of some audio, without copying it. */
export const slice = (samples: Int16Array, { start, end }: TimeRange): Int16Array => samples.subarray(frame(start), frame(end));

/**
 * The recording with a take in place of the selection. The fades are inside the audio on either side
 * of a join, so the result is exactly as long as its parts.
 */
export function replacePassage(original: Int16Array, selection: TimeRange, take: Int16Array): Int16Array {
  const parts = [original.subarray(0, frame(selection.start)), take, original.subarray(frame(selection.end))].filter((part) => part.length > 0);
  const output = new Int16Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  parts.forEach((part, n) => {
    output.set(part, at);
    const end = at + part.length;
    const fade = Math.min(FADE_FRAMES, Math.floor(part.length / 2));
    for (let i = 0; i < fade; i++) {
      const gain = i / fade;
      if (n > 0) output[at + i] = Math.round(output[at + i]! * gain);
      if (n < parts.length - 1) output[end - 1 - i] = Math.round(output[end - 1 - i]! * gain);
    }
    at = end;
  });
  return output;
}

export const wavOf = (samples: Int16Array, name: string): File => wavFile([samples.slice().buffer], RETAKE_RATE, name);

/** Captions as the export worker writes them (this is its code), or undefined when there are no words. */
export function captionsOf(words: readonly RetakeWord[], name: string): File | undefined {
  const srt = buildSrt(words.map((word) => ({ ...word, confidence: 1 })), []);
  return srt ? new File([srt], name, { type: "application/x-subrip" }) : undefined;
}

/** Where someone is speaking in a take: from the first to the last 20 ms within 30 dB of its loudest. */
export function spokenRange(samples: Int16Array): TimeRange {
  const block = 0.02 * RETAKE_RATE;
  const levels: number[] = [];
  for (let at = 0; at < samples.length; at += block) {
    const part = samples.subarray(at, at + block);
    levels.push(Math.sqrt(part.reduce((sum, x) => sum + x * x, 0) / part.length));
  }
  const quietest = levels.reduce((loudest, level) => Math.max(loudest, level), 0) * 10 ** (-30 / 20);
  const spoken = levels.flatMap((level, n) => (level >= quietest ? [n] : []));
  return { start: ((spoken[0] ?? 0) * block) / RETAKE_RATE, end: Math.min(((spoken.at(-1) ?? 0) + 1) * block, samples.length) / RETAKE_RATE };
}

/**
 * Caption words for a take that reads `text`: laid end to end over the part where someone is speaking,
 * longer words taking longer. An estimate, because takes are not transcribed.
 */
export function estimateWords(text: string, samples: Int16Array, speaker?: string): RetakeWord[] {
  const texts = text.split(/\s+/).filter(Boolean);
  const { start, end } = spokenRange(samples);
  const perLetter = (end - start) / texts.join("").length;
  let letters = 0;
  return texts.map((word) => {
    const from = start + letters * perLetter;
    letters += word.length;
    return { text: word, start: from, end: start + letters * perLetter, ...(speaker ? { speaker } : {}) };
  });
}
