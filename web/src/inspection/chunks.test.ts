import { describe, expect, it } from "vitest";
import { wavHeader } from "../recorder/wav";
import { PIECE_BYTES, type Decoder } from "../timeline/decode";
import { readChunks, type ChunkAudio } from "./chunks";
import { chunksOf } from "./runner";

const RATE = 8000;
const noDecoder: Decoder = () => { throw new Error("no decoder for WAV"); };

/** A scan of `seconds` of audio that can be canceled, recording the progress reported. */
function scanOf(seconds: number, chunkSeconds = 30) {
  const scan = {
    canceled: false, progress: [] as number[],
    chunks: chunksOf(seconds, chunkSeconds),
    isCancelled: () => scan.canceled,
    reportProgress: (fraction: number) => { scan.progress.push(fraction); },
  };
  return scan;
}

/** Samples per read of the stream below: an odd number, so reads do not line up with pieces or chunks. */
const READ = 32_001;
/** A mono WAV made up as it is read, whose sample n is `sample(n)` (16 bit), and how much of it was read. */
function wavStream(seconds: number, sample: (n: number) => number) {
  const total = seconds * RATE;
  const source = { samplesRead: 0, canceled: false, stream: undefined as unknown as ReadableStream<Uint8Array> };
  source.stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array(wavHeader(RATE, total * 2))); },
    pull(controller) {
      const pcm = new Int16Array(Math.min(READ, total - source.samplesRead));
      for (let i = 0; i < pcm.length; i++) pcm[i] = sample(source.samplesRead + i);
      source.samplesRead += pcm.length;
      if (pcm.length) controller.enqueue(new Uint8Array(pcm.buffer));
      else controller.close();
    },
    cancel() { source.canceled = true; },
  });
  return source;
}

describe("readChunks", () => {
  it("deals the audio out along the chunks, sample for sample, whatever the pieces it was read in", async () => {
    const scan = scanOf(305, 40); // 4.9 MB: three pieces, and a last chunk of 25 s
    let wrong = 0;
    const seen: [number, number][] = [];
    await readChunks(scan, wavStream(305, (n) => n % 30_011).stream, noDecoder, ({ chunk, sampleRate, channels }) => {
      seen.push([chunk.index, channels[0]!.length / sampleRate]);
      channels[0]!.forEach((x, i) => { if (Math.round(x * 32768) !== (chunk.startSeconds * RATE + i) % 30_011) wrong++; });
    });
    expect(seen).toEqual([[0, 40], [1, 40], [2, 40], [3, 40], [4, 40], [5, 40], [6, 40], [7, 25]]);
    expect(wrong).toBe(0);
    expect(scan.progress).toEqual([1, 2, 3, 4, 5, 6, 7, 8].map((n) => n / 8));
  });

  it("holds one chunk and one piece of an hour, and lets the page have a turn between chunks", async () => {
    const scan = scanOf(3600);
    const source = wavStream(3600, () => 1000);
    let turns = 0;
    const other = new MessageChannel(); // stands in for input and painting
    other.port1.onmessage = () => { turns++; other.port2.postMessage(null); };
    other.port2.postMessage(null);
    let visits = 0;
    let turnsBefore = -1;
    let blocked = 0;
    let largest = 0;
    let ahead = 0;
    await readChunks(scan, source.stream, noDecoder, ({ chunk, channels }) => {
      visits++;
      if (turns === turnsBefore) blocked++;
      turnsBefore = turns;
      largest = Math.max(largest, channels[0]!.length);
      ahead = Math.max(ahead, source.samplesRead - chunk.endSeconds * RATE);
    });
    other.port1.close();
    expect(visits).toBe(120);
    expect(blocked).toBe(0);
    expect(largest).toBe(30 * RATE);
    // The file is never read further ahead of the checks than one piece (and the reads that complete it).
    expect(ahead * 2).toBeLessThan(PIECE_BYTES + 3 * READ * 2);
  });

  it("stops reading when the scan is canceled", async () => {
    const scan = scanOf(3600);
    const source = wavStream(3600, () => 1000);
    const visited: number[] = [];
    await expect(readChunks(scan, source.stream, noDecoder, ({ chunk }) => {
      visited.push(chunk.index);
      if (chunk.index === 5) scan.canceled = true;
    })).rejects.toThrow("canceled");
    expect(visited).toEqual([0, 1, 2, 3, 4, 5]);
    expect(source.canceled).toBe(true);
    expect(source.samplesRead).toBeLessThan(400 * RATE);
  });

  it("joins decoded pieces that overlap, with no gap and nothing of a decoder's warm-up", async () => {
    // MPEG-1 Layer III frames of 417 bytes, 1152 samples at 44.1 kHz. The stand-in decoder makes them a
    // tenth as many samples (115.2, so joins fall between samples), each valued by its frame's number,
    // except the first two frames of a piece from the middle of the file, which it gets wrong as real ones do.
    const frames = 12_000;
    const bytes = new Uint8Array(frames * 417);
    for (let n = 0; n < frames; n++) {
      bytes.set([0xff, 0xfb, 0x90, 0x64, n >> 8, n & 0xff], n * 417);
    }
    let pieces = 0;
    const decoder: Decoder = async (piece) => {
      pieces++;
      const out = new Float32Array(Math.round((piece.length / 417) * 115.2));
      for (let i = 0; i < out.length; i++) { const at = Math.floor(i / 115.2) * 417; out[i] = (piece[at + 4]! << 8 | piece[at + 5]!) + 1; }
      if (pieces > 1) out.fill(0, 0, Math.floor(2 * 115.2));
      return { channels: [out], sampleRate: 4410 };
    };
    const seconds = (frames * 1152) / 44100;
    const values: number[] = [];
    await readChunks(scanOf(seconds), new Blob([bytes]).stream(), decoder, ({ channels }) => { for (const x of channels[0]!) values.push(x); });
    expect(pieces).toBeGreaterThan(2);
    expect(values.length).toBe(Math.round(seconds * 4410));
    expect(values.findIndex((x, i) => Math.abs(x - (Math.floor(i / 115.2) + 1)) > 1)).toBe(-1);
  });

  it("gives what there is when the audio is shorter than expected", async () => {
    const seen: ChunkAudio[] = [];
    await readChunks(scanOf(100), wavStream(65, () => 1).stream, noDecoder, (audio) => { seen.push(audio); });
    expect(seen.map((audio) => audio.channels[0]!.length / RATE)).toEqual([30, 30, 5]);
  });

  it("fails when there is no audio at all, and when a visitor throws", async () => {
    await expect(readChunks(scanOf(100), wavStream(0, () => 1).stream, noDecoder, () => {})).rejects.toThrow("no audio");
    const source = wavStream(3600, () => 1);
    await expect(readChunks(scanOf(3600), source.stream, noDecoder, () => { throw new Error("broken check"); })).rejects.toThrow("broken check");
    expect(source.canceled).toBe(true);
  });
});
