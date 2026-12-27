// The files a retake ends in: the recording as a WAV with the committed take in the passage's place, and its
// captions. They are made here, from samples, because the export worker does not know about retakes.
//
// Pure: everything works on samples already in memory, so it is tested on plain arrays. Downloading and
// decoding are in renderRetake.ts. The captions are laid out by the API's own code (pure TypeScript), so they
// read the same as those of any other export.
import { buildSrt } from "../../../api/src/captions";
import type { Word } from "../api/types";
import { toPcm16, wavHeader } from "../recorder/wav";
import { parseWav, wavSamples } from "../timeline/decode";
import type { RetakeWorkflow, Span } from "./retakeWorkflow";

/** 16-bit samples as they sit in a WAV file: the channels of each frame side by side. */
export interface Pcm { sampleRate: number; channels: number; samples: Int16Array<ArrayBuffer> }

export interface RetakeFiles { audio: File; captions: File }

/** Length of the crossfade at each join: the same as the export worker's (api/src/render.ts). */
const FADE_SECONDS = 0.01;
/** What is more than 30 dB below a take's loudest moment is the room, not the voice. */
const VOICE_FLOOR = 10 ** (-30 / 20);

export const pcmSeconds = ({ sampleRate, channels, samples }: Pcm) => samples.length / channels / sampleRate;

/** Decoded audio (an array of floats per channel) as 16-bit samples. */
export function toPcm(channels: readonly Float32Array[], sampleRate: number): Pcm {
  const samples = new Int16Array((channels[0]?.length ?? 0) * channels.length);
  interleave(channels, samples, 0);
  return { sampleRate, channels: channels.length, samples };
}

function interleave(channels: readonly Float32Array[], into: Int16Array, frame: number): void {
  channels.forEach((channel, c) => {
    toPcm16(channel).forEach((x, i) => { into[(frame + i) * channels.length + c] = x; });
  });
}

/** The samples of a WAV file; undefined for anything else. Those of a 16-bit file are used in place, untouched. */
export function readWav(file: ArrayBuffer): Pcm | undefined {
  const bytes = new Uint8Array(file);
  const format = parseWav(bytes);
  if (!format || format === "more") return undefined;
  const { channels, sampleRate, bits, dataOffset, dataSize } = format;
  const frameBytes = (channels * bits) / 8;
  // A file written as it was recorded can say 0 here, or more than there is.
  const frames = Math.floor(Math.min(dataSize || Infinity, bytes.length - dataOffset) / frameBytes);
  if (format.format === 1 && bits === 16 && dataOffset % 2 === 0) {
    return { sampleRate, channels, samples: new Int16Array(file, dataOffset, frames * channels) };
  }
  // Any other sample format is converted a piece at a time, so a long file is never in memory as floats.
  const samples = new Int16Array(frames * channels);
  const piece = 1 << 16;
  for (let at = 0; at < frames; at += piece) {
    const from = dataOffset + at * frameBytes;
    interleave(wavSamples(bytes.subarray(from, from + Math.min(piece, frames - at) * frameBytes), format), samples, at);
  }
  return { sampleRate, channels, samples };
}

/** Where in a take somebody speaks: from the first to the last moment that is not just the room. The whole take when nobody does. */
export function voiceSpan(take: Pcm): Span {
  const { sampleRate, channels, samples } = take;
  const block = Math.round(sampleRate / 100) * channels;
  const peaks: number[] = [];
  for (let at = 0; at < samples.length; at += block) {
    peaks.push(samples.subarray(at, at + block).reduce((peak, x) => Math.max(peak, Math.abs(x)), 0));
  }
  const floor = VOICE_FLOOR * peaks.reduce((a, b) => Math.max(a, b), 0);
  let first = peaks.length;
  let last = -1;
  peaks.forEach((peak, b) => { if (peak > floor) { first = Math.min(first, b); last = b; } });
  if (last < 0) return { start: 0, end: pcmSeconds(take) };
  return { start: (first * block) / channels / sampleRate, end: Math.min(samples.length, (last + 1) * block) / channels / sampleRate };
}

/** The words said in a passage. The slack is for times that went through rounding, as in transcript/cuts.ts. */
export const wordsIn = (words: readonly Word[], { start, end }: Span): Word[] =>
  words.filter((word) => word.start >= start - 0.0005 && word.end <= end + 0.0005);

/**
 * Words for a take nobody has transcribed. A retake reads the passage again, so it gets the passage's own words, moved
 * and stretched to where the voice is in the take. The text is wrong if the passage was reworded.
 */
export function wordsForTake(passage: readonly Word[], voice: Span): Word[] {
  const first = passage[0];
  const last = passage[passage.length - 1];
  if (!first || !last) return [];
  const scale = last.end > first.start ? (voice.end - voice.start) / (last.end - first.start) : 0;
  const move = (time: number) => voice.start + (time - first.start) * scale;
  return passage.map((word) => ({ ...word, start: move(word.start), end: move(word.end) }));
}

/**
 * The recording's samples with the kept part of a take in the passage's place, as parts to write one after the other.
 *
 * Each join gets a short equal-power crossfade centered on it, made from what each side has just past the join, so there
 * is no click and the length is exactly the recording minus the passage plus the kept part. Outside the crossfades every
 * sample is the recording's or the take's own. The parts before and after are views, so a long recording is not copied.
 */
export function spliceTake(recording: Pcm, passage: Span, take: Pcm, trim: Span): Int16Array<ArrayBuffer>[] {
  const { sampleRate, channels, samples } = recording;
  const frames = samples.length / channels;
  const frame = (seconds: number) => Math.round(seconds * sampleRate);
  const start = Math.min(frames, frame(passage.start));
  const end = Math.min(frames, frame(passage.end));
  const first = frame(trim.start);
  const kept = frame(trim.end) - first;
  // Shorter where a side does not have enough audio for it.
  const half = Math.floor((FADE_SECONDS * sampleRate) / 2);
  const lead = Math.min(half, start, kept >> 1);
  const tail = Math.min(half, frames - end, kept >> 1);

  const joined = new Int16Array((lead + kept + tail) * channels);
  /** A sample of either: silence outside it, and a mono take is on every channel. */
  const at = (pcm: Pcm, n: number, c: number) => pcm.samples[n * pcm.channels + Math.min(c, pcm.channels - 1)] ?? 0;
  for (let k = 0; k < kept; k++) for (let c = 0; c < channels; c++) joined[(lead + k) * channels + c] = at(take, first + k, c);
  /** Fades from `out` to `into` over `n` frames either side of `join`, a frame of the kept part. */
  const crossfade = (n: number, join: number, out: Pcm, outAt: number, into: Pcm, intoAt: number) => {
    for (let k = -n; k < n; k++) {
      const angle = ((Math.PI / 2) * (k + n + 0.5)) / (2 * n);
      for (let c = 0; c < channels; c++) {
        const x = Math.round(at(out, outAt + k, c) * Math.cos(angle) + at(into, intoAt + k, c) * Math.sin(angle));
        joined[(lead + join + k) * channels + c] = Math.max(-32768, Math.min(32767, x));
      }
    }
  };
  crossfade(lead, 0, recording, start, take, first);
  crossfade(tail, kept, take, first + kept, recording, end);
  return [samples.subarray(0, (start - lead) * channels), joined, samples.subarray((end + tail) * channels)];
}

/** The WAV and the captions of a workflow as it stands. `take` is the committed take's audio, at the recording's sample rate. */
export function retakeFiles(workflow: RetakeWorkflow, recording: Pcm, take: Pcm | undefined, name: string): RetakeFiles {
  const { selection, takes, committedTakeId } = workflow.snapshot();
  const committed = takes.find(({ id }) => id === committedTakeId);
  // Never the original in the name of a take: the captions would not match it.
  if (committed && !take) throw new Error("The audio of the take in use is missing.");
  const parts = committed && selection && take ? spliceTake(recording, selection, take, committed.trim) : [recording.samples];
  const dataBytes = parts.reduce((n, part) => n + part.byteLength, 0);
  const words = workflow.exportPlan("wav").captionWords.map((word) => ({ confidence: 1, ...word }));
  return {
    audio: new File([wavHeader(recording.sampleRate, dataBytes, recording.channels), ...parts], `${name}.wav`, { type: "audio/wav" }),
    captions: new File([buildSrt(words, [])], `${name}.srt`, { type: "application/x-subrip" }),
  };
}
