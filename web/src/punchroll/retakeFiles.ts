// The files a retake gives: the recording as a WAV with the committed take in it, and its captions.
// Pure: the decoder is passed in. Tested in retakeFiles.test.ts against times worked out by hand.
import { buildSrt } from "../../../api/src/captions";
import { peakOf, wavHeader } from "../recorder/wav";
import { id3Size, mp3FrameAt, parseFlac, parseWav, wavSamples } from "../timeline/decode";
import type { CaptionWord, Range, RetakeWorkflow } from "./retakeWorkflow";

/** Decoded audio: the samples of each channel, 1 being full scale. */
export interface Sound { sampleRate: number; channels: readonly Float32Array[] }

/** Decodes a whole file, resampled to `sampleRate`. */
export type Decode = (file: ArrayBuffer, sampleRate: number) => Promise<Sound>;

/** How long the audio fades on either side of a join: inside it, so there is no click and no change of length. */
const FADE_SECONDS = 0.005;

export const secondsOf = ({ sampleRate, channels }: Sound) => (channels[0]?.length ?? 0) / sampleRate;

/** Frames of a sound, from (inclusive) and to (exclusive). */
interface Part { sound: Sound; from: number; to: number }

/**
 * The recording as the workflow has it now, at the original's sample rate, and its captions, cut
 * into the same cues as the export worker's. `takes` holds each take's audio by its id.
 */
export async function retakeFiles(workflow: RetakeWorkflow, original: ArrayBuffer, takes: ReadonlyMap<string, ArrayBuffer>, decode: Decode):
  Promise<{ audio: Blob; captions: Blob }> {
  const { selection, takes: list, committedTakeId } = workflow.snapshot();
  const sound = await openSound(original, decode);
  const part = (of: Sound, start: number, end: number): Part => {
    const frame = (seconds: number) => Math.min(Math.round(seconds * of.sampleRate), of.channels[0]!.length);
    return { sound: of, from: frame(start), to: frame(end) };
  };
  let parts = [part(sound, 0, Infinity)];
  const take = list.find(({ id }) => id === committedTakeId);
  if (take && selection) {
    const recorded = takes.get(take.id);
    if (!recorded) throw new Error("The audio of the take in use is missing. Use another take, or record it again.");
    const taken = await openSound(recorded, decode, sound.sampleRate);
    parts = [part(sound, 0, selection.start), part(taken, take.trim.start, take.trim.end), part(sound, selection.end, Infinity)];
  }
  const words = workflow.exportPlan("wav").captionWords.map((word) => ({ confidence: 1, ...word })); // captions do not look at confidence
  return {
    audio: joinedWav(parts.filter(({ from, to }) => to > from), sound.sampleRate, sound.channels.length),
    captions: new Blob([buildSrt(words, [])], { type: "application/x-subrip" }),
  };
}

/**
 * The parts one after the other as a 16-bit WAV. It undoes exactly what readWav does, so what is kept
 * of a 16-bit original keeps its samples, except in the fades.
 */
function joinedWav(parts: readonly Part[], sampleRate: number, channels: number): Blob {
  const pcm = new Int16Array(channels * parts.reduce((sum, { from, to }) => sum + to - from, 0));
  let at = 0;
  parts.forEach(({ sound, from, to }, k) => {
    const fade = Math.min(Math.round(FADE_SECONDS * sampleRate), (to - from) >> 1);
    for (let i = from; i < to; i++) {
      const fromJoin = Math.min(k > 0 ? i - from : Infinity, k < parts.length - 1 ? to - 1 - i : Infinity);
      const gain = fromJoin < fade ? Math.sin((Math.PI / 2) * (fromJoin + 0.5) / fade) : 1;
      for (let c = 0; c < channels; c++) {
        const samples = sound.channels[c] ?? sound.channels[0]!; // a mono take plays on both sides
        pcm[at++] = Math.max(-32768, Math.min(32767, Math.round(samples[i]! * gain * 32768)));
      }
    }
  });
  return new Blob([wavHeader(sampleRate, pcm.byteLength, channels), pcm], { type: "audio/wav" });
}

/** A file's samples at its own sample rate, or at the one given. Read directly from a WAV that has that rate. */
export async function openSound(file: ArrayBuffer, decode: Decode, sampleRate = sampleRateOf(file)): Promise<Sound> {
  const wav = readWav(file);
  return wav?.sampleRate === sampleRate ? wav : decode(file, sampleRate);
}

/** The samples of a WAV file at its own sample rate, or undefined when it is not one. */
export function readWav(file: ArrayBuffer): Sound | undefined {
  const bytes = new Uint8Array(file);
  const format = parseWav(bytes);
  if (!format || format === "more") return undefined;
  return { sampleRate: format.sampleRate, channels: wavSamples(bytes.subarray(format.dataOffset, format.dataOffset + format.dataSize), format) };
}

/** A file's own sample rate, or 48 kHz for a format this cannot read it from (M4A). */
function sampleRateOf(file: ArrayBuffer): number {
  const bytes = new Uint8Array(file);
  const header = parseWav(bytes) ?? parseFlac(bytes);
  if (header && header !== "more") return header.sampleRate;
  const tag = id3Size(bytes);
  return (tag !== "more" && mp3FrameAt(bytes, tag)?.sampleRate) || 48000;
}

/**
 * The words of a take, timed by estimate, as nothing recognizes speech in the browser: `text` spread
 * over the take from its first sound to its last, a longer word taking more of it.
 */
export function estimateWords(text: string, take: Sound, speaker?: string): CaptionWord[] {
  const texts = text.split(/\s+/).filter(Boolean);
  const { start, end } = soundingRange(take);
  const size = (word: string) => word.length + 1; // with the gap after it
  const unit = (end - start) / texts.reduce((sum, word) => sum + size(word), 0);
  let at = start;
  return texts.map((word) => {
    const from = at;
    at += size(word) * unit;
    return { text: word, start: from, end: at, ...(speaker ? { speaker } : {}) };
  });
}

/** From the first to the last 20 ms of a take within 26 dB of its loudest: without the silence around the voice. */
function soundingRange({ sampleRate, channels }: Sound): Range {
  const samples = channels[0]!;
  const block = Math.max(1, Math.round(0.02 * sampleRate));
  const quiet = peakOf(samples) / 20;
  let first = -1;
  let last = samples.length;
  for (let i = 0; i < samples.length; i += block) {
    if (peakOf(samples.subarray(i, i + block)) <= quiet) continue;
    if (first < 0) first = i;
    last = Math.min(i + block, samples.length);
  }
  return { start: Math.max(0, first) / sampleRate, end: last / sampleRate };
}
