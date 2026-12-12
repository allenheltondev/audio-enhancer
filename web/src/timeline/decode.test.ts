// Reading audio a piece at a time: the header and frame parsers, and placing pieces on the timeline.
import { describe, expect, it } from "vitest";
import {
  TooLarge, flacFrameAt, id3Size, mp3FrameAt, mp3InfoDelay, parseFlac, parseWav, streamPeaks, wavSamples, type Decoder,
} from "./decode";
import { PeakBuilder } from "./waveform";

const streamOf = (bytes: Uint8Array, piece = 1000) => new ReadableStream<Uint8Array>({
  start(controller) {
    for (let i = 0; i < bytes.length; i += piece) controller.enqueue(bytes.slice(i, i + piece));
    controller.close();
  },
});

function wav(channels: number, rate: number, frames: number, sample: (i: number, c: number) => number): Uint8Array {
  const data = frames * channels * 2;
  const b = new Uint8Array(44 + data);
  const v = new DataView(b.buffer);
  b.set([..."RIFF"].map((c) => c.charCodeAt(0)), 0);
  v.setUint32(4, 36 + data, true);
  b.set([..."WAVEfmt "].map((c) => c.charCodeAt(0)), 8);
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, channels, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * channels * 2, true);
  v.setUint16(32, channels * 2, true);
  v.setUint16(34, 16, true);
  b.set([..."data"].map((c) => c.charCodeAt(0)), 36);
  v.setUint32(40, data, true);
  for (let i = 0; i < frames; i++) for (let c = 0; c < channels; c++) v.setInt16(44 + (i * channels + c) * 2, sample(i, c) * 32767, true);
  return b;
}

describe("PeakBuilder", () => {
  it("places pieces by their start time and merges overlapping buckets", () => {
    const peaks = new PeakBuilder(10)
      .add([new Float32Array([0.5, -0.5])], 10, 0) // buckets 0, 1
      .add([new Float32Array([0.9, -0.2])], 10, 0.3) // buckets 3, 4
      .add([new Float32Array([0.7])], 10, 0.05) // inside bucket 0
      .peaks();
    expect([...peaks.max].map((x) => Math.round(x * 10) / 10)).toEqual([0.7, -0.5, 0, 0.9, -0.2]);
    expect([...peaks.min].map((x) => Math.round(x * 10) / 10)).toEqual([0.5, -0.5, 0, 0.9, -0.2]); // bucket 2 untouched: silence
  });
  it("skips leading samples and ignores audio placed before time 0", () => {
    const peaks = new PeakBuilder(10).add([new Float32Array([1, 1, 0.25])], 10, -0.1, 1).peaks();
    expect([...peaks.max]).toEqual([1, 0.25]); // the first sample (at -0.1 s) skipped
  });
  it("grows for long recordings", () => {
    const samples = new Float32Array(8000 * 60).fill(0.1);
    expect(new PeakBuilder(200).add([samples], 8000, 3540).peaks().max.length).toBe(200 * 3600);
  });
});

describe("WAV", () => {
  it("reads the format, and samples as floats per channel", () => {
    const b = wav(2, 8000, 4, (i, c) => (c ? -0.5 : i / 4));
    const format = parseWav(b);
    expect(format).toEqual({ format: 1, channels: 2, sampleRate: 8000, bits: 16, dataOffset: 44, dataSize: 16 });
    const channels = wavSamples(b.subarray(44), format as Exclude<typeof format, "more" | undefined>);
    expect([...channels[0]!].map((x) => Math.round(x * 100) / 100)).toEqual([0, 0.25, 0.5, 0.75]);
    expect(channels[1]![0]).toBeCloseTo(-0.5, 3);
    expect(parseWav(b.subarray(0, 30))).toBe("more");
    expect(parseWav(new Uint8Array(64))).toBeUndefined();
  });
  it("streams into peaks without a decoder, in pieces that split sample frames", async () => {
    const b = wav(2, 8000, 8000 * 3, (i) => (i >= 8000 && i < 16000 ? 0.8 : 0.1));
    const never: Decoder = () => { throw new Error("no decoder for WAV"); };
    const peaks = await streamPeaks(streamOf(b, 777), never, { rate: 10, pieceBytes: 3001 });
    expect(peaks.max.length).toBe(30);
    expect([...peaks.max].map((x) => Math.round(x * 10) / 10)).toEqual([...Array(10).fill(0.1), ...Array(10).fill(0.8), ...Array(10).fill(0.1)]);
  });
});

// ---- FLAC: a fake stream of valid frame headers (and filler), decoded by a fake decoder.
function crc8(b: number[]): number {
  let crc = 0;
  for (const x of b) {
    crc ^= x;
    for (let k = 0; k < 8; k++) crc = crc & 0x80 ? ((crc << 1) ^ 0x07) & 0xff : (crc << 1) & 0xff;
  }
  return crc;
}
/** A fixed-blocksize frame header (block size 4096: code 12, sample rate from STREAMINFO: code 0), frame number < 128. */
const flacHeader = (n: number) => { const h = [0xff, 0xf8, 0xc0, 0x08, n]; return [...h, crc8(h)]; };
function flacStream(frames: number, filler: number): Uint8Array {
  const info = new Array(18).fill(0);
  info[2] = 0x10; info[3] = 0x00; // max block size 4096
  info[10] = 0x00; info[11] = 0x1f; info[12] = 0x40; // 8000 Hz << 4 ... (20 bits: 0x01f40)
  const bytes = [0x66, 0x4c, 0x61, 0x43, 0x00, 0, 0, 18, ...info];
  // Rearrange: STREAMINFO is min block(2) max block(2) min frame(3) max frame(3) rate(20 bits)...
  bytes[8 + 0] = 0x10; bytes[8 + 1] = 0x00; bytes[8 + 2] = 0x10; bytes[8 + 3] = 0x00;
  bytes[8 + 10] = 0x01; bytes[8 + 11] = 0xf4; bytes[8 + 12] = 0x00;
  // A padding block, which is dropped from the header put in front of each piece.
  bytes[4] = 0x00;
  bytes.push(0x81, 0, 0, 4, 0, 0, 0, 0);
  for (let n = 0; n < frames; n++) bytes.push(...flacHeader(n), ...new Array(filler).fill(n + 1));
  return new Uint8Array(bytes);
}

describe("FLAC", () => {
  const b = flacStream(40, 3000);
  const stream = parseFlac(b);
  it("reads STREAMINFO and finds where the frames start", () => {
    expect(stream).toMatchObject({ sampleRate: 8000, blockSize: 4096, audioOffset: 8 + 18 + 4 + 4 });
    expect((stream as { header: Uint8Array }).header.length).toBe(4 + 4 + 18);
    expect(parseFlac(b.subarray(0, 20))).toBe("more");
  });
  it("recognizes frame headers by sync and CRC-8, with their sample position", () => {
    const s = stream as Exclude<typeof stream, "more" | undefined>;
    expect(flacFrameAt(b, s.audioOffset, s)).toBe(0);
    expect(flacFrameAt(b, s.audioOffset + 3006, s)).toBe(4096);
    expect(flacFrameAt(b, s.audioOffset + 1, s)).toBeUndefined();
    const damaged = b.slice();
    damaged[s.audioOffset + 3006 + 5]! ^= 1;
    expect(flacFrameAt(damaged, s.audioOffset + 3006, s)).toBeUndefined();
  });
  it("is decoded in pieces cut at frames, each placed at its first frame's sample", async () => {
    const pieces: number[] = [];
    // Each frame decodes to 4096 samples at 8 kHz whose value is its frame number / 100.
    const decoder: Decoder = async (piece) => {
      const s = parseFlac(piece) as Exclude<ReturnType<typeof parseFlac>, "more" | undefined>;
      const values: number[] = [];
      for (let i = s.audioOffset; i < piece.length; i++) {
        const at = flacFrameAt(piece, i, s);
        if (at !== undefined) values.push(at / 4096);
      }
      pieces.push(values[0]!);
      const out = new Float32Array(values.length * 4096);
      values.forEach((n, k) => out.fill(n / 100, k * 4096, (k + 1) * 4096));
      return { channels: [out], sampleRate: 8000 };
    };
    const peaks = await streamPeaks(streamOf(b, 500), decoder, { rate: 8000 / 4096, pieceBytes: 20000 });
    expect(pieces.length).toBeGreaterThan(3);
    expect(peaks.max.length).toBe(40);
    expect([...peaks.max].map((x) => Math.round(x * 100))).toEqual(Array.from({ length: 40 }, (_, n) => n));
  });
});

describe("MP3", () => {
  // MPEG-1 Layer III, 128 kbit/s, 44.1 kHz, no padding: 417 bytes.
  const header = [0xff, 0xfb, 0x90, 0x64];
  it("reads frame headers", () => {
    expect(mp3FrameAt(new Uint8Array(header), 0)).toEqual({ length: 417, samples: 1152, sampleRate: 44100 });
    expect(mp3FrameAt(new Uint8Array([0xff, 0xfb, 0x92, 0x64]), 0)!.length).toBe(418); // padded
    expect(mp3FrameAt(new Uint8Array([0xff, 0xf3, 0x90, 0x64]), 0)).toEqual({ length: 261, samples: 576, sampleRate: 22050 }); // MPEG-2, 80k
    expect(mp3FrameAt(new Uint8Array([0xff, 0xfd, 0x90, 0x64]), 0)).toBeUndefined(); // Layer II
    expect(mp3FrameAt(new Uint8Array([0xff, 0xfb, 0xf0, 0x64]), 0)).toBeUndefined(); // bad bitrate
  });
  it("skips an ID3v2 tag", () => {
    expect(id3Size(new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 2, 1]))).toBe(10 + 257);
    expect(id3Size(new Uint8Array(header.concat([0, 0, 0, 0, 0, 0])))).toBe(0);
    expect(id3Size(new Uint8Array(3))).toBe("more");
  });
  it("reads the encoder delay from a LAME Info frame", () => {
    const frame = new Uint8Array(417);
    frame.set(header);
    const tag = 4 + 32; // stereo, MPEG-1
    frame.set([..."Info"].map((c) => c.charCodeAt(0)), tag);
    frame[tag + 7] = 0x01; // frame count present
    const lame = tag + 8 + 4;
    frame.set([..."LAME"].map((c) => c.charCodeAt(0)), lame);
    frame[lame + 21] = 0x24; frame[lame + 22] = 0x00; // delay 576
    const info = mp3FrameAt(frame, 0)!;
    expect(mp3InfoDelay(frame, 0, info)).toBe(576 + 529);
    const audio = new Uint8Array(417);
    audio.set(header);
    expect(mp3InfoDelay(audio, 0, info)).toBeUndefined();
  });
  it("is decoded in pieces of whole frames, each starting two frames early and placed by frame count", async () => {
    const frames = 30;
    const b = new Uint8Array(frames * 417);
    for (let n = 0; n < frames; n++) { b.set(header, n * 417); b.fill(n + 1, n * 417 + 4, (n + 1) * 417); }
    const calls: number[] = [];
    // Each frame decodes to 1152 samples at 44.1 kHz valued by its filler byte (frame number + 1) / 100.
    const decoder: Decoder = async (piece) => {
      const n = piece.length / 417;
      calls.push(piece[4]! - 1);
      const out = new Float32Array(n * 1152);
      for (let k = 0; k < n; k++) out.fill(piece[k * 417 + 4]! / 100, k * 1152, (k + 1) * 1152);
      return { channels: [out], sampleRate: 44100 };
    };
    const peaks = await streamPeaks(streamOf(b, 1000), decoder, { rate: 44100 / 1152, pieceBytes: 417 * 8 });
    expect(calls[0]).toBe(0);
    expect(calls[1]).toBe(calls[0]! + 8 - 2); // the second piece starts two frames before its own first frame
    expect([...peaks.max].map((x) => Math.round(x * 100))).toEqual(Array.from({ length: frames }, (_, n) => n + 1));
  });
});

describe("other formats", () => {
  it("are decoded whole when small, and refused when too large to decode whole", async () => {
    const decoder: Decoder = async (bytes) => ({ channels: [new Float32Array(bytes.length).fill(0.5)], sampleRate: 100 });
    const peaks = await streamPeaks(streamOf(new Uint8Array(1000).fill(7)), decoder, { rate: 10 });
    expect(peaks.max.length).toBe(100);
    await expect(streamPeaks(streamOf(new Uint8Array(17 * 1024 * 1024).fill(7), 1 << 20), decoder)).rejects.toBeInstanceOf(TooLarge);
  });
});
