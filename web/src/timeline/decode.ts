// Reading audio files a piece at a time, for waveform peaks and the inspection: a whole hour never sits
// decoded in memory.
//
// A single decodeAudioData call on a long file is not an option: the browser decodes at the file's
// own sample rate before resampling, so an hour of 44.1 kHz stereo MP3 took about 2.7 GB in Chromium,
// even into an 8 kHz context. Instead the file is streamed and cut into pieces of a few MB:
//
// - WAV (PCM or float): the samples are read directly, no decoder at all.
// - FLAC (what enhancement writes): pieces are cut at frame boundaries (a frame header's sync code and
//   CRC-8 both check) and each is decoded with the stream's header in front of it. Every FLAC frame
//   header carries its sample position, so each piece lands exactly where it belongs.
// - MP3: frames are walked from the start (each header gives its length), pieces are cut between
//   frames and placed by frame count. Each piece starts two frames early, and those two frames'
//   output is dropped, so the bit reservoir and the decoder's warm-up do not leave a dip at the join.
//   The encoder delay from a LAME/Info header is applied the way the audio element applies it.
// - Anything else (AAC/M4A, ...): one decodeAudioData call, only for files small enough for that.
//
// Pure apart from the decoder function passed in; the parsers are unit tested in decode.test.ts.
import { PEAK_RATE, PeakBuilder, type Peaks } from "./waveform";

// ---------------------------------------------------------------------------------------------
// WAV

export interface WavFormat {
  /** 1: integer PCM, 3: IEEE float. */
  format: 1 | 3;
  channels: number;
  sampleRate: number;
  bits: number;
  /** Where the samples start, and how many bytes of them there are. */
  dataOffset: number;
  dataSize: number;
}

const ascii = (b: Uint8Array, at: number, n: number) => String.fromCharCode(...b.subarray(at, at + n));

/** The format of a WAV file from its first bytes: undefined if it is not a WAV this can read, "more" if more bytes are needed. */
export function parseWav(b: Uint8Array): WavFormat | "more" | undefined {
  if (b.length < 12) return "more";
  if (ascii(b, 0, 4) !== "RIFF" || ascii(b, 8, 4) !== "WAVE") return undefined;
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let at = 12;
  let fmt: Omit<WavFormat, "dataOffset" | "dataSize"> | undefined;
  while (at + 8 <= b.length) {
    const id = ascii(b, at, 4);
    const size = view.getUint32(at + 4, true);
    if (id === "fmt ") {
      if (at + 8 + 16 > b.length) return "more";
      let format = view.getUint16(at + 8, true);
      if (format === 0xfffe && size >= 26) {
        if (at + 8 + 26 > b.length) return "more";
        format = view.getUint16(at + 8 + 24, true); // WAVE_FORMAT_EXTENSIBLE: the sub-format's first two bytes
      }
      const bits = view.getUint16(at + 8 + 14, true);
      if (!((format === 1 && [8, 16, 24, 32].includes(bits)) || (format === 3 && (bits === 32 || bits === 64)))) return undefined;
      fmt = { format, channels: view.getUint16(at + 10, true), sampleRate: view.getUint32(at + 12, true), bits };
    } else if (id === "data") {
      return fmt && fmt.channels > 0 ? { ...fmt, dataOffset: at + 8, dataSize: size } : undefined;
    }
    at += 8 + size + (size & 1);
  }
  return "more";
}

/** Whole sample frames of `b` (raw data bytes) as one float array per channel. */
export function wavSamples(b: Uint8Array, f: WavFormat): Float32Array[] {
  const bytes = f.bits / 8;
  const frame = bytes * f.channels;
  const count = Math.floor(b.length / frame);
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const channels = Array.from({ length: f.channels }, () => new Float32Array(count));
  for (let i = 0; i < count; i++) {
    for (let c = 0; c < f.channels; c++) {
      const at = i * frame + c * bytes;
      let v: number;
      if (f.format === 3) v = bytes === 4 ? view.getFloat32(at, true) : view.getFloat64(at, true);
      else if (bytes === 2) v = view.getInt16(at, true) / 32768;
      else if (bytes === 3) v = ((b[at + 2]! << 24) | (b[at + 1]! << 16) | (b[at]! << 8)) / 2147483648;
      else if (bytes === 4) v = view.getInt32(at, true) / 2147483648;
      else v = (b[at]! - 128) / 128;
      channels[c]![i] = v;
    }
  }
  return channels;
}

// ---------------------------------------------------------------------------------------------
// FLAC

export interface FlacStream {
  /** "fLaC" and the STREAMINFO block alone (marked last): put in front of each piece. */
  header: Uint8Array;
  /** Where the first audio frame starts. */
  audioOffset: number;
  sampleRate: number;
  /** Fixed block size (STREAMINFO's maximum), for frame headers that count frames, not samples. */
  blockSize: number;
}

/** The FLAC stream's header from its first bytes: undefined if not FLAC, "more" if more bytes are needed. */
export function parseFlac(b: Uint8Array): FlacStream | "more" | undefined {
  if (b.length < 4) return "more";
  if (ascii(b, 0, 4) !== "fLaC") return undefined;
  let at = 4;
  let info: Uint8Array | undefined;
  for (;;) {
    if (at + 4 > b.length) return "more";
    const last = (b[at]! & 0x80) !== 0;
    const type = b[at]! & 0x7f;
    const size = (b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!;
    if (type === 0) {
      if (at + 4 + size > b.length) return "more";
      info = b.slice(at, at + 4 + size);
    }
    at += 4 + size;
    if (last) break;
  }
  if (!info || info.length < 4 + 18) return undefined;
  const header = new Uint8Array(4 + info.length);
  header.set([0x66, 0x4c, 0x61, 0x43]);
  header.set(info, 4);
  header[4] = 0x80; // STREAMINFO, last metadata block
  const blockSize = (info[6]! << 8) | info[7]!;
  const sampleRate = (info[14]! << 12) | (info[15]! << 4) | (info[16]! >> 4);
  if (at > b.length) return "more";
  return { header, audioOffset: at, sampleRate, blockSize };
}

function crc8(b: Uint8Array, from: number, to: number): number {
  let crc = 0;
  for (let i = from; i < to; i++) {
    crc ^= b[i]!;
    for (let k = 0; k < 8; k++) crc = crc & 0x80 ? ((crc << 1) ^ 0x07) & 0xff : (crc << 1) & 0xff;
  }
  return crc;
}

/**
 * The sample position of the FLAC frame starting at `at`, if a valid frame header starts there
 * (sync code, reserved bits, and the header's CRC-8 all check); undefined otherwise.
 */
export function flacFrameAt(b: Uint8Array, at: number, stream: Pick<FlacStream, "blockSize">): number | undefined {
  if (at + 6 > b.length || b[at] !== 0xff || (b[at + 1]! & 0xfe) !== 0xf8) return undefined;
  const variable = (b[at + 1]! & 1) === 1;
  const blockCode = b[at + 2]! >> 4;
  const rateCode = b[at + 2]! & 0x0f;
  if (blockCode === 0 || rateCode === 15 || (b[at + 3]! & 1) !== 0 || (b[at + 3]! >> 4) > 10) return undefined;
  // The frame or sample number, UTF-8 style.
  let i = at + 4;
  const first = b[i++]!;
  let extra = 0;
  while (extra < 7 && (first << extra) & 0x80) extra++;
  if (extra === 1 || extra > 7) return undefined;
  let value = extra ? first & (0x7f >> extra) : first;
  for (let k = 1; k < extra; k++) {
    const c = b[i++];
    if (c === undefined || (c & 0xc0) !== 0x80) return undefined;
    value = value * 64 + (c & 0x3f);
  }
  if (blockCode === 6) i += 1; else if (blockCode === 7) i += 2;
  if (rateCode === 12) i += 1; else if (rateCode === 13 || rateCode === 14) i += 2;
  if (i >= b.length || crc8(b, at, i) !== b[i]) return undefined;
  return variable ? value : value * stream.blockSize;
}

// ---------------------------------------------------------------------------------------------
// MP3

const MP3_RATES = [[11025, 12000, 8000], [0, 0, 0], [22050, 24000, 16000], [44100, 48000, 32000]];
const MP3_KBPS_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MP3_KBPS_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

export interface Mp3Frame { length: number; samples: number; sampleRate: number }

/** The MPEG Layer III frame whose header starts at `at`, if one does. */
export function mp3FrameAt(b: Uint8Array, at: number): Mp3Frame | undefined {
  if (at + 4 > b.length || b[at] !== 0xff || (b[at + 1]! & 0xe0) !== 0xe0) return undefined;
  const version = (b[at + 1]! >> 3) & 3; // 3: MPEG 1, 2: MPEG 2, 0: MPEG 2.5
  const layer = (b[at + 1]! >> 1) & 3; // 1: Layer III
  const bitrate = b[at + 2]! >> 4;
  const rate = (b[at + 2]! >> 2) & 3;
  if (version === 1 || layer !== 1 || bitrate === 0 || bitrate === 15 || rate === 3) return undefined;
  const sampleRate = MP3_RATES[version]![rate]!;
  const v1 = version === 3;
  const kbps = (v1 ? MP3_KBPS_V1 : MP3_KBPS_V2)[bitrate]!;
  const padding = (b[at + 2]! >> 1) & 1;
  return { length: Math.floor(((v1 ? 144 : 72) * kbps * 1000) / sampleRate) + padding, samples: v1 ? 1152 : 576, sampleRate };
}

/** The size of an ID3v2 tag at the start of the file (0 if none), or "more". */
export function id3Size(b: Uint8Array): number | "more" {
  if (b.length < 10) return "more";
  if (ascii(b, 0, 3) !== "ID3") return 0;
  const size = ((b[6]! & 0x7f) << 21) | ((b[7]! & 0x7f) << 14) | ((b[8]! & 0x7f) << 7) | (b[9]! & 0x7f);
  return 10 + size + (b[5]! & 0x10 ? 10 : 0);
}

/**
 * If the frame at `at` is a Xing/Info header (no audio), the samples the decoder trims from the start:
 * the LAME encoder delay plus the decoder's own 529, as browsers' decoders do. Undefined for an audio frame.
 */
export function mp3InfoDelay(b: Uint8Array, at: number, frame: Mp3Frame): number | undefined {
  const v1 = frame.samples === 1152;
  const mono = (b[at + 3]! >> 6) === 3;
  const tag = at + 4 + (v1 ? (mono ? 17 : 32) : (mono ? 9 : 17));
  const id = ascii(b, tag, 4);
  if (id !== "Xing" && id !== "Info") return undefined;
  const flags = (b[tag + 7]! & 0x0f);
  let lame = tag + 8;
  if (flags & 1) lame += 4;
  if (flags & 2) lame += 4;
  if (flags & 4) lame += 100;
  if (flags & 8) lame += 4;
  if (ascii(b, lame, 4) !== "LAME" && ascii(b, lame, 4) !== "Lavc" && ascii(b, lame, 4) !== "Lavf") return 529;
  const delay = (b[lame + 21]! << 4) | (b[lame + 22]! >> 4);
  return delay + 529;
}

// ---------------------------------------------------------------------------------------------
// Streaming

/** Decodes a complete small file (a piece of FLAC or MP3, or a whole file) to channels at some rate. */
export type Decoder = (bytes: Uint8Array) => Promise<{ channels: Float32Array[]; sampleRate: number }>;

/** Pieces of this many bytes are decoded at a time (about 2 minutes of 128 kbit/s MP3, 20 s of hi-res FLAC). */
export const PIECE_BYTES = 2 * 1024 * 1024;
/** A file in a format that cannot be cut into pieces is decoded whole only up to this size. */
export const WHOLE_MAX_BYTES = 16 * 1024 * 1024;

export class TooLarge extends Error {}

/**
 * Takes one decoded piece: an array per channel, starting at `start` seconds of the file. Its first
 * `skip` samples belong to the piece before and are not to be used.
 */
export type PieceSink = (channels: Float32Array[], sampleRate: number, start: number, skip?: number) => unknown;

/** Reads a byte stream into peaks, a piece at a time. */
export async function streamPeaks(stream: ReadableStream<Uint8Array>, decode: Decoder, { rate = PEAK_RATE, pieceBytes = PIECE_BYTES } = {}): Promise<Peaks> {
  const builder = new PeakBuilder(rate);
  await streamPieces(stream, decode, (...piece) => builder.add(...piece), { pieceBytes });
  return builder.peaks();
}

/**
 * Decodes a byte stream a piece at a time and hands each piece to `take`, in order. The next piece waits
 * for what `take` returns; if it throws, reading stops and the download with it.
 */
export async function streamPieces(stream: ReadableStream<Uint8Array>, decode: Decoder, take: PieceSink, { pieceBytes = PIECE_BYTES } = {}): Promise<void> {
  const reader = stream.getReader();
  let pending = new Uint8Array(0);
  let done = false;
  const pull = async () => {
    const { value, done: end } = await reader.read();
    if (end) { done = true; return; }
    const next = new Uint8Array(pending.length + value.length);
    next.set(pending);
    next.set(value, pending.length);
    pending = next;
  };
  const fill = async (bytes: number) => { while (!done && pending.length < bytes) await pull(); };
  try {
    await fill(64 * 1024);

    const wav = await headerOf(() => parseWav(pending), fill, () => done, pending.length);
    if (wav) {
      pending = pending.slice(wav.dataOffset);
      let frame = 0;
      let remaining = wav.dataSize || Infinity;
      const frameBytes = (wav.bits / 8) * wav.channels;
      for (;;) {
        await fill(pieceBytes);
        const usable = Math.min(pending.length - (pending.length % frameBytes), remaining - (remaining % frameBytes));
        if (usable > 0) {
          const channels = wavSamples(pending.subarray(0, usable), wav);
          await take(channels, wav.sampleRate, frame / wav.sampleRate);
          frame += channels[0]!.length;
          remaining -= usable;
          pending = pending.slice(usable);
        }
        if (done || remaining < frameBytes) break;
      }
      return;
    }

    const flac = await headerOf(() => parseFlac(pending), fill, () => done, pending.length);
    if (flac) {
      pending = pending.slice(flac.audioOffset);
      let start = flacFrameAt(pending, 0, flac) ?? 0;
      for (;;) {
        await fill(pieceBytes);
        let cut = pending.length;
        let next: number | undefined;
        if (!done) {
          // The last frame starting in the second half of what is pending: cut there.
          for (let i = pending.length - 16; i > pending.length / 2; i--) {
            const sample = pending[i] === 0xff ? flacFrameAt(pending, i, flac) : undefined;
            if (sample !== undefined && sample > start && sample - start < flac.sampleRate * 3600) { cut = i; next = sample; break; }
          }
          if (next === undefined) { await pull(); continue; }
        }
        const piece = new Uint8Array(flac.header.length + cut);
        piece.set(flac.header);
        piece.set(pending.subarray(0, cut), flac.header.length);
        const decoded = await decode(piece);
        await take(decoded.channels, decoded.sampleRate, start / flac.sampleRate);
        if (next === undefined) break;
        pending = pending.slice(cut);
        start = next;
      }
      return;
    }

    const id3 = await headerOf(() => { const n = id3Size(pending); return n === "more" ? n : { n }; }, fill, () => done, pending.length);
    const skipTag = id3?.n ?? 0;
    await fill(skipTag + 4);
    const firstFrame = mp3FrameAt(pending, skipTag);
    if (firstFrame && mp3FrameAt(pending, skipTag + firstFrame.length)) {
      pending = pending.slice(skipTag);
      // An Info frame holds no audio; the decoder drops it and trims the encoder delay it gives.
      const delay = mp3InfoDelay(pending, 0, firstFrame);
      const infoFrames = delay === undefined ? 0 : 1;
      const trim = delay ?? 0;
      const sampleRate = firstFrame.sampleRate;
      const perFrame = firstFrame.samples;
      /** Index (from the first frame, Info frame included) of the frame `pending` starts with. */
      let index = 0;
      /** The bytes of the two frames before `pending`, decoded again and dropped, for the join. */
      let lead = new Uint8Array(0);
      let leadFrames = 0;
      let first = true;
      for (;;) {
        await fill(pieceBytes);
        // Walk whole frames.
        let at = 0;
        let frames = 0;
        const starts: number[] = [];
        while (at + 4 <= pending.length) {
          const f = mp3FrameAt(pending, at);
          if (!f) {
            // Not a frame here (an ID3v1 tag at the end, or damage): look for the next one.
            let found = -1;
            for (let i = at + 1; i + 4 <= pending.length; i++) {
              const g = mp3FrameAt(pending, i);
              if (g && (i + g.length + 4 > pending.length || mp3FrameAt(pending, i + g.length))) { found = i; break; }
            }
            if (found < 0) break;
            at = found;
            continue;
          }
          if (at + f.length > pending.length && !done) break;
          starts.push(at);
          at += f.length;
          frames++;
          if (at >= pieceBytes) break;
        }
        if (!frames) { if (done) break; await pull(); continue; }
        const piece = new Uint8Array(lead.length + at);
        piece.set(lead);
        piece.set(pending.subarray(0, at), lead.length);
        const decoded = await decode(piece);
        const scale = decoded.sampleRate / sampleRate;
        if (first) {
          // Decoded as the start of the file (Info frame included): the decoder trims the delay itself.
          await take(decoded.channels, decoded.sampleRate, 0);
        } else {
          const startSample = (index - leadFrames - infoFrames) * perFrame - trim;
          await take(decoded.channels, decoded.sampleRate, startSample / sampleRate, Math.round(leadFrames * perFrame * scale));
        }
        first = false;
        const keep = starts.slice(-2);
        lead = keep.length ? pending.slice(keep[0]!, at) : new Uint8Array(0);
        leadFrames = keep.length;
        index += frames;
        pending = pending.slice(at);
        if (done && pending.length < 4) break;
      }
      return;
    }

    // Anything else: decode it whole, if it is small enough.
    while (!done) {
      if (pending.length > WHOLE_MAX_BYTES) throw new TooLarge();
      await pull();
    }
    if (pending.length > WHOLE_MAX_BYTES) throw new TooLarge();
    const decoded = await decode(pending);
    await take(decoded.channels, decoded.sampleRate, 0);
  } finally {
    reader.cancel().catch(() => undefined);
  }
}

/** Runs a header parser, reading more while it asks for more (up to a few MB of metadata, such as cover art). */
async function headerOf<T>(parse: () => T | "more" | undefined, fill: (n: number) => Promise<void>, isDone: () => boolean, have: number): Promise<T | undefined> {
  let want = have;
  for (;;) {
    const result = parse();
    if (result !== "more") return result;
    if (isDone() || want > 16 * 1024 * 1024) return undefined;
    want *= 2;
    await fill(want);
  }
}
