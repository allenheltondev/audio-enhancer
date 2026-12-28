// For the tests: WAV files with known samples, and readers for the generated files. The readers are
// written from the formats, not with the app's code, so that they can catch its mistakes.
import { expect } from "vitest";
import { wavHeader } from "../recorder/wav";

/** A 16-bit WAV of `frames` samples. The right side of a stereo one is the left's negative. */
export function wavOf(frames: number, sample: (i: number) => number, { rate = 1000, channels = 1 } = {}): Promise<ArrayBuffer> {
  const pcm = Int16Array.from({ length: frames * channels }, (_, i) => sample(Math.floor(i / channels)) * (i % channels ? -1 : 1));
  return new Blob([wavHeader(rate, pcm.byteLength, channels), pcm]).arrayBuffer();
}

/** The samples of a 16-bit PCM WAV file (interleaved), and its length in seconds. */
export async function readWavFile(file: Blob) {
  const view = new DataView(await file.arrayBuffer());
  const tag = (at: number) => String.fromCharCode(...[0, 1, 2, 3].map((i) => view.getUint8(at + i)));
  expect([tag(0), tag(8), tag(12), tag(36)]).toEqual(["RIFF", "WAVE", "fmt ", "data"]);
  expect([view.getUint32(4, true), view.getUint32(40, true)]).toEqual([view.byteLength - 8, view.byteLength - 44]);
  expect([view.getUint16(20, true), view.getUint16(34, true)]).toEqual([1, 16]); // PCM, 16 bits
  const channels = view.getUint16(22, true);
  const rate = view.getUint32(24, true);
  const samples = Array.from({ length: (view.byteLength - 44) / 2 }, (_, i) => view.getInt16(44 + 2 * i, true));
  return { channels, rate, seconds: samples.length / channels / rate, samples };
}

/** The cues of a SubRip file: [start, end, text], in seconds. */
export async function readSrtFile(file: Blob): Promise<[number, number, string][]> {
  const seconds = (time: string) => {
    const [, h, m, s, ms] = /^(\d\d):(\d\d):(\d\d),(\d\d\d)$/.exec(time)!.map(Number);
    return (h! * 3_600_000 + m! * 60_000 + s! * 1000 + ms!) / 1000;
  };
  return (await file.text()).trim().split("\n\n").map((cue, i) => {
    const [number, timing, ...lines] = cue.split("\n");
    expect(number).toBe(String(i + 1));
    const [start, end] = timing!.split(" --> ");
    return [seconds(start!), seconds(end!), lines.join(" ")];
  });
}
