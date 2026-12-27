// Makes a retake's files in the browser: downloads the recording, decodes what is not a WAV already and hands
// the samples to retakeFiles.ts.
import { WHOLE_MAX_BYTES } from "../timeline/decode";
import { readWav, retakeFiles, toPcm, type Pcm, type RetakeFiles } from "./retakeFiles";
import type { RetakeWorkflow } from "./retakeWorkflow";

/** What a recording that is not a WAV is decoded at: the rate most microphones run at, so few takes need resampling. */
const DECODE_RATE = 48_000;

/** Decodes a whole file, resampled to `sampleRate`. */
async function decode(file: ArrayBuffer, sampleRate: number): Promise<Pcm> {
  const context = new OfflineAudioContext(1, 1, sampleRate);
  const audio = await context.decodeAudioData(file.slice(0)); // a copy: decoding takes the buffer away
  return toPcm(Array.from({ length: audio.numberOfChannels }, (_, c) => audio.getChannelData(c)), audio.sampleRate);
}

/** The WAV and captions of the workflow as it stands. `takeWav` is the WAV file of the take in use, if there is one. */
export async function renderRetake(workflow: RetakeWorkflow, recordingUrl: string, takeWav: ArrayBuffer | undefined, name: string): Promise<RetakeFiles> {
  const response = await fetch(recordingUrl);
  if (!response.ok) throw new Error(`The recording could not be downloaded (${response.status}).`);
  const file = await response.arrayBuffer();
  let recording = readWav(file);
  if (!recording) {
    // Decoded audio is many times the size of the file, and decoding is all at once.
    if (file.byteLength > WHOLE_MAX_BYTES) throw new Error("This recording is too long to export here. Upload it as a WAV to retake parts of it.");
    recording = await decode(file, DECODE_RATE);
  }
  let take = takeWav && readWav(takeWav);
  if (takeWav && take && take.sampleRate !== recording.sampleRate) take = await decode(takeWav, recording.sampleRate);
  return retakeFiles(workflow, recording, take, name);
}
